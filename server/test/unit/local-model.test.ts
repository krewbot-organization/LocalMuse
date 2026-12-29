// Run on this Mac's pieces: the tiers and GPU limit, the model server's address rule, the download (resume,
// checksum, disk), the queue's order, the memory notes, and OpenCode's provider entry.
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  advised,
  CONTEXT_CHOICES,
  fits,
  gpuLimit,
  LIMITED_MEMORY_NOTE,
  chipClass,
  type Chip,
  type LocalModelSpec,
  settingsArgs,
  ds4Fields,
  minMemoryGB,
  placed,
  recommended,
} from "../../src/runtime/local/models.ts";
import {
  LocalModel,
  MODEL_STOPPED,
  powerOk,
  modelServerUrlProblem,
  NO_LIST,
  NO_PICK,
  NO_ROOM,
  NO_ROOM_FOR_CONTEXT,
  UNREACHABLE,
} from "../../src/runtime/local/local-model.ts";
import { ds4DiskCache, startLlama } from "../../src/runtime/local/llama-server.ts";
import { download, downloadModel, DISK_HEADROOM, LowDiskError } from "../../src/runtime/local/download.ts";
import { IMAGE_LEFT_OUT, LocalGate, withoutImages } from "../../src/runtime/local/gate.ts";
import { lineDiff } from "../../src/memory/snapshot.ts";
import { opencodeProviderConfig } from "../../src/runtime/opencode/opencode-engine.ts";
import { PROVIDERS } from "../../src/runtime/providers.ts";
import { LIST as BUILT_IN } from "../support/local-models.ts";

const LOCAL_MODELS = BUILT_IN.models;

const GB = 2 ** 30;
const mac = (memoryGB: number) => ({ appleSilicon: true, memoryGB, gpuLimitBytes: gpuLimit(memoryGB * GB) });

describe("tiers", () => {
  test("the GPU gets two thirds of memory up to 36 GB, three quarters above, or iogpu.wired_limit_mb", () => {
    expect(gpuLimit(24 * GB)).toBe(16 * GB);
    expect(gpuLimit(64 * GB)).toBe(48 * GB);
    expect(gpuLimit(16 * GB, 12_000)).toBe(12_000 * 2 ** 20);
  });

  test("each Mac gets the biggest pick of its tier that fits; bigger ones fit or not, never advised", () => {
    // No chip known (and older apps, which read the tiers): by memory alone; 16 GB gets none.
    const picks = [16, 18, 24, 32, 36, 48, 64, 128].map((gb) => recommended(BUILT_IN, mac(gb))?.model.id);
    // Qwen4 35B (its n-gram table off the GPU) fits from 48 GB.
    expect(picks).toEqual([
      undefined,
      "qwen3.5-9b",
      "qwen3.5-9b",
      "gpt-oss-20b",
      "gpt-oss-20b",
      "qwen4-35b-a3b",
      "qwen4-35b-a3b",
      "qwen4-35b-a3b",
    ]);
    const tiersOnly = { ...BUILT_IN, recommended: undefined };
    expect([16, 18, 24, 32, 36, 48, 64, 128].map((gb) => recommended(tiersOnly, mac(gb))?.model.id)).toEqual(picks);
    // Advised from 64 GB: Muse Glimmer 30B (Qwen 3.8 27B was dropped); Qwen4 35B from 48.
    expect(LOCAL_MODELS.filter((m) => m.minMemoryGB === 64).map((m) => m.id)).toEqual(["muse-glimmer-30b"]);
    expect(recommended(BUILT_IN, mac(8))).toBeUndefined();
    expect(recommended(BUILT_IN, mac(24))?.model.sizeBytes).toBe(5_680_522_464);
    const gemma = LOCAL_MODELS.find((m) => m.minMemoryGB === 32)!;
    // With its 64k context for two chats (18.1 GB measured), Gemma doesn't fit a 24 GB Mac's GPU limit.
    expect([fits(gemma, mac(24)), fits(gemma, mac(32)), advised(gemma, mac(24))]).toEqual([false, true, false]);
    const big = LOCAL_MODELS.find((m) => m.minMemoryGB === 64)!;
    expect([fits(big, mac(24)), fits(big, mac(32)), advised(big, mac(48))]).toEqual([false, true, false]);
    expect([fits(big, mac(64)), advised(big, mac(64))]).toEqual([true, true]);
    for (const m of LOCAL_MODELS) expect([m.id, m.sha256, m.slots]).toEqual([m.id, expect.stringMatching(/^[0-9a-f]{64}$/), 2]);
  });

  test("by chip class: Max gets Inkling 2 Mini (Q3 at 32 GB, Q4 at 36, 128K from 48), Ultra Q4 128K, Pro Qwen4 35B 128K where it fits", () => {
    const pick = (gb: number, chip: Chip) => {
      const r = recommended(BUILT_IN, { ...mac(gb), chip });
      return r && `${r.model.id} ${r.context / 1024}K`;
    };
    expect([18, 24, 32, 36].map((gb) => pick(gb, "base"))).toEqual([
      "qwen3.5-9b 64K",
      "qwen3.5-9b 64K",
      "gpt-oss-20b 64K",
      "gpt-oss-20b 64K",
    ]);
    // Pro from 48 GB is Qwen4 35B at 128K.
    expect([18, 24, 32, 36, 48, 64].map((gb) => pick(gb, "pro"))).toEqual([
      "qwen3.5-9b 64K",
      "qwen3.5-9b 64K",
      "gpt-oss-20b 64K",
      "gpt-oss-20b 64K",
      "qwen4-35b-a3b 128K",
      "qwen4-35b-a3b 128K",
    ]);
    expect([32, 36, 48, 64, 96, 128].map((gb) => pick(gb, "max"))).toEqual([
      "inkling-2-mini-q3 64K",
      "inkling-2-mini 64K",
      "inkling-2-mini 128K",
      "inkling-2-mini 128K",
      "inkling-2-mini 128K",
      "inkling-2-mini 128K",
    ]);
    expect([64, 96, 128, 192].map((gb) => pick(gb, "ultra"))).toEqual(Array(4).fill("inkling-2-mini 128K"));
    expect(pick(16, "max")).toBeUndefined();
  });

  test("Inkling 2 Mini's measured memory: Q4 doesn't fit 32 GB at 64K, fits 36 GB; Q3 fits 32 GB", () => {
    const q4 = LOCAL_MODELS.find((m) => m.id === "inkling-2-mini")!;
    const q3 = LOCAL_MODELS.find((m) => m.id === "inkling-2-mini-q3")!;
    // 22.9 and 20.3 GiB measured with both 64K slots filled; a 32 GB Mac's GPU gets 21.3 GiB, a 36 GB one's 24.
    expect(
      [q4.sizeBytes + 2 * 65_536 * q4.bytesPerToken!, q3.sizeBytes + 2 * 65_536 * q3.bytesPerToken!].map((b) => (b / GB).toFixed(1)),
    ).toEqual(["22.9", "20.3"]);
    expect([fits(q4, mac(32), 65_536), fits(q4, mac(36), 65_536), fits(q3, mac(32), 65_536)]).toEqual([false, true, true]);
    // 128K: neither on 36 GB, both from 48 GB.
    expect([fits(q4, mac(36), 131_072), fits(q3, mac(36), 131_072), fits(q4, mac(48), 131_072)]).toEqual([false, false, true]);
  });

  test("Qwen4 35B's measured memory: its n-gram table (part 2) stays off the GPU, so 128K fits 48 GB; counted whole it doesn't", () => {
    const q = LOCAL_MODELS.find((m) => m.id === "qwen4-35b-a3b")!;
    // 26.8 GiB measured with both 64K slots filled; the 128K figure about 30.6 GiB, under a 48 GB Mac's 36 GiB.
    expect((q.sizeBytes + 2 * 65_536 * q.bytesPerToken!) / GB).toBeCloseTo(26.8, 1);
    expect([q.parts!.map((p) => p.gpu), fits(q, mac(48), 131_072), fits(q, mac(36), 65_536)]).toEqual([[false], true, false]);
    // Older apps count every part: there it fits from 64 GB only.
    const whole = { ...q, parts: q.parts!.map(({ gpu: _, ...p }) => p) };
    expect([fits(whole, mac(48), 131_072), fits(whole, mac(48), 65_536), fits(whole, mac(64), 131_072)]).toEqual([false, false, true]);
  });

  test("the chip class from machdep.cpu.brand_string; another chip or a virtual Mac has none", () => {
    expect(
      ["Apple M4 Max", "Apple M2", "Apple M3 Pro", "Apple M2 Ultra", "Apple M1 (Virtual)", "Intel(R) Core(TM) i9", ""].map(chipClass),
    ).toEqual(["max", "base", "pro", "ultra", undefined, undefined, undefined]);
  });

  test("Recommended's section: the memory tier, a chip-class entry first, its context; a skipped model or none: the tiers", () => {
    const m = (id: string, sizeBytes = GB) => ({ ...LOCAL_MODELS[0]!, id, file: `${id}.gguf`, sizeBytes, bytesPerToken: 10_000 });
    const list = {
      models: [m("small"), m("mid"), m("fast"), m("huge", 60 * GB)],
      tiers: [
        { minMemoryGB: 32, model: "small" },
        { minMemoryGB: 64, model: "mid" },
      ],
      recommended: [
        { minMemoryGB: 32, model: "small", context: 65_536 },
        { minMemoryGB: 64, model: "mid", context: 131_072 },
        { minMemoryGB: 64, chip: "max" as const, model: "fast", context: 131_072 },
        { minMemoryGB: 128, model: "huge", context: 131_072 },
      ],
    };
    const pick = (hw: ReturnType<typeof mac> & { chip?: "base" | "pro" | "max" | "ultra" }) => {
      const p = recommended(list, hw);
      return p && [p.model.id, p.context];
    };
    expect(pick(mac(32))).toEqual(["small", 65_536]);
    expect(pick(mac(64))).toEqual(["mid", 131_072]);
    expect(pick({ ...mac(64), chip: "max" })).toEqual(["fast", 131_072]);
    expect(pick({ ...mac(64), chip: "pro" })).toEqual(["mid", 131_072]);
    // 128 GB's pick doesn't fit its GPU limit with its context: the next one down that does.
    expect(pick({ ...mac(128), gpuLimitBytes: 50 * GB })).toEqual(["mid", 131_072]);
    // The entry's model skipped (for a newer app): the tiers decide, at the default context.
    const noFast = { ...list, models: list.models.filter((x) => x.id !== "fast") };
    expect(recommended(noFast, { ...mac(64), chip: "max" })).toMatchObject({ model: { id: "mid" }, context: 65_536 });
    expect(recommended({ ...list, models: list.models.filter((x) => x.id !== "mid") }, mac(64))).toMatchObject({
      model: { id: "small" },
      context: 65_536,
    });
    expect(recommended({ ...list, recommended: undefined }, mac(64))).toMatchObject({ model: { id: "mid" }, context: 65_536 });
  });
});

test("a model server's address: http only to this machine or a private network", () => {
  for (const ok of [
    "http://ollama:11434",
    "http://localhost:8080",
    "http://127.0.0.1:1",
    "http://192.168.1.5",
    "http://10.0.0.2",
    "http://172.20.0.3",
    "http://100.101.1.1",
    "http://[fd12::1]:80",
    "http://studio.local:8080",
    "https://models.example.com",
  ])
    expect([ok, modelServerUrlProblem(ok)]).toEqual([ok, undefined]);
  for (const bad of ["http://models.example.com", "http://8.8.8.8", "http://172.32.0.1", "ftp://x", "nonsense", "https://u:p@example.com"])
    expect(modelServerUrlProblem(bad)).toBeString();
});

describe("download", () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-download-"));
  const data = Buffer.from("weights ".repeat(5000));
  const sha = createHash("sha256").update(data).digest("hex");
  const seen: string[] = [];
  const srv = Bun.serve({
    port: 0,
    fetch(req) {
      const from = Number(req.headers.get("range")?.match(/bytes=(\d+)-/)?.[1] ?? 0);
      seen.push(req.headers.get("range") ?? "");
      return new Response(data.subarray(from), { status: from ? 206 : 200 });
    },
  });
  afterAll(() => srv.stop(true));
  const url = () => `http://127.0.0.1:${srv.port}/m.gguf`;
  const opts = (sha256 = sha, free = () => 100 * GB) => ({
    sha256,
    size: data.length,
    signal: new AbortController().signal,
    onProgress() {},
    free,
  });

  test("resumes a part file with a range, and checks the whole file's SHA-256", async () => {
    const dest = join(dir, "a.gguf");
    writeFileSync(`${dest}.part`, data.subarray(0, 1234));
    await download(url(), dest, opts());
    expect(seen.at(-1)).toBe("bytes=1234-");
    expect(readFileSync(dest)).toEqual(data);
    expect(existsSync(`${dest}.part`)).toBe(false);
  });

  // A part already whole, from a run that stopped before checking it: the update worker answered its range past the end
  // with an error, so the download failed every time.
  test("a part already whole is checked and finished without asking again; a whole one that doesn't match starts over", async () => {
    const dest = join(dir, "w.gguf");
    writeFileSync(`${dest}.part`, data);
    const asked = seen.length;
    await download(url(), dest, opts());
    expect(seen.length).toBe(asked);
    expect(readFileSync(dest)).toEqual(data);
    expect(existsSync(`${dest}.part`)).toBe(false);
    const bad = join(dir, "x.gguf");
    writeFileSync(`${bad}.part`, Buffer.alloc(data.length, "z"));
    await download(url(), bad, opts());
    expect(seen.at(-1)).toBe("");
    expect(readFileSync(bad)).toEqual(data);
  });

  test("a file that doesn't match is deleted", async () => {
    const dest = join(dir, "b.gguf");
    await expect(download(url(), dest, opts("00".repeat(32)))).rejects.toThrow("checksum");
    expect(existsSync(dest) || existsSync(`${dest}.part`)).toBe(false);
  });

  test("a download bigger than the model's size is stopped and its part deleted", async () => {
    const dest = join(dir, "d.gguf");
    const err = await download(url(), dest, { ...opts(), size: data.length - 100 }).catch((e: Error) => e.message);
    expect(err).toContain("bigger than expected");
    expect(existsSync(dest) || existsSync(`${dest}.part`)).toBe(false);
  });

  test("a split model: the parts after the first come first, the first last; progress over them all; room for all that's left", async () => {
    const split = mkdtempSync(join(tmpdir(), "lm-download-split-"));
    const files = ["s-00001-of-00002.gguf", "s-00002-of-00002.gguf"].map((file) => ({ file, sha256: sha, sizeBytes: data.length }));
    const urls: string[] = [];
    const progress: Array<[number, number]> = [];
    // The second part half here already: resumed, and only what's left needs room.
    writeFileSync(join(split, `${files[1]!.file}.part`), data.subarray(0, 1000));
    const o = (free: number) => ({
      url: (file: string) => (urls.push(file), url()),
      signal: new AbortController().signal,
      onProgress: (received: number, total: number) => void progress.push([received, total]),
      free: () => free,
    });
    const err = await downloadModel(files, split, o(2 * data.length - 1000 + DISK_HEADROOM - 1)).catch((e) => e);
    expect(err).toBeInstanceOf(LowDiskError);
    await downloadModel(files, split, o(2 * data.length - 1000 + DISK_HEADROOM));
    expect(urls).toEqual(["s-00002-of-00002.gguf", "s-00001-of-00002.gguf"]);
    expect(progress.at(-1)).toEqual([2 * data.length, 2 * data.length]);
    expect(progress.every(([, total]) => total === 2 * data.length)).toBe(true);
    // Again: the parts already here aren't fetched; the first file is (it's what says the model is whole).
    rmSync(join(split, files[0]!.file));
    urls.length = 0;
    await downloadModel(files, split, o(100 * GB));
    expect(urls).toEqual(["s-00001-of-00002.gguf"]);
  });

  test("not started without room for the model and 2 GB", async () => {
    const err = await download(
      url(),
      join(dir, "c.gguf"),
      opts(sha, () => data.length + DISK_HEADROOM - 1),
    ).catch((e) => e);
    expect(err).toBeInstanceOf(LowDiskError);
  });
});

test("the queue: one slot; the person's chat goes before background calls; waiting is said", async () => {
  const order: string[] = [];
  const waits: Array<[string | undefined, boolean]> = [];
  let release!: () => void;
  const upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname.startsWith("/slots/")) return Response.json({});
      const body = (await req.json()) as { tag: string; id_slot: number };
      order.push(body.tag);
      if (body.tag === "first") await new Promise<void>((r) => (release = r));
      return Response.json({ ok: true, slot: body.id_slot });
    },
  });
  const target = { url: `http://127.0.0.1:${upstream.port}`, key: "k", slots: 1 };
  const gate = new LocalGate({
    ready: async () => target,
    current: () => target,
    crashed: async () => {},
    first: (s) => s === "person",
    activity: (s, w) => void waits.push([s, w]),
    slotsDir: mkdtempSync(join(tmpdir(), "lm-slots-")),
    used() {},
  });
  const call = (tag: string, session?: string) =>
    gate.handle(
      new Request("http://x/v1/chat/completions", {
        method: "POST",
        headers: session ? { "x-opencode-session": session } : {},
        body: JSON.stringify({ tag }),
      }),
      "/v1/chat/completions",
    );
  // The person's earlier call holds the slot (a background one there would give way: D87, tested below).
  const first = call("first", "person");
  await Bun.sleep(50);
  const background = call("background", "bg");
  const person = call("person", "person");
  await Bun.sleep(50);
  expect(waits).toContainEqual(["bg", true]);
  release();
  await Promise.all([first, background, person].map(async (p) => (await p).text()));
  expect(order).toEqual(["first", "person", "background"]);
  expect(gate.busy).toBe(false);
  upstream.stop(true);
});

// Seen in the local model eval: with two slots, a chat's calls took the slot used longest ago, so each one moved to
// the other slot, its cache saved and restored there, often read again from the start.
test("a chat's calls stay in the slot holding its cache; another chat takes the other one", async () => {
  const slots: number[] = [];
  const actions: string[] = [];
  const upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (url.pathname.startsWith("/slots/")) {
        actions.push(`${url.pathname} ${url.searchParams.get("action")}`);
        return Response.json({});
      }
      const body = (await req.json()) as { id_slot: number };
      slots.push(body.id_slot);
      return Response.json({ ok: true });
    },
  });
  const target = { url: `http://127.0.0.1:${upstream.port}`, key: "k", slots: 2 };
  const gate = new LocalGate({
    ready: async () => target,
    current: () => target,
    crashed: async () => {},
    first: () => true,
    activity() {},
    slotsDir: mkdtempSync(join(tmpdir(), "lm-slots-")),
    used() {},
  });
  const call = async (session: string) =>
    (
      await gate.handle(
        new Request("http://x/v1/chat/completions", {
          method: "POST",
          headers: { "x-opencode-session": session },
          body: "{}",
        }),
        "/v1/chat/completions",
      )
    ).text();
  for (const s of ["chat", "chat", "chat", "other", "chat", "other"]) await call(s);
  expect(slots).toEqual([0, 0, 0, 1, 0, 1]);
  expect(actions).toEqual([]);
  upstream.stop(true);
});

// Seen on a base M2: with Keep loaded off, llama-server stayed loaded long after the last call. A call whose caller
// went away (its turn stopped, OpenCode exited) without reading its answer to the end kept its slot busy, so the
// idle unload never ran.
test("a call whose caller goes away frees its slot at once, and stops llama-server's answer", async () => {
  let upstreamCancelled = false;
  const upstream = Bun.serve({
    port: 0,
    fetch(req) {
      if (new URL(req.url).pathname.startsWith("/slots/")) return Response.json({});
      return new Response(
        new ReadableStream({
          async pull(c) {
            await Bun.sleep(50);
            c.enqueue(new TextEncoder().encode('data: {"choices":[]}\n\n'));
          },
          cancel() {
            upstreamCancelled = true;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  let used = 0;
  const target = { url: `http://127.0.0.1:${upstream.port}`, key: "k", slots: 1 };
  const gate = new LocalGate({
    ready: async () => target,
    current: () => target,
    crashed: async () => {},
    first: () => true,
    activity() {},
    slotsDir: mkdtempSync(join(tmpdir(), "lm-slots-")),
    used: () => void used++,
  });
  const caller = new AbortController();
  const res = await gate.handle(
    new Request("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ stream: true }), signal: caller.signal }),
    "/v1/chat/completions",
  );
  expect(res.ok).toBe(true);
  expect(gate.busy).toBe(true);
  caller.abort(); // its answer is never read
  await Bun.sleep(300);
  expect(gate.busy).toBe(false);
  expect(used).toBe(1);
  expect(upstreamCancelled).toBe(true);
  upstream.stop(true);
});

// A call that waited for a slot while another model or context loaded went to the stopped llama-server, and its
// failure counted as a crash (two of them: "ran out of memory"). The crash restart was taken for silence.
test("a call that waited for a slot goes to the llama-server loaded now; a crash restart is waiting", async () => {
  let release!: () => void;
  const serve = (name: string) =>
    Bun.serve({
      port: 0,
      async fetch(req) {
        if (new URL(req.url).pathname.startsWith("/slots/")) return Response.json({});
        const { tag } = (await req.json()) as { tag: string };
        if (tag === "first") await new Promise<void>((r) => (release = r));
        return new Response(name);
      },
    });
  const a = serve("a"),
    b = serve("b");
  const ta = { url: `http://127.0.0.1:${a.port}`, key: "k", slots: 1 };
  const tb = { url: `http://127.0.0.1:${b.port}`, key: "k", slots: 1 };
  let now = ta;
  const crashes: boolean[] = [];
  let waiting = false;
  const gate = new LocalGate({
    ready: async () => now,
    current: () => now,
    crashed: async () => void crashes.push(waiting),
    first: () => true,
    activity: (_, w) => void (waiting = w),
    slotsDir: mkdtempSync(join(tmpdir(), "lm-slots-")),
    used() {},
  });
  const call = (tag: string) =>
    gate.handle(new Request("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ tag }) }), "/v1/chat/completions");
  const first = call("first");
  await Bun.sleep(50);
  const second = call("second");
  await Bun.sleep(50);
  now = tb; // another context loaded while "second" waited for the slot
  release();
  expect(await (await first).text()).toBe("a");
  a.stop(true);
  expect(await (await second).text()).toBe("b");
  expect(crashes).toEqual([]);
  // A crash: the restart counts as waiting.
  b.stop(true);
  const c = serve("c");
  const tc = { url: `http://127.0.0.1:${c.port}`, key: "k", slots: 1 };
  const dead = tb;
  now = dead;
  const gate2 = new LocalGate({
    ready: async () => now,
    current: () => now,
    crashed: async () => {
      crashes.push(waiting);
      now = tc;
    },
    first: () => true,
    activity: (_, w) => void (waiting = w),
    slotsDir: mkdtempSync(join(tmpdir(), "lm-slots-")),
    used() {},
  });
  const third = await gate2.handle(
    new Request("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ tag: "third" }) }),
    "/v1/chat/completions",
  );
  expect(await third.text()).toBe("c");
  expect(crashes).toEqual([true]);
  expect(waiting).toBe(false);
  c.stop(true);
});

// Seen on a base M2: the card went once llama-server had loaded, and the first reply then read KrewBot's prompt
// for minutes behind only typing dots.
test('a llama-server whose GPU failed ("Compute error" in its answer) is reported broken, so the next call loads it again', async () => {
  // llama-server sends the error inside a 200 stream, split anywhere: here across two chunks.
  const srv = Bun.serve({
    port: 0,
    fetch: () =>
      new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('data: {"error":{"code":500,"message":"Compute'));
            c.enqueue(new TextEncoder().encode(' error.","type":"server_error"}}\n\n'));
            c.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      ),
  });
  const t = { url: `http://127.0.0.1:${srv.port}`, key: "k", slots: 1 };
  const broken: unknown[] = [];
  const gate = new LocalGate({
    ready: async () => t,
    current: () => t,
    crashed: async () => {},
    broken: (x) => void broken.push(x),
    first: () => true,
    activity() {},
    slotsDir: mkdtempSync(join(tmpdir(), "lm-slots-")),
    used() {},
  });
  const res = await gate.handle(
    new Request("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ stream: true }) }),
    "/v1/chat/completions",
  );
  expect(await res.text()).toContain("Compute error.");
  expect(broken).toEqual([t]);
  srv.stop(true);
});

test("a call that waited for the load: the model shows as loading until that call is done", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "lm-load-"));
  const weights = Buffer.from("tiny weights");
  mkdirSync(join(dataDir, "models"));
  writeFileSync(join(dataDir, "models", "tiny.gguf"), weights);
  const env = { URL: "http://127.0.0.1:1/tiny.gguf", SHA256: createHash("sha256").update(weights).digest("hex"), SIZE: "12" };
  for (const [k, v] of Object.entries(env)) process.env[`KREWBOT_LOCAL_MODEL_${k}`] = v;
  const lm = new LocalModel({
    builtIn: BUILT_IN,
    dataDir,
    runsOn: () => "mac",
    active: () => true,
    modelId: () => undefined,
    keepLoaded: () => true,
    context: () => 65_536,
    changed() {},
    binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
    hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * GB },
    first: () => true,
    activity() {},
  });
  try {
    const res = await lm.gate.handle(
      new Request("http://x/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "test", stream: true, messages: [{ role: "user", content: "hi" }] }),
      }),
      "/v1/chat/completions",
    );
    expect(lm.info().state).toBe("loading");
    expect(await res.text()).toContain("Hello from the Mac.");
    expect(lm.info().state).toBe("ready");
    // Loaded with no call waiting (picked in Settings): ready at once.
    lm.unload();
    const old = await lm.ready();
    expect(lm.info().state).toBe("ready");
    // A call to a llama-server we stopped (another context, idle) isn't a crash: twice isn't "out of memory".
    lm.unload();
    const crashed = (t: unknown) => (lm as unknown as { crashed(t: unknown): Promise<void> }).crashed(t);
    await crashed(old);
    await crashed(old);
  } finally {
    lm.stop();
    for (const k of Object.keys(env)) delete process.env[`KREWBOT_LOCAL_MODEL_${k}`];
  }
}, 30_000);

// Seen with a GGUF whose own template had no [THINK]: its reasoning showed as the reply. The list's template fixes it, stable context or not.
test("the list's chat template starts llama-server with or without the stable context", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "lm-tmpl-"));
  const weights = Buffer.from("tiny weights");
  mkdirSync(join(dataDir, "models"));
  writeFileSync(join(dataDir, "models", "t.gguf"), weights);
  const sha256 = createHash("sha256").update(weights).digest("hex");
  const model = {
    id: "t",
    name: "T",
    file: "t.gguf",
    sha256,
    sizeBytes: 12,
    minMemoryGB: 16,
    slots: 1,
    chatTemplate: "{{ messages }}[THINK]",
  };
  for (const stable of [false, true]) {
    const lm = new LocalModel({
      builtIn: { models: [model], tiers: [] },
      dataDir,
      runsOn: () => "mac",
      active: () => true,
      modelId: () => "t",
      keepLoaded: () => true,
      context: () => 65_536,
      changed() {},
      binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
      hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * GB },
      first: () => true,
      activity() {},
      stableStart: () => stable,
      readStart: async () => true,
    });
    try {
      await lm.ready();
      const log = readFileSync(join(dataDir, "models", "fake-llama.jsonl"), "utf8")
        .trim()
        .split("\n");
      const started = (JSON.parse(log.at(-1)!) as { started: string[] }).started;
      const file = started[started.indexOf("--chat-template-file") + 1]!;
      expect(started).toContain("--chat-template-file");
      expect(readFileSync(file, "utf8")).toBe(model.chatTemplate);
    } finally {
      lm.stop();
    }
  }
}, 30_000);

test('a GPU failure ("Compute error") stops llama-server; the next call loads it again; a second one in a row says out of memory', async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "lm-gpu-"));
  const weights = Buffer.from("tiny weights");
  mkdirSync(join(dataDir, "models"));
  writeFileSync(join(dataDir, "models", "tiny.gguf"), weights);
  const env = { URL: "http://127.0.0.1:1/tiny.gguf", SHA256: createHash("sha256").update(weights).digest("hex"), SIZE: "12" };
  for (const [k, v] of Object.entries(env)) process.env[`KREWBOT_LOCAL_MODEL_${k}`] = v;
  const lm = new LocalModel({
    builtIn: BUILT_IN,
    dataDir,
    runsOn: () => "mac",
    active: () => true,
    modelId: () => undefined,
    keepLoaded: () => true,
    context: () => 65_536,
    changed() {},
    binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
    hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * GB },
    first: () => true,
    activity() {},
  });
  const ask = async (content: string) =>
    (
      await lm.gate.handle(
        new Request("http://x/v1/chat/completions", {
          method: "POST",
          body: JSON.stringify({ model: "test", stream: true, messages: [{ role: "user", content }] }),
        }),
        "/v1/chat/completions",
      )
    ).text();
  try {
    // The model quoting the words isn't a failure: it stays loaded.
    expect(await ask("says-compute-error")).toContain("Compute error.");
    expect(lm.info().state).toBe("ready");
    expect(await ask("gpu-fail")).toContain("Compute error.");
    expect(lm.info().state).toBe("idle");
    // The next call loads it again.
    expect(await ask("hi")).toContain("Hello from the Mac.");
    // A second failure within the crash window: the call after says so in our words, and the one after that tries again.
    await ask("gpu-fail");
    expect(await ask("hi")).toContain("ran out of memory");
    expect(await ask("hi")).toContain("Hello from the Mac.");
  } finally {
    lm.stop();
    for (const k of Object.keys(env)) delete process.env[`KREWBOT_LOCAL_MODEL_${k}`];
  }
}, 30_000);

test("Run on this Mac needs Apple Silicon and the list's smallest tier (18 GB here), no alpha; there, every model stays listed", () => {
  const on = (hardware: { appleSilicon: boolean; memoryGB: number; gpuLimitBytes: number }, binary = true, list = BUILT_IN) =>
    new LocalModel({
      builtIn: list,
      dataDir: mkdtempSync(join(tmpdir(), "lm-offer-")),
      runsOn: () => "mac",
      active: () => false,
      modelId: () => undefined,
      keepLoaded: () => true,
      context: () => 65_536,
      changed() {},
      ...(binary ? { binary: join(import.meta.dir, "../support/fake-llama-server.ts") } : {}),
      hardware,
      first: () => true,
      activity() {},
    });
  expect(minMemoryGB(BUILT_IN)).toBe(18);
  // A 16 GB Mac with no tier for it in the list: refused, saying what the list needs.
  const small = "This Mac needs at least 18 GB of memory to run a model on it.";
  const intel = "Running a model on this Mac needs Apple silicon and at least 18 GB of memory.";
  for (const [hw, reason] of [
    [mac(8), small],
    [mac(16), small],
    [{ ...mac(64), appleSilicon: false }, intel],
  ] as const) {
    const lm = on(hw);
    // Greyed in the apps with this reason; refused if picked anyway, by hand too.
    expect([lm.info().available, lm.info().reason]).toEqual([false, reason]);
    expect(() => lm.choose(undefined)).toThrow(reason);
    expect(() => lm.choose("qwen3.5-9b")).toThrow(reason);
    lm.stop();
  }
  // A build without the runtime: no reason, so the apps don't show it at all.
  const bare = on(mac(32), false);
  expect([bare.info().available, bare.info().reason]).toEqual([false, undefined]);
  bare.stop();
  // 18 and 24 GB: Recommended runs Qwen 3.5 9B (64K, 2 slots); the GPU-limit check still holds.
  for (const gb of [18, 24]) {
    const lm = on(mac(gb));
    expect([lm.info().available, lm.info().reason, lm.info().recommended]).toEqual([true, undefined, "qwen3.5-9b"]);
    expect(lm.choose(undefined)).toBe("");
    expect(() => lm.choose("gemma-4-26b-a4b")).toThrow("too big");
    lm.stop();
  }
  const lm = on(mac(32));
  expect([lm.info().available, lm.info().recommended, lm.info().models.length]).toEqual([true, "gpt-oss-20b", LOCAL_MODELS.length]);
  expect(lm.choose("qwen3.5-9b")).toBe("qwen3.5-9b");
  // No list read yet (the app has none built in): offered, and picking it says so plainly.
  const none = on(mac(32), true, { models: [], tiers: [] });
  expect([none.info().available, none.info().recommended, none.info().models]).toEqual([true, undefined, []]);
  expect(() => none.choose(undefined)).toThrow(NO_LIST);
  none.stop();
  lm.stop();
});

test("a 16 GB Mac runs a model when the list has a 16 GB tier that fits it (MoE experts on the CPU)", () => {
  const on = (memoryGB: number, list: typeof BUILT_IN) =>
    new LocalModel({
      builtIn: list,
      dataDir: mkdtempSync(join(tmpdir(), "lm-16-")),
      runsOn: () => "mac",
      active: () => false,
      modelId: () => undefined,
      keepLoaded: () => true,
      context: () => 65_536,
      changed() {},
      binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
      hardware: mac(memoryGB),
      first: () => true,
      activity() {},
    });
  // 11.9 GB of weights, 9.5 GB of them on the GPU: under a 16 GB Mac's limit (10.67 GiB) with 64K for one chat.
  const ora: LocalModelSpec = {
    id: "qwen4-ora",
    name: "Qwen4 Ora",
    file: "qwen4-ora.gguf",
    sha256: "e".repeat(64),
    sizeBytes: 11_870_000_000,
    gpuBytes: 9_500_000_000,
    minMemoryGB: 16,
    slots: 1,
    bytesPerToken: 10_000,
    settings: { cpuMoeLayers: 12 },
  };
  const list = {
    ...BUILT_IN,
    models: [...BUILT_IN.models, ora],
    tiers: [{ minMemoryGB: 16, model: ora.id }, ...BUILT_IN.tiers],
    recommended: [{ minMemoryGB: 16, model: ora.id, context: 65_536 }, ...(BUILT_IN.recommended ?? [])],
  };
  expect(minMemoryGB(list)).toBe(16);
  const lm = on(16, list);
  expect([lm.info().available, lm.info().reason, lm.info().recommended]).toEqual([true, undefined, ora.id]);
  expect(lm.choose(undefined)).toBe("");
  lm.stop();
  // Still never under 8 GB, whatever the list says.
  const tiny = on(4, { ...list, tiers: [{ minMemoryGB: 4, model: ora.id }] });
  expect([tiny.info().available, tiny.info().reason]).toEqual([false, "This Mac needs at least 8 GB of memory to run a model on it."]);
  tiny.stop();
  // A 16 GB tier whose model doesn't fit this Mac's GPU: offered, but no model to run.
  const big = { ...ora, gpuBytes: undefined };
  const none = on(16, { ...list, models: [...BUILT_IN.models, big], recommended: BUILT_IN.recommended });
  expect(none.info().recommended).toBeUndefined();
  expect(() => none.choose(undefined)).toThrow(NO_PICK);
  none.stop();
});

test("an 8 GB Mac runs a small model at 32K, not 64K, with a note that its memory is limited; 24 GB and up, no note", () => {
  const on = (memoryGB: number, list: typeof BUILT_IN, context = 32_768) =>
    new LocalModel({
      builtIn: list,
      dataDir: mkdtempSync(join(tmpdir(), "lm-8-")),
      runsOn: () => "mac",
      active: () => false,
      modelId: () => undefined,
      keepLoaded: () => true,
      context: () => context,
      changed() {},
      binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
      hardware: mac(memoryGB),
      first: () => true,
      activity() {},
    });
  // Nanbeige4.3-3B's shape: 2.8 GB of weights, its KV at q4_0 for one chat (two loops of 22 layers: ~58 KB a token).
  const small: LocalModelSpec = {
    id: "nanbeige4.3-3b",
    name: "Nanbeige4.3 3B",
    file: "nanbeige.gguf",
    sha256: "f".repeat(64),
    sizeBytes: 2_793_675_360,
    minMemoryGB: 8,
    slots: 1,
    bytesPerToken: 64_000,
    settings: { cacheType: "q4_0" },
  };
  const list = {
    ...BUILT_IN,
    models: [...BUILT_IN.models, small],
    tiers: [{ minMemoryGB: 8, model: small.id }, ...BUILT_IN.tiers],
    recommended: [{ minMemoryGB: 8, model: small.id, context: 32_768 }, ...(BUILT_IN.recommended ?? [])],
  };
  // 2.8 GB + 32K x 64 KB = 4.9 GB, under an 8 GB Mac's 5.33 GiB; 64K (7 GB) isn't.
  expect([fits(small, mac(8), 32_768), fits(small, mac(8), 65_536)]).toEqual([true, false]);
  const lm = on(8, list);
  const i = lm.info();
  expect([i.available, i.reason, i.recommended, i.memoryNote]).toEqual([true, undefined, small.id, LIMITED_MEMORY_NOTE]);
  expect(i.contexts).toEqual([
    { tokens: 32_768, fits: true },
    { tokens: 49_152, fits: false },
    { tokens: 65_536, fits: false },
    { tokens: 131_072, fits: false },
  ]);
  expect(lm.choose(undefined)).toBe("");
  lm.stop();
  // 16 GB: still under the advised 24, so still said; 24 GB: not.
  for (const [gb, note] of [
    [16, LIMITED_MEMORY_NOTE],
    [24, undefined],
  ] as const) {
    const m = on(gb, list, 65_536);
    expect(m.info().memoryNote).toBe(note);
    m.stop();
  }
  // A Mac that can't run one at all gets its reason, never the note too.
  const tiny = on(4, list);
  expect([tiny.info().available, tiny.info().memoryNote]).toEqual([false, undefined]);
  tiny.stop();
});

test("the threshold is the list's smallest tier, never under 8 GB: a list's 4 GB tier doesn't open it to smaller Macs", () => {
  expect(
    minMemoryGB({
      tiers: [
        { minMemoryGB: 4, model: "a" },
        { minMemoryGB: 24, model: "b" },
      ],
    }),
  ).toBe(8);
  expect(minMemoryGB({ tiers: [{ minMemoryGB: 8, model: "a" }] })).toBe(8);
  expect(
    minMemoryGB({
      tiers: [
        { minMemoryGB: 48, model: "b" },
        { minMemoryGB: 24, model: "a" },
      ],
    }),
  ).toBe(24);
  expect(minMemoryGB({ tiers: [{ minMemoryGB: 16, model: "a" }] })).toBe(16);
  expect(minMemoryGB({ tiers: [] })).toBe(8);
});

// The download runs on any network; without room on the disk it ends in an error the next message tries again
// (it used to pause for an answer the apps had no button for).
test("a download without room on the disk ends in an error, not a pause", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "lm-room-"));
  const env = { URL: "http://127.0.0.1:1/big.gguf", SHA256: "00".repeat(32), SIZE: String(1e17) };
  for (const [k, v] of Object.entries(env)) process.env[`KREWBOT_LOCAL_MODEL_${k}`] = v;
  const lm = new LocalModel({
    builtIn: BUILT_IN,
    dataDir,
    runsOn: () => "mac",
    active: () => true,
    modelId: () => undefined,
    keepLoaded: () => true,
    context: () => 65_536,
    changed() {},
    binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
    hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 1e18 },
    first: () => true,
    activity() {},
  });
  try {
    lm.choose(undefined); // chosen in Settings → Model: its download may start
    expect(await Promise.race([lm.ready().catch((e: Error) => e.message), Bun.sleep(2000).then(() => "still waiting")])).toBe(NO_ROOM);
    expect([lm.info().state, lm.info().download]).toEqual(["error", undefined]);
  } finally {
    lm.stop();
    for (const k of Object.keys(env)) delete process.env[`KREWBOT_LOCAL_MODEL_${k}`];
  }
});

// Seen in Settings: Bun's own fetch error, and "llama-server exited (1)".
test("a download that can't connect, or a model that stops while loading, says so in our words", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "lm-words-"));
  const weights = Buffer.from("tiny weights");
  const env = { URL: "http://127.0.0.1:1/tiny.gguf", SHA256: createHash("sha256").update(weights).digest("hex"), SIZE: "12" };
  for (const [k, v] of Object.entries(env)) process.env[`KREWBOT_LOCAL_MODEL_${k}`] = v;
  const lm = new LocalModel({
    builtIn: BUILT_IN,
    dataDir,
    runsOn: () => "mac",
    active: () => true,
    modelId: () => undefined,
    keepLoaded: () => true,
    context: () => 65_536,
    changed() {},
    binary: "/bin/false",
    hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * GB },
    first: () => true,
    activity() {},
  });
  try {
    lm.choose(undefined); // chosen in Settings → Model: its download may start
    expect(await lm.ready().catch((e: Error) => e.message)).toBe(UNREACHABLE);
    writeFileSync(join(dataDir, "models", "tiny.gguf"), weights);
    expect(await lm.ready().catch((e: Error) => e.message)).toBe(MODEL_STOPPED);
    expect(lm.info().error).toBe(MODEL_STOPPED);
    // Another provider chosen: the error was this Mac's model's, not the new one's.
    lm.leave();
    expect([lm.info().state, lm.info().error]).toEqual(["idle", undefined]);
  } finally {
    lm.stop();
    for (const k of Object.keys(env)) delete process.env[`KREWBOT_LOCAL_MODEL_${k}`];
  }
}, 30_000);

// Seen in review: a download never stopped. Choosing another context (or model) got the old one's promise, and
// switching away or deleting the model left it running.
test("another context, another provider or Delete stops the download under way", async () => {
  const weights = Buffer.alloc(64 * 1024, 7);
  let requests = 0;
  let cancelled = 0;
  let finish = false;
  const files = Bun.serve({
    port: 0,
    fetch(req) {
      requests++;
      const from = Number(req.headers.get("range")?.match(/bytes=(\d+)-/)?.[1] ?? 0);
      let sent = from;
      req.signal.addEventListener("abort", () => cancelled++);
      return new Response(
        new ReadableStream({
          async pull(c) {
            while (!finish && sent >= 1024 && !req.signal.aborted) await Bun.sleep(20);
            if (sent >= weights.length || req.signal.aborted) return c.close();
            const n = finish ? weights.length - sent : 1024;
            c.enqueue(weights.subarray(sent, sent + n));
            sent += n;
          },
        }),
        { status: from ? 206 : 200 },
      );
    },
  });
  const dataDir = mkdtempSync(join(tmpdir(), "lm-cancel-"));
  const env = {
    URL: `http://127.0.0.1:${files.port}/tiny.gguf`,
    SHA256: createHash("sha256").update(weights).digest("hex"),
    SIZE: String(weights.length),
  };
  for (const [k, v] of Object.entries(env)) process.env[`KREWBOT_LOCAL_MODEL_${k}`] = v;
  let context = 65_536;
  let active = true;
  const lm = new LocalModel({
    builtIn: BUILT_IN,
    dataDir,
    runsOn: () => "mac",
    active: () => active,
    modelId: () => undefined,
    keepLoaded: () => true,
    context: () => context,
    changed() {},
    binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
    hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * GB },
    first: () => true,
    activity() {},
  });
  const until = async (ok: () => boolean) => {
    for (const end = Date.now() + 5000; !ok(); await Bun.sleep(20)) if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(50);
  };
  try {
    lm.choose(undefined); // chosen in Settings → Model: its download may start
    const first = lm.ready();
    await until(() => requests === 1);
    context = 131_072; // chosen while the first download runs
    const second = lm.ready();
    await until(() => requests === 2);
    await until(() => cancelled === 1);
    expect(requests).toBe(2);
    finish = true;
    // Both calls get the model at the context chosen last.
    expect(await first).toBe(await second);
    expect(lm.info().context).toBe(131_072);

    // Switching away mid-download stops it: no error shown.
    lm.unload();
    rmSync(join(dataDir, "models", "tiny.gguf"));
    finish = false;
    const third = lm.ready().catch((e: Error) => e.message);
    await until(() => requests === 3);
    active = false;
    lm.leave();
    expect(await third).toBeString();
    await until(() => cancelled === 2);
    expect([lm.info().state, lm.info().error]).toEqual(["idle", undefined]);

    // Delete while one is downloading (not the model in use): stopped first, then its part is gone.
    active = true;
    void lm.ready().catch(() => {});
    await until(() => requests === 4);
    active = false;
    await lm.delete("test");
    await until(() => cancelled === 3);
    expect(existsSync(join(dataDir, "models", "tiny.gguf.part"))).toBe(false);
  } finally {
    lm.stop();
    files.stop(true);
    for (const k of Object.keys(env)) delete process.env[`KREWBOT_LOCAL_MODEL_${k}`];
  }
}, 30_000);

// Seen in review: changing the context (or model) stopped llama-server under a reply being written.
test("another context waits for the reply being written, then loads", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "lm-switch-"));
  const weights = Buffer.from("tiny weights");
  mkdirSync(join(dataDir, "models"));
  writeFileSync(join(dataDir, "models", "tiny.gguf"), weights);
  const env = { URL: "http://127.0.0.1:1/tiny.gguf", SHA256: createHash("sha256").update(weights).digest("hex"), SIZE: "12" };
  for (const [k, v] of Object.entries(env)) process.env[`KREWBOT_LOCAL_MODEL_${k}`] = v;
  let context = 65_536;
  const lm = new LocalModel({
    builtIn: BUILT_IN,
    dataDir,
    runsOn: () => "mac",
    active: () => true,
    modelId: () => undefined,
    keepLoaded: () => true,
    context: () => context,
    changed() {},
    binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
    hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * GB },
    first: () => true,
    activity() {},
  });
  try {
    const old = await lm.ready();
    const res = await lm.gate.handle(
      new Request("http://x/v1/chat/completions", {
        method: "POST",
        body: JSON.stringify({ model: "test", stream: true, messages: [{ role: "user", content: "slow-reply" }] }),
      }),
      "/v1/chat/completions",
    );
    context = 131_072;
    const next = lm.ready();
    expect(await res.text()).toContain("Hello from the Mac.");
    expect(await next).not.toBe(old);
  } finally {
    lm.stop();
    for (const k of Object.keys(env)) delete process.env[`KREWBOT_LOCAL_MODEL_${k}`];
  }
}, 30_000);

// Seen in review: the Mac app kills a server that takes over 4 s to stop, and llama-server (a plain child
// process) outlived it, holding the model's memory.
test("a llama-server a killed run left behind is stopped at the next start; another process isn't", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "lm-leftover-"));
  const dir = join(dataDir, "models");
  mkdirSync(dir);
  writeFileSync(join(dir, "m.gguf"), "x");
  const left = await startLlama({
    binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
    model: LOCAL_MODELS[0]!,
    context: 65_536,
    file: join(dir, "m.gguf"),
    slotsDir: join(dir, "slots"),
    pidFile: join(dir, "llama-server.pid"),
  });
  const lm = () =>
    new LocalModel({
      builtIn: BUILT_IN,
      dataDir,
      runsOn: () => "mac",
      active: () => false,
      modelId: () => undefined,
      keepLoaded: () => true,
      context: () => 65_536,
      changed() {},
      hardware: mac(32),
      first: () => true,
      activity() {},
    });
  lm().stop();
  expect(await Promise.race([left.exited.then(() => "stopped"), Bun.sleep(3000).then(() => "running")])).toBe("stopped");
  // The pid now someone else's: left alone.
  const other = Bun.spawn(["sleep", "30"]);
  writeFileSync(join(dir, "llama-server.pid"), String(other.pid));
  lm().stop();
  await Bun.sleep(200);
  expect(other.exitCode).toBeNull();
  other.kill();
}, 30_000);

// Seen with Qwen 3.5 9B on a test Mac: thinking on, a reply ended with a stray "</think>" and a broken tool call.
test("each model starts with its settings: Qwen 3.5 9B thinking off, the others their tested sampling and effort", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-args-"));
  writeFileSync(join(dir, "m.gguf"), "x");
  const started = async (id: string) => {
    const l = await startLlama({
      binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
      model: LOCAL_MODELS.find((m) => m.id === id)!,
      context: 65_536,
      file: join(dir, "m.gguf"),
      slotsDir: join(dir, "slots"),
    });
    l.stop();
    await l.exited;
    const log = readFileSync(join(dir, "fake-llama.jsonl"), "utf8").trim().split("\n");
    return (JSON.parse(log.at(-1)!) as { started: string[] }).started.join(" ");
  };
  expect(await started("qwen3.5-9b")).toContain("--reasoning off --temp 0.7 --top-p 0.8 --top-k 20 --min-p 0 --presence-penalty 1.5 -c");
  // The context setting (64k here), for each of its two slots.
  expect(await started("qwen3.5-9b")).toContain("-c 131072 -np 2");
  // Each model's settings from the list; one without any keeps llama-server's defaults.
  expect(await started("gpt-oss-20b")).toContain("--jinja --reasoning-effort medium --temp 1 --top-p 1 --top-k 0 --min-p 0 -c");
  expect(await started("inkling-2-mini")).toContain("--jinja --reasoning-effort medium --temp 1 --min-p 0 -c");
  expect(await started("qwen4-35b-a3b")).toContain(
    "--jinja --reasoning on --reasoning-effort high --temp 1 --top-p 0.95 --top-k 20 --min-p 0 --presence-penalty 0 -c",
  );
  const bare = { ...LOCAL_MODELS.find((m) => m.id === "gpt-oss-20b")!, settings: undefined };
  expect(settingsArgs(bare)).toEqual([]);
  expect(settingsArgs({ ...bare, reasoning: "off", settings: { reasoning: "on" } })).toEqual(["--reasoning", "on"]);
}, 30_000);

test("a model with an MTP draft starts llama-server drafting with it, at the list's draft settings and ubatch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-draft-"));
  writeFileSync(join(dir, "m.gguf"), "x");
  const qwen = LOCAL_MODELS.find((m) => m.id === "qwen4-35b-a3b")!;
  const draft = { file: "mtp.gguf", sha256: "c".repeat(64), sizeBytes: 1, bytesPerToken: 64 };
  const started = async (model: LocalModelSpec, memoryGB?: number) => {
    const l = await startLlama({
      binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
      model,
      context: 131_072,
      file: join(dir, "m.gguf"),
      slotsDir: join(dir, "slots"),
      ...(memoryGB !== undefined ? { memoryGB } : {}),
    });
    l.stop();
    await l.exited;
    const log = readFileSync(join(dir, "fake-llama.jsonl"), "utf8").trim().split("\n");
    return (JSON.parse(log.at(-1)!) as { started: string[] }).started.join(" ");
  };
  const tuned = { ...qwen.settings, draftMax: 6, draftPMin: 0.7, draftCacheType: "q4_0", ubatch: 64 } as const;
  const args = await started({ ...qwen, draft, settings: tuned });
  expect(args).toContain(
    `--presence-penalty 0 --spec-type draft-mtp --spec-draft-model ${join(dir, "mtp.gguf")} --spec-draft-n-max 6 --spec-draft-p-min 0.7 -ctkd q4_0 -ctvd q4_0 -c 262144 -np 2 -ub 64 -b 2048 `,
  );
  // Without a draft: no drafting flags, whatever the settings; a ubatch above 2048 raises the batch with it.
  expect(await started({ ...qwen, settings: { ...tuned, ubatch: 4096 } })).toContain(
    "--presence-penalty 0 -c 262144 -np 2 -ub 4096 -b 4096 ",
  );
  expect(await started(qwen)).toContain("-ub 2048 -b 2048 --slot-save-path");
  // Under 24 GB no prompt cache in RAM (llama-server's default is up to 8 GiB): chats come back from their slot files.
  expect(await started(qwen, 8)).toContain(`--slot-save-path ${join(dir, "slots")} --cache-ram 0 --no-webui`);
  expect(await started(qwen, 24)).not.toContain("--cache-ram");
  expect(await started(qwen)).not.toContain("--fit");
  // Some MoE expert layers kept on the CPU (a 16 GB Mac): --n-cpu-moe, and only then llama-server's own fitting off.
  expect(await started({ ...qwen, settings: { ...qwen.settings, cpuMoeLayers: 12 } })).toContain(
    "--presence-penalty 0 --n-cpu-moe 12 --fit off -c 262144 -np 2 -ub 2048 -b 2048 --slot-save-path",
  );
  // A smaller KV cache for the model itself (a Mac with little memory): -ctk and -ctv, before the context.
  expect(await started({ ...qwen, settings: { ...qwen.settings, cacheType: "q4_0" } })).toContain(
    "--presence-penalty 0 -ctk q4_0 -ctv q4_0 -c 262144 -np 2 ",
  );
  // The model's own MTP head (settings.mtp, no draft file): drafting with no draft model; with a draft, the draft wins.
  expect(await started({ ...qwen, settings: { ...tuned, mtp: true } })).toContain(
    "--presence-penalty 0 --spec-type draft-mtp --spec-draft-n-max 6 --spec-draft-p-min 0.7 -ctkd q4_0 -ctvd q4_0 -c 262144 -np 2 -ub 64 -b 2048 ",
  );
  expect(await started({ ...qwen, draft, settings: { ...tuned, mtp: true } })).toContain(
    `--spec-type draft-mtp --spec-draft-model ${join(dir, "mtp.gguf")} --spec-draft-n-max 6`,
  );
}, 30_000);

test("a model on the ds4 engine starts ds4-server: its context per session, its slots as batched sessions, MTP, its vision encoder, no key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-ds4-"));
  writeFileSync(join(dir, "m.gguf"), "x");
  const qwen = LOCAL_MODELS.find((m) => m.id === "qwen4-35b-a3b")!;
  const l = await startLlama({
    binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
    // llama-server's tuning isn't ds4-server's: left out.
    model: {
      ...qwen,
      engine: "ds4",
      settings: { ...qwen.settings, mtp: true, draftMax: 6, ubatch: 64, cpuMoeLayers: 12 },
      vision: { file: "enc.gguf", sha256: "a".repeat(64), sizeBytes: 1 },
    },
    context: 65_536,
    file: join(dir, "m.gguf"),
    slotsDir: join(dir, "slots"),
  });
  l.stop();
  await l.exited;
  const log = readFileSync(join(dir, "fake-llama.jsonl"), "utf8").trim().split("\n");
  const { started: args, lock } = JSON.parse(log.at(-1)!) as { started: string[]; lock: string };
  // Seen on a Mac where another user's ds4 held /tmp/ds4.lock: ds4-server refused to start.
  expect(lock).toBe(join(dir, "slots", "ds4.lock"));
  expect(args.join(" ")).toBe(
    `--host 127.0.0.1 --port ${new URL(l.url).port} --ctx 65536 --batched-session 2 --mtp --vision ${join(dir, "enc.gguf")} -m ${join(dir, "m.gguf")}`,
  );
}, 30_000);

test("the gate sends ds4-server the model's settings under the call's own, and none of llama-server's slot fields", async () => {
  const paths: string[] = [];
  const bodies: Array<Record<string, unknown>> = [];
  const upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      paths.push(new URL(req.url).pathname);
      bodies.push((await req.json()) as Record<string, unknown>);
      return Response.json({ ok: true });
    },
  });
  const qwen = LOCAL_MODELS.find((m) => m.id === "qwen4-35b-a3b")!;
  const target = { url: `http://127.0.0.1:${upstream.port}`, key: "k", slots: 1, ds4: ds4Fields(qwen) };
  const gate = new LocalGate({
    ready: async () => target,
    current: () => target,
    crashed: async () => {},
    first: () => true,
    activity() {},
    slotsDir: mkdtempSync(join(tmpdir(), "lm-slots-")),
    used() {},
  });
  // Two chats through one slot: llama-server would save one's cache and restore the other's there.
  for (const session of ["a", "b"])
    await (
      await gate.handle(
        new Request("http://x/v1/chat/completions", {
          method: "POST",
          headers: { "x-opencode-session": session },
          body: JSON.stringify({ messages: [], stream: true, temperature: 0.2 }),
        }),
        "/v1/chat/completions",
      )
    ).text();
  expect(paths).toEqual(["/v1/chat/completions", "/v1/chat/completions"]);
  expect(bodies[1]).toEqual({
    think: true,
    reasoning_effort: "high",
    temperature: 0.2,
    top_p: 0.95,
    top_k: 20,
    min_p: 0,
    presence_penalty: 0,
    messages: [],
    stream: true,
  });
  upstream.stop(true);
});

describe("the shared start", () => {
  const fake = join(import.meta.dir, "../support/fake-llama-server.ts");
  const tools = [{ type: "function", function: { name: "mail_search", parameters: {} } }];
  const sys = { role: "system", content: "You are KrewBot." };
  let dir: string;
  const lines = () =>
    readFileSync(join(dir, "fake-llama.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, any>);
  const call = (gate: LocalGate, session: string, messages: unknown[]) =>
    gate
      .handle(
        new Request("http://x/v1/chat/completions", {
          method: "POST",
          headers: { "x-opencode-session": session },
          body: JSON.stringify({ model: "m", stream: true, tools, messages }),
        }),
        "/v1/chat/completions",
      )
      .then((r) => r.text());

  // Seen at 32K: OpenCode summarized the hidden turn before its first call, and that summary waited for the load the
  // read was holding up.
  test("a hidden turn that sends something else first (a summary): the read gives up, nothing saved, chats go on", async () => {
    dir = mkdtempSync(join(tmpdir(), "lm-start-"));
    writeFileSync(join(dir, "m.gguf"), "x");
    const l = await startLlama({
      binary: fake,
      model: { ...LOCAL_MODELS[0]!, slots: 1 },
      context: 65_536,
      file: join(dir, "m.gguf"),
      slotsDir: join(dir, "slots"),
    });
    const target = { url: l.url, key: l.key, slots: 1, start: "s1" };
    const gate = new LocalGate({
      ready: async () => target,
      current: () => target,
      crashed: async () => {},
      first: () => true,
      activity() {},
      slotsDir: join(dir, "slots"),
      sharedDir: join(dir, "start"),
      mayRead: () => true,
      disk: () => ({ free: 100e9, total: 1000e9 }),
      used() {},
    });
    try {
      let answer = "";
      const read = await gate.readStart(async (_marker, session) => {
        session("hidden");
        answer = await call(gate, "hidden", [sys, { role: "user", content: "You MUST summarize the conversation above." }]);
      }, false);
      expect(read).toBe(false);
      expect(answer).toContain("doesn't fit before a summary");
      expect(lines().some((e) => e.completion || e.body)).toBe(false);
      expect(existsSync(join(dir, "start")) ? readdirSync(join(dir, "start")) : []).toEqual([]);
      // Another chat isn't refused.
      expect(await call(gate, "c1", [sys, { role: "user", content: "hi" }])).toContain("Hello from the Mac.");
    } finally {
      l.stop();
    }
  }, 30_000);

  test("read once at the end of the tools, writing nothing, and kept apart; chats without a cache start from it; re-read when it changes", async () => {
    dir = mkdtempSync(join(tmpdir(), "lm-start-"));
    writeFileSync(join(dir, "m.gguf"), "x");
    const l = await startLlama({
      binary: fake,
      model: { ...LOCAL_MODELS[0]!, slots: 1 },
      context: 65_536,
      file: join(dir, "m.gguf"),
      slotsDir: join(dir, "slots"),
    });
    const target = { url: l.url, key: l.key, slots: 1, start: "s1" };
    let power = false;
    const gate = new LocalGate({
      ready: async () => target,
      current: () => target,
      crashed: async () => {},
      first: () => true,
      activity() {},
      slotsDir: join(dir, "slots"),
      sharedDir: join(dir, "start"),
      mayRead: () => power,
      disk: () => ({ free: 100e9, total: 1000e9 }),
      used() {},
    });
    try {
      const hidden = (system: typeof sys) => async (marker: string) =>
        expect(await call(gate, "hidden", [system, { role: "user", content: marker }])).toContain("[DONE]");
      expect(await gate.readStart(hidden(sys), false)).toBe(true);
      const start = `<system>You are KrewBot.</system><tools>${JSON.stringify(tools)}</tools><user>`;
      expect(lines().filter((e) => e.completion)).toEqual([{ completion: { text: start, n_predict: 0, id_slot: 0 } }]);
      // The hidden turn's call never reached the model as a chat.
      expect(lines().some((e) => e.body)).toBe(false);
      expect(readdirSync(join(dir, "start")).sort()).toEqual(["s1.bin", "s1.key"]);
      expect(readdirSync(join(dir, "slots"))).toEqual([]);

      // Two new chats: each starts from it (through a link, gone after); the first one's own cache is saved for later.
      await call(gate, "c1", [sys, { role: "user", content: "hi" }]);
      await call(gate, "c2", [sys, { role: "user", content: "hello" }]);
      const slots = lines().filter((e) => e.action);
      expect(slots.map((e) => `${e.action} ${e.filename}`)).toEqual([
        "save start-s1.bin",
        "restore start-s1-0.bin",
        "save c1.bin",
        "restore start-s1-0.bin",
      ]);
      expect(readdirSync(join(dir, "slots"))).toEqual(["c1.bin"]);
      // forget() (another model or context) leaves it.
      gate.forget();
      expect(readdirSync(join(dir, "start")).sort()).toEqual(["s1.bin", "s1.key"]);

      // Unchanged: not read again. Changed (an update's instructions): in the background, only on power or above half.
      const reads = () => lines().filter((e) => e.completion).length;
      expect(await gate.readStart(hidden(sys), true)).toBe(true);
      expect(reads()).toBe(1);
      const changed = { ...sys, content: "You are KrewBot, updated." };
      expect(await gate.readStart(hidden(changed), true)).toBe(false);
      expect([reads(), gate.stale]).toEqual([1, true]);
      power = true;
      expect(await gate.readStart(hidden(changed), true)).toBe(true);
      expect([reads(), gate.stale]).toEqual([2, false]);

      // A chat's new start after its summary: read ahead into its own cache, from the shared start, then saved.
      const summary = [changed, { role: "user", content: "Summary: we talked." }];
      expect(await gate.prefill("c1", { model: "m", tools, messages: summary })).toBe(true);
      expect(
        lines()
          .filter((e) => e.completion)
          .at(-1)!.completion.text,
      ).toEndWith("<user>Summary: we talked.</user><user>");
      expect(
        lines()
          .filter((e) => e.action)
          .slice(-2)
          .map((e) => `${e.action} ${e.filename}`),
      ).toEqual(["restore start-s1-0.bin", "save c1.bin"]);
    } finally {
      l.stop();
    }
  }, 30_000);

  /** A gate on a fake llama-server with `slots` slots, its shared start read (as setup does); `first`: a person's call. */
  const startGate = async (slots: number, first: (session: string | undefined) => boolean) => {
    dir = mkdtempSync(join(tmpdir(), "lm-start-"));
    writeFileSync(join(dir, "m.gguf"), "x");
    const l = await startLlama({
      binary: fake,
      model: { ...LOCAL_MODELS[0]!, slots },
      context: 65_536,
      file: join(dir, "m.gguf"),
      slotsDir: join(dir, "slots"),
    });
    const target = { url: l.url, key: l.key, slots, start: "s1" };
    const gate = new LocalGate({
      ready: async () => target,
      current: () => target,
      crashed: async () => {},
      first,
      activity() {},
      slotsDir: join(dir, "slots"),
      sharedDir: join(dir, "start"),
      mayRead: () => true,
      stable: () => true,
      disk: () => ({ free: 100e9, total: 1000e9 }),
      used() {},
    });
    const hidden = (system: typeof sys) => async (marker: string) =>
      expect(await call(gate, "hidden", [system, { role: "user", content: marker }])).toContain("[DONE]");
    expect(await gate.readStart(hidden(sys), false)).toBe(true);
    return { l, gate, hidden };
  };
  const timed = async <T>(p: Promise<T>) => {
    const t0 = Date.now();
    const v = await p;
    return { v, ms: Date.now() - t0 };
  };

  test("a person's turn stops a background read at once: the shared start's re-read and another chat's read-ahead; a chat's own read-ahead it waits for", async () => {
    // Background work (the hidden turn, workers) isn't a person's: only "p…" chats are.
    const { l, gate, hidden } = await startGate(1, (s) => !!s?.startsWith("p"));
    try {
      // The start changed (an update): its re-read in the background gives way to a person's turn, and is due again.
      const reread = gate.readStart(hidden({ role: "system", content: "You are KrewBot, updated. slow-read" }), true);
      await Bun.sleep(300);
      const person = await timed(call(gate, "p1", [sys, { role: "user", content: "hi" }]));
      expect(person.ms).toBeLessThan(1000);
      expect(await reread).toBe(false);
      expect(gate.stale).toBe(true);

      // Another chat's start after its summary, read ahead: a person's turn in this chat stops it too.
      const ahead = gate.prefill("c1", { model: "m", tools, messages: [sys, { role: "user", content: "Summary. slow-read" }] });
      await Bun.sleep(300);
      const other = await timed(call(gate, "p2", [sys, { role: "user", content: "hello" }]));
      expect(other.ms).toBeLessThan(1000);
      expect(await ahead).toBe(false);

      // The person's own chat: its next call waits for its read-ahead, which isn't stopped, and goes on from it.
      const own = gate.prefill("p3", { model: "m", tools, messages: [sys, { role: "user", content: "Summary 3. slow-read" }] });
      await Bun.sleep(300);
      const mine = await timed(
        call(gate, "p3", [sys, { role: "user", content: "Summary 3. slow-read" }, { role: "user", content: "next" }]),
      );
      expect(await own).toBe(true);
      expect(mine.ms).toBeGreaterThan(900);
      const done = lines()
        .filter((e) => e.completionDone)
        .map((e) => e.completionDone.stopped);
      expect(done).toEqual([true, true, false]);
    } finally {
      l.stop();
    }
  }, 30_000);

  test("two slots: two new chats at once each start from the shared start in their own slot, then keep it", async () => {
    const { l, gate } = await startGate(2, () => true);
    try {
      // Each slot restores the start through a link of its own: one shared name, removed when the first is done,
      // was gone for the other (seen with a real llama-server: "couldn't restore the shared start").
      const warned: string[] = [];
      const spy = spyOn(console, "error").mockImplementation((...a: unknown[]) => void warned.push(a.join(" ")));
      // Both slots hold other chats: each new chat's start waits behind saving the chat it takes the slot of.
      await Promise.all(["o1", "o2"].map((s) => call(gate, s, [sys, { role: "user", content: `${s} slow-reply` }])));
      const first = await Promise.all(["c1", "c2"].map((s) => call(gate, s, [sys, { role: "user", content: `${s} slow-reply` }])));
      for (const r of first) expect(r).toContain("[DONE]");
      const restores = lines().filter((e) => e.action === "restore" && /^start-/.test(e.filename) && !e.failed);
      expect(new Set(restores.map((e) => e.filename)).size).toBe(2);
      expect(restores.length).toBe(4);
      // Each read its start from the saved file: none failed and fell back to reading it all.
      expect(lines().filter((e) => e.action === "restore" && e.failed)).toEqual([]);
      expect(readdirSync(join(dir, "slots")).filter((f) => f.startsWith("start-"))).toEqual([]);
      // Their next calls stay in their slots: nothing saved or restored.
      const before = lines().filter((e) => e.action).length;
      await Promise.all(
        ["c1", "c2"].map((s) => call(gate, s, [sys, { role: "user", content: `${s} slow-reply` }, { role: "user", content: "more" }])),
      );
      expect(lines().filter((e) => e.action).length).toBe(before);
      spy.mockRestore();
      expect(warned.filter((w) => w.includes("shared start"))).toEqual([]);
    } finally {
      l.stop();
    }
  }, 30_000);

  test("on the stable context, conversations' caches stay within a byte budget (5% of a small disk), none saved with under 20 GB free; off, the 24 most recent", async () => {
    dir = mkdtempSync(join(tmpdir(), "lm-budget-"));
    writeFileSync(join(dir, "m.gguf"), "x");
    const l = await startLlama({
      binary: fake,
      model: { ...LOCAL_MODELS[0]!, slots: 1 },
      context: 65_536,
      file: join(dir, "m.gguf"),
      slotsDir: join(dir, "slots"),
    });
    const target = { url: l.url, key: l.key, slots: 1 };
    // Each saved file is 2 bytes; 5% of 100 bytes keeps two.
    let disk = { free: 100e9, total: 100 };
    const gate = new LocalGate({
      ready: async () => target,
      current: () => target,
      crashed: async () => {},
      first: () => true,
      activity() {},
      slotsDir: join(dir, "slots"),
      disk: () => disk,
      stable: () => stable,
      used() {},
    });
    let stable = false;
    try {
      // The stable context off: the 24 most recent, whatever the disk.
      for (let i = 0; i < 26; i++) await call(gate, `old${i}`, [sys, { role: "user", content: `old${i}` }]);
      expect(readdirSync(join(dir, "slots")).length).toBe(24);
      for (const f of readdirSync(join(dir, "slots"))) rmSync(join(dir, "slots", f));
      stable = true;
      for (const s of ["a", "b", "c", "d"]) {
        await call(gate, s, [sys, { role: "user", content: s }]);
        await Bun.sleep(10);
      }
      expect(readdirSync(join(dir, "slots")).sort()).toEqual(["b.bin", "c.bin"]);
      disk = { free: 19e9, total: 1000e9 };
      await call(gate, "e", [sys, { role: "user", content: "e" }]);
      expect(readdirSync(join(dir, "slots")).sort()).toEqual(["b.bin", "c.bin"]);
    } finally {
      l.stop();
    }
  }, 30_000);

  test("at setup, chats wait for the read and start from it; a failed read doesn't stop them", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-setup-"));
    const weights = Buffer.from("tiny weights");
    mkdirSync(join(dataDir, "models"));
    writeFileSync(join(dataDir, "models", "tiny.gguf"), weights);
    const env = { URL: "http://127.0.0.1:1/tiny.gguf", SHA256: createHash("sha256").update(weights).digest("hex"), SIZE: "12" };
    for (const [k, v] of Object.entries(env)) process.env[`KREWBOT_LOCAL_MODEL_${k}`] = v;
    dir = join(dataDir, "models");
    let fail = false;
    let during = "";
    const lm: LocalModel = new LocalModel({
      builtIn: BUILT_IN,
      dataDir,
      runsOn: () => "mac",
      active: () => true,
      modelId: () => undefined,
      keepLoaded: () => true,
      context: () => 65_536,
      changed() {},
      binary: fake,
      hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * GB },
      first: () => true,
      activity() {},
      stableStart: () => true,
      // Not this machine's disk: below 20 GB free, nothing is saved.
      disk: () => ({ free: 100e9, total: 1000e9 }),
      readStart: async (marker) => {
        if (fail) throw new Error("no engine");
        during = lm.info().state;
        await Bun.sleep(200);
        return call(lm.gate, "hidden", [sys, { role: "user", content: marker }]);
      },
    });
    try {
      const reply = await call(lm.gate, "c1", [sys, { role: "user", content: "hi" }]);
      expect(reply).toContain("Hello from the Mac.");
      // The read is part of the model's setup: it shows as loading (no new state for older apps).
      expect(during).toBe("loading");
      const order = lines()
        .filter((e) => e.completion || e.action || e.body)
        .map((e) => (e.completion ? "read" : e.action ? `${e.action} ${e.filename.replace(/[0-9a-f]{16}/, "*")}` : "chat"));
      expect(order).toEqual(["read", "save start-*.bin", "restore start-*-0.bin", "chat"]);
      // A failed read at the next load (another start): chats aren't stopped, they read it themselves.
      lm.unload();
      rmSync(join(dataDir, "models", "start"), { recursive: true });
      fail = true;
      expect(await call(lm.gate, "c2", [sys, { role: "user", content: "hi" }])).toContain("Hello from the Mac.");
    } finally {
      lm.stop();
      for (const k of Object.keys(env)) delete process.env[`KREWBOT_LOCAL_MODEL_${k}`];
    }
  }, 30_000);

  // Every read of the shared start the model begins from now on; the returned wait ends once they've all finished (and the
  // model noted the day), or fails after 10 s.
  const settled = (lm: LocalModel) => {
    const running = new Set<Promise<unknown>>();
    const own = lm as unknown as { readStart(background: boolean): Promise<unknown> };
    const read = own.readStart.bind(lm);
    own.readStart = (background) => {
      const p = read(background);
      running.add(p);
      void p.finally(() => running.delete(p));
      return p;
    };
    return async () => {
      for (const end = Date.now() + 10_000; running.size; await Promise.race([...running, Bun.sleep(50)]))
        if (Date.now() > end) throw new Error("a read of the start didn't finish in 10 s");
    };
  };

  // A template that writes the date (Glimmer's: "Current date: …", from the Mac's clock and time zone) changes the start
  // every day, and a model kept loaded for days had every new chat read it in full.
  for (const dated of [true, false]) {
    test(`a new day, ${dated ? "a dated" : "an undated"} start: read again once, in the background, when nothing runs`, async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "lm-day-"));
      const weights = Buffer.from("tiny weights");
      mkdirSync(join(dataDir, "models"));
      writeFileSync(join(dataDir, "models", "tiny.gguf"), weights);
      const env = { URL: "http://127.0.0.1:1/tiny.gguf", SHA256: createHash("sha256").update(weights).digest("hex"), SIZE: "12" };
      for (const [k, v] of Object.entries(env)) process.env[`KREWBOT_LOCAL_MODEL_${k}`] = v;
      dir = join(dataDir, "models");
      let clock = Date.parse("2026-12-10T22:30:00Z");
      let zone = "Europe/Madrid";
      let busy = false;
      let asked = 0;
      // What the template writes: the engine's date.
      const day = () => new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(clock);
      const start = () => ({ role: "system", content: dated ? `You are KrewBot. Current date: ${day()}.` : "You are KrewBot." });
      const lm: LocalModel = new LocalModel({
        builtIn: BUILT_IN,
        dataDir,
        runsOn: () => "mac",
        active: () => true,
        modelId: () => undefined,
        keepLoaded: () => true,
        context: () => 65_536,
        changed() {},
        binary: fake,
        hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * GB },
        first: () => true,
        activity() {},
        stableStart: () => true,
        disk: () => ({ free: 100e9, total: 1000e9 }),
        busy: () => busy,
        mayWork: () => true,
        now: () => clock,
        engineTimeZone: () => zone,
        readStart: async (marker) => {
          asked++;
          return call(lm.gate, "hidden", [start(), { role: "user", content: marker }]);
        },
      });
      const idle = (lm as unknown as { idleCheck(): void }).idleCheck.bind(lm);
      const reads = () => lines().filter((e) => e.completion);
      // Waits for the reads begun so far (a check starts one at once, or not at all), not for a fixed time.
      const settle = settled(lm);
      try {
        expect(await call(lm.gate, "c1", [start(), { role: "user", content: "hi" }])).toContain("Hello from the Mac.");
        await settle();
        expect([asked, reads().length]).toEqual([1, 1]);
        // Same day: nothing.
        idle();
        await settle();
        expect(asked).toBe(1);

        // Past midnight on the Mac, while a reply runs: not now.
        clock = Date.parse("2026-12-10T23:30:00Z");
        busy = true;
        idle();
        await settle();
        expect(asked).toBe(1);
        // Once it's done: read again. A dated start is new, read with the new date; an undated one is the same and isn't
        // read into the model again.
        busy = false;
        idle();
        await settle();
        expect([asked, reads().length]).toEqual([2, dated ? 2 : 1]);
        if (dated) expect(reads().at(-1)!.completion.text).toContain("Current date: 2026-12-11.");
        // Once a day: the next check that day does nothing.
        idle();
        await settle();
        expect(asked).toBe(2);

        // The Mac moved to another time zone, where it's still the 10th: that day's start.
        zone = "America/New_York";
        idle();
        await settle();
        expect([asked, reads().length]).toEqual([3, dated ? 3 : 1]);
        if (dated) expect(reads().at(-1)!.completion.text).toContain("Current date: 2026-12-10.");

        // Not loaded: nothing. The next load reads its own day's start, and doesn't read it twice.
        lm.unload();
        clock = Date.parse("2026-12-12T15:00:00Z");
        idle();
        await settle();
        expect(asked).toBe(3);
        expect(await call(lm.gate, "c2", [start(), { role: "user", content: "hello" }])).toContain("Hello from the Mac.");
        await settle();
        expect(asked).toBe(4);
        if (dated) expect(reads().at(-1)!.completion.text).toContain("Current date: 2026-12-12.");
        idle();
        await settle();
        expect(asked).toBe(4);
      } finally {
        lm.stop();
        for (const k of Object.keys(env)) delete process.env[`KREWBOT_LOCAL_MODEL_${k}`];
      }
    }, 30_000);
  }

  // A template that writes the date (Glimmer's: "Current date: …", from the Mac's clock and time zone) changes the start
  // every day, and a model kept loaded for days had every new chat read it in full.
  {
    const dated = true;
    test("a read that began before midnight and ended after it: the new day's start is still read", async () => {
      const dataDir = mkdtempSync(join(tmpdir(), "lm-day-"));
      const weights = Buffer.from("tiny weights");
      mkdirSync(join(dataDir, "models"));
      writeFileSync(join(dataDir, "models", "tiny.gguf"), weights);
      const env = { URL: "http://127.0.0.1:1/tiny.gguf", SHA256: createHash("sha256").update(weights).digest("hex"), SIZE: "12" };
      for (const [k, v] of Object.entries(env)) process.env[`KREWBOT_LOCAL_MODEL_${k}`] = v;
      dir = join(dataDir, "models");
      let clock = Date.parse("2026-12-10T22:30:00Z");
      const zone = "Europe/Madrid";
      const busy = false;
      let asked = 0;
      let hold: Promise<void> | undefined;
      // What the template writes: the engine's date.
      const day = () => new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(clock);
      const start = () => ({ role: "system", content: dated ? `You are KrewBot. Current date: ${day()}.` : "You are KrewBot." });
      const lm: LocalModel = new LocalModel({
        builtIn: BUILT_IN,
        dataDir,
        runsOn: () => "mac",
        active: () => true,
        modelId: () => undefined,
        keepLoaded: () => true,
        context: () => 65_536,
        changed() {},
        binary: fake,
        hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * GB },
        first: () => true,
        activity() {},
        stableStart: () => true,
        disk: () => ({ free: 100e9, total: 1000e9 }),
        busy: () => busy,
        mayWork: () => true,
        now: () => clock,
        engineTimeZone: () => zone,
        readStart: async (marker) => {
          asked++;
          // The template writes the date as the read begins.
          const first = start();
          await hold;
          return call(lm.gate, "hidden", [first, { role: "user", content: marker }]);
        },
      });
      const idle = (lm as unknown as { idleCheck(): void }).idleCheck.bind(lm);
      const reads = () => lines().filter((e) => e.completion);
      // Waits for the reads begun so far (a check starts one at once, or not at all), not for a fixed time.
      const settle = settled(lm);
      try {
        expect(await call(lm.gate, "c1", [start(), { role: "user", content: "hi" }])).toContain("Hello from the Mac.");
        // A re-read for another reason (an update) begins at 23:59 and is still running past midnight.
        let release = () => {};
        hold = new Promise<void>((r) => (release = r));
        clock = Date.parse("2026-12-10T22:59:00Z");
        lm.gate.stale = true;
        idle();
        expect(asked).toBe(2);
        clock = Date.parse("2026-12-10T23:01:00Z");
        idle();
        release();
        hold = undefined;
        await settle();
        expect(asked).toBe(2);
        expect(reads().at(-1)!.completion.text).toContain("Current date: 2026-12-10.");
        // It saved the 10th's start: the next check reads the 11th's.
        idle();
        await settle();
        expect(asked).toBe(3);
        expect(reads().at(-1)!.completion.text).toContain("Current date: 2026-12-11.");
      } finally {
        lm.stop();
        for (const k of Object.keys(env)) delete process.env[`KREWBOT_LOCAL_MODEL_${k}`];
      }
    }, 30_000);
  }

  test("llama-server has no host prompt cache, and the list's chat template when the start is shared", async () => {
    dir = mkdtempSync(join(tmpdir(), "lm-tmpl-"));
    writeFileSync(join(dir, "m.gguf"), "x");
    const l = await startLlama({
      binary: fake,
      model: LOCAL_MODELS[0]!,
      context: 65_536,
      file: join(dir, "m.gguf"),
      slotsDir: join(dir, "slots"),
      chatTemplateFile: join(dir, "t.jinja"),
      stable: true,
    });
    l.stop();
    expect((lines()[0]!.started as string[]).join(" ")).toContain("--cache-ram 0 --chat-template-file " + join(dir, "t.jinja"));
    // Off the stable context: llama-server's own arguments as before.
    rmSync(join(dir, "fake-llama.jsonl"));
    const off = await startLlama({
      binary: fake,
      model: LOCAL_MODELS[0]!,
      context: 65_536,
      file: join(dir, "m.gguf"),
      slotsDir: join(dir, "slots"),
    });
    off.stop();
    expect((lines()[0]!.started as string[]).join(" ")).not.toContain("--cache-ram");
  }, 30_000);

  test("ds4-server on the stable context keeps its prefix cache on disk: the smaller of 10 GiB and 5% of the disk", () => {
    dir = mkdtempSync(join(tmpdir(), "lm-ds4kv-"));
    const kv = join(dir, "ds4-kv");
    expect(ds4DiskCache(dir, 100 * GB)).toEqual(["--kv-disk-dir", kv, "--kv-disk-space-mb", "5120"]);
    expect(ds4DiskCache(dir, 1000 * GB)).toEqual(["--kv-disk-dir", kv, "--kv-disk-space-mb", "10240"]);
    expect(existsSync(kv)).toBe(true);
  });

  test("background reads run on power or with the battery above half", () => {
    expect(powerOk("Now drawing from 'AC Power'\n -InternalBattery-0 (id=1)\t20%; charging;")).toBe(true);
    expect(powerOk("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t51%; discharging;")).toBe(true);
    expect(powerOk("Now drawing from 'Battery Power'\n -InternalBattery-0 (id=1)\t50%; discharging;")).toBe(false);
    expect(powerOk("Now drawing from 'AC Power'\n")).toBe(true);
  });
});

test("the context setting: offered where the model in use fits it, refused where it doesn't", () => {
  const gemma = LOCAL_MODELS.find((m) => m.id === "gemma-4-26b-a4b")!;
  // Gemma 4 26B at 2×64k measured 18.1 GB: on a 32 GB Mac (21.3 GB for the GPU) 128k fits; on a smaller limit not.
  expect(CONTEXT_CHOICES.map((c) => fits(gemma, mac(32), c))).toEqual([true, true, true, true]);
  const tight = { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 19 * GB };
  expect(CONTEXT_CHOICES.map((c) => fits(gemma, tight, c))).toEqual([true, true, true, false]);
  let context = 65_536;
  const lm = new LocalModel({
    builtIn: BUILT_IN,
    dataDir: mkdtempSync(join(tmpdir(), "lm-ctx-")),
    runsOn: () => "mac",
    active: () => true,
    modelId: () => "gemma-4-26b-a4b",
    keepLoaded: () => true,
    context: () => context,
    changed() {},
    binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
    hardware: tight,
    first: () => true,
    activity() {},
  });
  expect(lm.info().contexts).toEqual([
    { tokens: 32_768, fits: true },
    { tokens: 49_152, fits: true },
    { tokens: 65_536, fits: true },
    { tokens: 131_072, fits: false },
  ]);
  expect(() => lm.checkContext(131_072)).toThrow(NO_ROOM_FOR_CONTEXT);
  lm.checkContext(65_536);
  context = 131_072;
  expect(lm.info().context).toBe(131_072);
  // At 128k Gemma no longer fits this Mac, but still does at the shortest context: listed greyed, not hidden.
  const entry = lm.info().models.find((m) => m.id === "gemma-4-26b-a4b")!;
  expect([entry.fits, entry.fitsShortest]).toEqual([false, true]);
  lm.stop();
});

test("a memory note says the lines added and removed", () => {
  expect(lineDiff("# M\n- a\n- b\n", "# M\n- a\n- c\n")).toBe("+ - c\n- - b");
});

test("OpenCode gets a local provider as an OpenAI-compatible one, with the context setting and no call time limit", () => {
  const config = opencodeProviderConfig(
    PROVIDERS["mac-local"],
    { baseUrl: "http://127.0.0.1:1/model", token: "dummy" },
    ["gemma-4-26b-a4b", "gemma-4-26b-a4b"],
    131_072,
  );
  expect(config).toEqual({
    "mac-local": {
      name: "Run on this Mac",
      package: "@ai-sdk/openai-compatible",
      settings: { baseURL: "http://127.0.0.1:1/model/v1", apiKey: "dummy", timeout: false, headerTimeout: false },
      models: { "gemma-4-26b-a4b": { name: "gemma-4-26b-a4b", limit: { context: 131_072, output: 8192 }, capabilities: { tools: true } } },
    },
  });
});

test("a model's byMemory placement replaces its CPU layers and GPU bytes on a Mac with that much memory", async () => {
  // 20 expert layers on the CPU at 16 GB, 14 from 18 GB, all on the GPU from 24 GB.
  const ora: LocalModelSpec = {
    id: "qwen4-ora",
    name: "Qwen4 Ora",
    file: "qwen4-ora.gguf",
    sha256: "e".repeat(64),
    sizeBytes: 11_870_000_000,
    gpuBytes: 8_200_000_000,
    minMemoryGB: 16,
    slots: 1,
    bytesPerToken: 28_000,
    settings: { mtp: true, cpuMoeLayers: 20 },
    byMemory: [
      { minMemoryGB: 24, cpuMoeLayers: 0, gpuBytes: 13_000_000_000 },
      { minMemoryGB: 18, cpuMoeLayers: 14, gpuBytes: 9_600_000_000 },
    ],
  };
  const at = (gb: number) => placed(ora, { memoryGB: gb });
  expect([16, 17, 18, 23, 24, 32].map((gb) => [at(gb).settings?.cpuMoeLayers, at(gb).gpuBytes])).toEqual([
    [20, 8_200_000_000],
    [20, 8_200_000_000],
    [14, 9_600_000_000],
    [14, 9_600_000_000],
    [undefined, 13_000_000_000],
    [undefined, 13_000_000_000],
  ]);
  expect(at(24).settings).toEqual({ mtp: true });
  expect(settingsArgs(at(18)).join(" ")).toContain("--n-cpu-moe 14 --fit off");
  expect(settingsArgs(at(24)).join(" ")).not.toContain("--n-cpu-moe");
  // The fit check counts the placement's bytes: all on the GPU doesn't fit 18 GB, 14 layers on the CPU does.
  const hw = (gb: number) => ({ appleSilicon: true, memoryGB: gb, gpuLimitBytes: gpuLimit(gb * 2 ** 30) });
  expect(fits({ ...ora, settings: { mtp: true }, gpuBytes: 13_000_000_000 }, hw(18), 65_536)).toBe(false);
  expect(fits(at(18), hw(18), 65_536)).toBe(true);
  // The Mac's list in use is placed: on 18 GB a default placement too big for it is replaced by one that fits.
  const big = { ...ora, gpuBytes: 12_000_000_000 };
  expect(fits(big, hw(18), 65_536)).toBe(false);
  const list = { ...BUILT_IN, models: [big], tiers: [], recommended: [{ minMemoryGB: 16, model: ora.id, context: 65_536 }] };
  const lm = new LocalModel({
    builtIn: list,
    dataDir: mkdtempSync(join(tmpdir(), "lm-placed-")),
    runsOn: () => "mac",
    active: () => false,
    modelId: () => undefined,
    keepLoaded: () => true,
    context: () => 65_536,
    changed() {},
    binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
    hardware: hw(18),
    first: () => true,
    activity() {},
  });
  expect([lm.info().recommended, lm.info().models[0]?.fits]).toEqual([ora.id, true]);
  lm.stop();
});

// Seen on the Mac Studio (2026-12-11): a browser screenshot in a chat made ds4-server refuse every later call
// ("image input requires starting ds4-server with --vision FILE"): the chat stopped answering.
test("images in a call reach the model on this Mac as a note: it reads text only", async () => {
  const seen: unknown[] = [];
  const upstream = Bun.serve({
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname.startsWith("/slots/")) return Response.json({});
      seen.push(((await req.json()) as { messages: unknown }).messages);
      return Response.json({ ok: true });
    },
  });
  const target = { url: `http://127.0.0.1:${upstream.port}`, key: "k", slots: 1 };
  const gate = new LocalGate({
    ready: async () => target,
    current: () => target,
    crashed: async () => {},
    first: () => true,
    activity() {},
    slotsDir: mkdtempSync(join(tmpdir(), "lm-slots-")),
    used() {},
  });
  const messages = [
    { role: "user", content: "find flights" },
    {
      role: "tool",
      tool_call_id: "c1",
      content: [
        { type: "text", text: "Screenshot of https://example.com" },
        { type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } },
      ],
    },
  ];
  const res = await gate.handle(
    new Request("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages }) }),
    "/v1/chat/completions",
  );
  await res.text();
  expect(seen).toEqual([
    [
      messages[0],
      {
        ...messages[1],
        content: [
          { type: "text", text: "Screenshot of https://example.com" },
          { type: "text", text: IMAGE_LEFT_OUT },
        ],
      },
    ],
  ]);
  expect(withoutImages({ messages: [messages[0]] })).toEqual({ messages: [messages[0]] });
  // Other shapes of an image: OpenAI's input_image and a file that is one (a PDF stays).
  const file = (file_data: string) => ({ role: "user", content: [{ type: "file", file: { filename: "f", file_data } }] });
  const note = { role: "user", content: [{ type: "text", text: IMAGE_LEFT_OUT }] };
  expect(
    withoutImages({ messages: [file("data:image/png;base64,AA"), { role: "user", content: [{ type: "input_image", image_url: "x" }] }] }),
  ).toEqual({
    messages: [note, note],
  });
  expect(withoutImages({ messages: [file("data:application/pdf;base64,AA")] })).toEqual({
    messages: [file("data:application/pdf;base64,AA")],
  });
  // A model with vision (ds4-server with its encoder) gets them as they are.
  const vision = { ...target, vision: true };
  const seeing = new LocalGate({
    ready: async () => vision,
    current: () => vision,
    crashed: async () => {},
    first: () => true,
    activity() {},
    slotsDir: mkdtempSync(join(tmpdir(), "lm-slots-")),
    used() {},
  });
  await (
    await seeing.handle(
      new Request("http://x/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages }) }),
      "/v1/chat/completions",
    )
  ).text();
  expect(seen.at(-1)).toEqual(messages);
  upstream.stop(true);
});

// The ds4 model's vision encoder came in a later list than the model: a Mac that already has the model fetches only
// the encoder, counts it on the GPU, and starts ds4-server with it.
test("a vision encoder added to a downloaded model: only it is fetched, it counts on the GPU, ds4-server gets --vision", async () => {
  const dataDir = mkdtempSync(join(tmpdir(), "lm-vision-"));
  const weights = Buffer.from("tiny weights");
  const encoder = Buffer.from("tiny encoder");
  const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");
  const fetched: string[] = [];
  const files = Bun.serve({
    port: 0,
    fetch(req) {
      const name = new URL(req.url).pathname.split("/").pop()!;
      fetched.push(name);
      return new Response(name === "enc.gguf" ? encoder : weights);
    },
  });
  process.env.KREWBOT_LOCAL_MODEL_BASE_URL = `http://127.0.0.1:${files.port}/`;
  const ds4: LocalModelSpec = {
    id: "ds4-tiny",
    name: "DS4 tiny",
    file: "tiny.gguf",
    sha256: sha(weights),
    sizeBytes: weights.length,
    gpuBytes: 10 * GB,
    minMemoryGB: 16,
    slots: 1,
    bytesPerToken: 1000,
    engine: "ds4",
    vision: { file: "enc.gguf", sha256: sha(encoder), sizeBytes: 2 * GB },
  };
  // 12 GB on the GPU with the encoder: 10 GB of weights alone would fit an 11 GB limit, the encoder doesn't.
  const hw = (gb: number) => ({ appleSilicon: true, memoryGB: 64, gpuLimitBytes: gb * GB });
  expect([fits({ ...ds4, vision: undefined }, hw(11), 1000), fits(ds4, hw(11), 1000), fits(ds4, hw(13), 1000)]).toEqual([
    true,
    false,
    true,
  ]);
  mkdirSync(join(dataDir, "models"), { recursive: true });
  writeFileSync(join(dataDir, "models", "tiny.gguf"), weights);
  const lm = new LocalModel({
    builtIn: { models: [{ ...ds4, vision: { ...ds4.vision!, sizeBytes: encoder.length } }], tiers: [{ minMemoryGB: 16, model: ds4.id }] },
    dataDir,
    runsOn: () => "mac",
    active: () => true,
    modelId: () => ds4.id,
    keepLoaded: () => true,
    context: () => 65_536,
    changed() {},
    binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
    ds4Binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
    hardware: hw(48),
    first: () => true,
    activity() {},
  });
  try {
    const target = await lm.ready();
    expect(fetched).toEqual(["enc.gguf"]);
    expect(target.vision).toBe(true);
    const log = readFileSync(join(dataDir, "models", "fake-llama.jsonl"), "utf8")
      .trim()
      .split("\n");
    const { started } = JSON.parse(log.at(-1)!) as { started: string[] };
    expect(started.join(" ")).toContain(`--vision ${join(dataDir, "models", "enc.gguf")} -m`);
  } finally {
    lm.stop();
    files.stop(true);
    delete process.env.KREWBOT_LOCAL_MODEL_BASE_URL;
  }
}, 30_000);

// An app update brings another llama-server build; the next start may also load another model. A cache saved by the
// old one must not be restored into the new one: another build can read the file without an error and continue from
// state it didn't write.
test("a saved conversation cache is restored only into the model and llama-server build that wrote it", async () => {
  const fake = join(import.meta.dir, "../support/fake-llama-server.ts");
  const dir = mkdtempSync(join(tmpdir(), "lm-stamp-"));
  writeFileSync(join(dir, "m.gguf"), "x");
  const slotsDir = join(dir, "slots");
  const sharedDir = join(dir, "start");
  const actions = () =>
    readFileSync(join(dir, "fake-llama.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, any>)
      .filter((e) => e.action)
      .map((e) => `${e.action} ${e.filename}${e.failed ? " failed" : ""}`);
  // One app run: its engine (build) and model (cache); chats c1 then c2 through one slot, so c1's cache is saved.
  const run = async (build: string, cache: string, sessions: string[]) => {
    writeFileSync(join(dir, "build"), build);
    rmSync(join(dir, "fake-llama.jsonl"), { force: true });
    const l = await startLlama({
      binary: fake,
      model: { ...LOCAL_MODELS[0]!, slots: 1 },
      context: 65_536,
      file: join(dir, "m.gguf"),
      slotsDir,
    });
    const target = { url: l.url, key: l.key, slots: 1, cache };
    const gate = new LocalGate({
      ready: async () => target,
      current: () => target,
      crashed: async () => {},
      first: () => true,
      activity() {},
      slotsDir,
      sharedDir,
      disk: () => ({ free: 100e9, total: 1000e9 }),
      used() {},
    });
    try {
      for (const session of sessions)
        await (
          await gate.handle(
            new Request("http://x/v1/chat/completions", {
              method: "POST",
              headers: { "x-opencode-session": session },
              body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], stream: true }),
            }),
            "/v1/chat/completions",
          )
        ).text();
      return actions();
    } finally {
      l.stop();
      await l.exited;
    }
  };
  try {
    expect(await run("b13132-old", "m1", ["c1", "c2"])).toEqual(["save c1.bin"]);
    // A shared start the old build wrote goes too.
    mkdirSync(sharedDir, { recursive: true });
    writeFileSync(join(sharedDir, "s1.bin"), "kv");
    // Same model and build after a restart: c1 comes back from its cache.
    expect(await run("b13132-old", "m1", ["c1", "c2"])).toEqual(["restore c1.bin", "save c1.bin"]);
    expect(existsSync(join(sharedDir, "s1.bin"))).toBe(true);
    // The update's build: the old cache isn't restored, it's gone, and so is the old shared start.
    expect(await run("b13445-new", "m1", ["c1"])).toEqual([]);
    expect(readdirSync(slotsDir)).toEqual([]);
    expect(existsSync(sharedDir)).toBe(false);
    // Another model on the same build: the same.
    expect(await run("b13445-new", "m1", ["c1", "c2"])).toEqual(["save c1.bin"]);
    expect(await run("b13445-new", "m2", ["c1"])).toEqual([]);
    expect(readdirSync(slotsDir)).toEqual([]);
    // The build can't be asked: nothing is restored, and nothing is removed either.
    expect(await run("b13445-new", "m2", ["c1", "c2"])).toEqual(["save c1.bin"]);
    expect(await run("props-fail", "m2", ["c1"])).toEqual([]);
    expect(readdirSync(slotsDir)).toEqual(["c1.bin"]);
    expect(await run("b13445-new", "m2", ["c1"])).toEqual(["restore c1.bin"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
