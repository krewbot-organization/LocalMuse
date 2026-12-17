// Run on this Mac's Recommended mode (settings.json model.model empty): choosing it is consent to download and delete
// the models it picks; only a freshly verified list with a higher serial changes its pick; a newer pick downloads in
// the background (never the chat's card), is switched to after 10 quiet minutes at most once a day, and the pick before
// it is deleted a week after the new one served a call; never a file chosen by hand. Advanced (a model named) keeps
// today's rules. Macs from before the modes are sorted into one.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  KEEP_PREVIOUS_MS,
  LocalModel,
  QUIET_MS,
  SWITCH_EVERY_MS,
  UPGRADE_FAILED,
  UPGRADE_NO_ROOM,
} from "../../src/runtime/local/local-model.ts";
import { RETRY_MS } from "../../src/runtime/local/manifest.ts";
import { gpuLimit, type LocalModelSpec } from "../../src/runtime/local/models.ts";
import { LIST } from "../support/local-models.ts";

const GB = 2 ** 30;
const MIN = 60_000;
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64");

// Each file's content is its name, so an entry's SHA-256 is the hash of its file name.
const model = (id: string, more: Partial<LocalModelSpec> = {}) => ({
  id,
  name: id.toUpperCase(),
  file: `${id}.gguf`,
  sha256: createHash("sha256").update(`${id}.gguf`).digest("hex"),
  sizeBytes: `${id}.gguf`.length,
  minMemoryGB: 32,
  slots: 1,
  minApp: "1.0.0",
  ...more,
});
const list = (pick: string, models: ReturnType<typeof model>[], context = 65_536, more: object = {}) => ({
  schema: 1,
  models,
  tiers: [{ minMemoryGB: 32, model: models[0]!.id }],
  recommended: [{ minMemoryGB: 32, model: pick, context }],
  ...more,
});

let served = { text: "", sig: "" };
let serial = 1;
const downloads: string[] = [];
/** Files whose download waits until released (hold, then release); files served damaged. */
const held = new Map<string, { promise: Promise<void>; release(): void }>();
const hold = (file: string) => {
  let release = () => {};
  const promise = new Promise<void>((go) => (release = go));
  held.set(file, { promise, release });
};
const release = (file: string) => held.get(file)!.release();
const damaged = new Set<string>();
const files = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith(".gguf")) {
      const name = path.split("/").pop()!;
      downloads.push(name);
      await held.get(name)?.promise;
      return new Response(damaged.has(name) ? name.replace(/./, "x") : name);
    }
    if (!served.text) return new Response("no", { status: 404 });
    return new Response(path.endsWith(".sig") ? served.sig : served.text);
  },
});
const publish = (m: object) => {
  const text = JSON.stringify({ ...m, channel: "dev", serial: ++serial });
  served = { text, sig: sign(null, Buffer.from(text), privateKey).toString("base64") };
};

beforeEach(() => {
  served = { text: "", sig: "" };
  downloads.length = 0;
  held.clear();
  damaged.clear();
  process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL = `http://127.0.0.1:${files.port}/models/llm/dev/manifest.json`;
  process.env.KREWBOT_LOCAL_MODEL_BASE_URL = `http://127.0.0.1:${files.port}/models/llm/`;
});
afterAll(() => {
  files.stop(true);
  delete process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL;
  delete process.env.KREWBOT_LOCAL_MODEL_BASE_URL;
});

interface Mac {
  stable?: boolean;
  keep?: boolean;
  power?: boolean;
  macOS?: string;
  model?: string;
  active?: boolean;
  context?: number;
  busy?: boolean;
  /** setContext calls, and whether they apply at once (else they wait, as summarizing does). */
  contexts: number[];
  deferred?: () => void;
  defer?: boolean;
}
let clock = Date.now();
function mac(dataDir: string, s: Mac, o: { memoryGB?: number; gpuLimitBytes?: number; channel?: string; noList?: boolean } = {}) {
  const memoryGB = o.memoryGB ?? 64;
  return new LocalModel({
    // noList: the app as shipped, with no list built in (one is read from the channel's manifest).
    builtIn: o.noList ? { models: [], tiers: [] } : LIST,
    dataDir,
    runsOn: () => "mac",
    active: () => s.active ?? true,
    modelId: () => s.model,
    setModelId: (id) => void (s.model = id),
    setContext: (tokens, then) => {
      s.contexts.push(tokens);
      const apply = () => {
        s.context = tokens;
        then();
      };
      if (s.defer) s.deferred = apply;
      else apply();
    },
    busy: () => s.busy ?? false,
    keepLoaded: () => s.keep ?? true,
    mayWork: () => s.power ?? true,
    stableStart: () => s.stable ?? false,
    context: () => s.context ?? 65_536,
    changed() {},
    binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
    hardware: { appleSilicon: true, macOS: s.macOS, memoryGB, gpuLimitBytes: o.gpuLimitBytes ?? gpuLimit(memoryGB * GB) },
    first: () => true,
    activity() {},
    now: () => clock,
    manifestKey: PUBLIC,
    appVersion: "1.2.0",
    channel: o.channel ?? "dev",
  });
}
const tick = (lm: LocalModel) => (lm as unknown as { tick(): void }).tick();
const saved = (dataDir: string) => JSON.parse(readFileSync(join(dataDir, "models", "catalog.json"), "utf8"));
const here = (dataDir: string, file: string) => existsSync(join(dataDir, "models", file));
async function until(what: () => boolean, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(20)) if (what()) return;
  throw new Error("timed out");
}
/** A model call through the gate, as OpenCode's: loads the model if needed. */
async function call(lm: LocalModel) {
  const res = await lm.gate.handle(
    new Request("http://x/v1/chat/completions", {
      method: "POST",
      body: JSON.stringify({ model: "recommended", stream: true, messages: [{ role: "user", content: "hi" }] }),
    }),
    "/v1/chat/completions",
  );
  return res.text();
}
/** Choosing Recommended in Settings → Model, as settings.setModel does. */
function chooseRecommended(lm: LocalModel, s: Mac) {
  s.active = true;
  s.model = lm.choose(undefined);
  lm.choosing();
  lm.prepare();
}

describe("Recommended", () => {
  test("24 GB Ora preloads an installed shared start on restart only at 64K with power and Keep Loaded", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lm-ora-"));
    const id = "qwen4-35b-a3b-ora-2.6";
    const s: Mac = { active: false, contexts: [], stable: true };
    const hw = { memoryGB: 24, noList: true };
    publish(
      list(id, [model(id, { minMemoryGB: 24 })], 65536, {
        tiers: [{ minMemoryGB: 24, model: id }],
        recommended: [{ minMemoryGB: 24, model: id, context: 65536 }],
      }),
    );
    const first = mac(dir, s, hw);
    try {
      await first.refreshList();
      s.active = true;
      expect(first.stableByDefault()).toBe(true);
      expect(first.preload()).toBeUndefined();
      expect(downloads).toEqual([]);
      chooseRecommended(first, s);
      await call(first);
    } finally {
      first.stop();
    }
    const other = mac(dir, s, { ...hw, memoryGB: 32 });
    expect(other.stableByDefault()).toBe(false);
    other.stop();
    const next = mac(dir, s, hw);
    try {
      s.context = 32768;
      expect(next.stableByDefault()).toBe(false);
      expect(next.preload()).toBeUndefined();
      s.context = 65536;
      for (const key of ["stable", "power", "keep", "active"] as const) {
        s[key] = false;
        expect(next.preload()).toBeUndefined();
        s[key] = true;
      }
      expect(next.preload()).toBe(true);
      expect(next.preload()).toBeUndefined();
      await until(() => next.info().state === "ready");
      expect(downloads).toEqual([id + ".gguf"]);
    } finally {
      next.stop();
    }
  });
  test("an OS upgrade rechecks the cached signed recommendations without a new serial", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lm-os-"));
    const s: Mac = { active: false, contexts: [], macOS: "14.7.8" };
    publish(
      list("a", [model("a"), model("b")], 65536, {
        recommended: [
          { minMemoryGB: 32, model: "a", context: 65536 },
          { minMemoryGB: 32, model: "b", context: 65536, minMacOS: "15.9" },
        ],
      }),
    );
    const before = mac(dir, s);
    await before.refreshList();
    chooseRecommended(before, s);
    await call(before);
    expect(before.info().recommended).toBe("a");
    before.stop();
    s.macOS = "15.10";
    const after = mac(dir, s);
    try {
      after.start();
      expect(after.info().recommended).toBe("a");
      expect(after.info().upgrade?.modelId).toBe("b");
      await until(() => here(dir, "b.gguf"));
      clock += QUIET_MS + 1;
      tick(after);
      expect(after.info().recommended).toBe("b");
    } finally {
      after.stop();
    }
  });
  test("choosing it records the consent and follows the pick, which downloads; a first launch or a channel switch changes nothing", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-rec-"));
    const s: Mac = { active: false, contexts: [] };
    publish(list("a", [model("a"), model("b")]));
    const lm = mac(dataDir, s);
    await lm.refreshList();
    chooseRecommended(lm, s);
    expect(s.model).toBe("");
    const c = saved(dataDir);
    expect([c.mode, typeof c.consentAt, c.following.id, c.origins[model("a").sha256], c.default]).toEqual([
      "recommended",
      "number",
      "a",
      "auto",
      "a",
    ]);
    expect(lm.info()).toMatchObject({ mode: "recommended", recommended: "a" });
    expect(await call(lm)).toContain("Hello from the Mac.");
    expect(downloads).toEqual(["a.gguf"]);
    lm.stop();

    // The next launch, on another channel (the built-in list until its own comes): still a, nothing downloads.
    const beta = mac(dataDir, s, { channel: "beta" });
    expect([beta.current()?.id, beta.info().upgrade]).toEqual(["a", undefined]);
    tick(beta);
    beta.stop();
    // Back on dev with the same list (not a newer serial): nothing.
    const again = mac(dataDir, s);
    await again.refreshList();
    expect([again.current()?.id, again.info().upgrade, downloads]).toEqual(["a", undefined, ["a.gguf"]]);
    again.stop();
  });

  test("chosen before any list was read (a fresh install): the first list's pick is followed at once, with its context", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-rec-first-"));
    // settings.json says Run on this Mac, Recommended; no list yet: consent recorded, nothing to follow.
    const s: Mac = { model: "", contexts: [] };
    const lm = mac(dataDir, s, { noList: true });
    expect([saved(dataDir).mode, saved(dataDir).following]).toEqual(["recommended", undefined]);
    publish(list("a", [model("a"), model("b")], 131_072));
    await lm.refreshList();
    // Followed, not a background "next" pick waiting for 10 quiet minutes; its context set first.
    expect([lm.current()?.id, saved(dataDir).following?.id, lm.info().upgrade, s.contexts, s.context]).toEqual([
      "a",
      "a",
      undefined,
      [131_072],
      131_072,
    ]);
    expect(await call(lm)).toContain("Hello from the Mac.");
    expect(downloads).toEqual(["a.gguf"]);
    lm.stop();
  });

  test("catalog.json unreadable: a pick already on this Mac is kept, not the list's", () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-rec-lost-"));
    mkdirSync(join(dataDir, "models"), { recursive: true });
    writeFileSync(join(dataDir, "models", "catalog.json"), "{broken");
    // The built-in list's 18 GB pick is here; this 64 GB Mac's pick (gpt-oss 20B, no chip known) isn't.
    writeFileSync(join(dataDir, "models", "Qwen3.5-9B-Q4_K_M.gguf"), "w");
    const s: Mac = { model: "", contexts: [] };
    const lm = mac(dataDir, s, { channel: "none" });
    expect([lm.current()?.id, saved(dataDir).mode]).toEqual(["qwen3.5-9b", "recommended"]);
    lm.stop();
  });

  test("a newer pick downloads in the background, is switched to after 10 quiet minutes, at most once a day; the pick before goes a week after the new one served a call", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-rec-up-"));
    const s: Mac = { active: false, contexts: [] };
    publish(list("a", [model("a")]));
    const lm = mac(dataDir, s);
    await lm.refreshList();
    chooseRecommended(lm, s);
    await call(lm);
    const start = clock;

    // A fresher list picks b: downloaded quietly, never the chat's card (state, download).
    hold("b.gguf");
    publish(list("b", [model("a"), model("b")]));
    await lm.refreshList();
    await until(() => !!lm.info().upgrade?.downloading);
    expect(lm.info()).toMatchObject({
      state: "ready",
      upgrade: { modelId: "b", received: 0, total: model("b").sizeBytes, downloading: true },
    });
    expect(lm.info().download).toBeUndefined();
    release("b.gguf");
    await until(() => here(dataDir, "b.gguf") && !lm.info().upgrade?.downloading);
    expect(lm.info().upgrade).toEqual({ modelId: "b", received: model("b").sizeBytes, total: model("b").sizeBytes });

    // Not before 10 minutes without a model call, nor while a turn runs.
    clock = start + 5 * MIN;
    tick(lm);
    expect(lm.current()?.id).toBe("a");
    clock = start + QUIET_MS + MIN;
    s.busy = true;
    tick(lm);
    expect(lm.current()?.id).toBe("a");
    s.busy = false;
    tick(lm);
    expect([lm.current()?.id, lm.info().upgrade, lm.info().recommended, s.model]).toEqual(["b", undefined, "b", ""]);
    // a stays until b served a call, then a week.
    expect(await call(lm)).toContain("Hello from the Mac.");
    expect([here(dataDir, "a.gguf"), saved(dataDir).retired]).toEqual([
      true,
      [{ file: "a.gguf", sha256: model("a").sha256, until: clock + KEEP_PREVIOUS_MS }],
    ]);

    // Another pick, c, the same day: downloaded, switched to only a day after the last switch.
    publish(list("c", [model("a"), model("b"), model("c")]));
    await lm.refreshList();
    await until(() => here(dataDir, "c.gguf"));
    clock += QUIET_MS + MIN;
    tick(lm);
    expect(lm.current()?.id).toBe("b");
    clock = start + QUIET_MS + MIN + SWITCH_EVERY_MS;
    tick(lm);
    expect(lm.current()?.id).toBe("c");
    await call(lm);
    // c served: b kept a week, a (the one before) deleted.
    expect([here(dataDir, "a.gguf"), here(dataDir, "b.gguf")]).toEqual([false, true]);

    // The list flips back to b within the week: no download, switched to the next quiet day.
    const got = downloads.length;
    publish(list("b", [model("b"), model("c")]));
    await lm.refreshList();
    expect(lm.info().upgrade).toMatchObject({ modelId: "b", received: model("b").sizeBytes });
    clock += SWITCH_EVERY_MS;
    tick(lm);
    expect([lm.current()?.id, downloads.length]).toEqual(["b", got]);
    await call(lm);
    // A week after b served a call, c (retired then) goes.
    clock += KEEP_PREVIOUS_MS + MIN;
    tick(lm);
    expect([here(dataDir, "b.gguf"), here(dataDir, "c.gguf")]).toEqual([true, false]);
    lm.stop();
  }, 30_000);

  test("a pick with a shorter context switches only once the long chats are summarized, through setContext", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-rec-ctx-"));
    const s: Mac = { active: false, context: 131_072, contexts: [] };
    publish(list("a", [model("a")], 131_072));
    const lm = mac(dataDir, s);
    await lm.refreshList();
    chooseRecommended(lm, s);
    await call(lm);
    expect([lm.current()?.id, s.context]).toEqual(["a", 131_072]);
    publish(list("b", [model("a"), model("b")], 65_536));
    await lm.refreshList();
    await until(() => here(dataDir, "b.gguf") && lm.info().state === "ready");
    s.defer = true;
    clock += SWITCH_EVERY_MS;
    tick(lm);
    // Summarizing: still a at 128K.
    expect([s.contexts, lm.current()?.id]).toEqual([[65_536], "a"]);
    s.deferred!();
    expect([lm.current()?.id, s.context]).toEqual(["b", 65_536]);
    lm.stop();
  });

  test("no disk room: skipped quietly with one status line; a damaged download is tried 3 times, then waits for a newer list", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-rec-disk-"));
    const s: Mac = { active: false, contexts: [] };
    // A Mac whose GPU could hold an 8 TB model: no disk has room for it.
    const big = { memoryGB: 4096, gpuLimitBytes: 2 ** 45 };
    publish(list("a", [model("a")]));
    const lm = mac(dataDir, s, big);
    await lm.refreshList();
    chooseRecommended(lm, s);
    await until(() => lm.info().state === "ready");
    publish(list("huge", [model("a"), model("huge", { sizeBytes: 2 ** 43 })]));
    await lm.refreshList();
    await until(() => !!lm.info().upgrade?.problem);
    expect(lm.info()).toMatchObject({ upgrade: { modelId: "huge", problem: UPGRADE_NO_ROOM } });
    // Only the status line: the model in use carries on, no error.
    expect([lm.info().state, lm.info().error, downloads]).toEqual(["ready", undefined, ["a.gguf"]]);

    damaged.add("b.gguf");
    publish(list("b", [model("a"), model("b")]));
    await lm.refreshList();
    for (let i = 1; i <= 3; i++) {
      await until(() => downloads.length === i + 1 && !lm.info().upgrade?.downloading);
      clock += RETRY_MS;
      tick(lm);
    }
    await until(() => lm.info().upgrade?.problem === UPGRADE_FAILED);
    clock += RETRY_MS;
    tick(lm);
    expect([downloads.length, here(dataDir, "b.gguf"), lm.info().error]).toEqual([4, false, undefined]);
    lm.stop();
  });

  test("a revoked pick stops at once; the new pick downloads in the foreground, with the chat's card", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-rec-rev-"));
    const s: Mac = { active: false, contexts: [] };
    publish(list("a", [model("a")]));
    const lm = mac(dataDir, s);
    await lm.refreshList();
    chooseRecommended(lm, s);
    await call(lm);
    hold("b.gguf");
    publish(list("b", [model("b")], 65_536, { revoked: [model("a").sha256] }));
    await lm.refreshList();
    await until(() => lm.info().state === "downloading");
    expect(lm.info()).toMatchObject({ download: { modelId: "b" } });
    expect(lm.info().upgrade).toBeUndefined();
    release("b.gguf");
    await until(() => lm.info().state === "ready");
    // The revoked file goes.
    tick(lm);
    expect([lm.current()?.id, here(dataDir, "a.gguf")]).toEqual(["b", false]);
    lm.stop();
  });

  test("a model named by hand is Advanced: the background download stops, its part file goes, and a file chosen by hand is never deleted", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-rec-adv-"));
    const s: Mac = { active: false, contexts: [] };
    publish(list("a", [model("a"), model("b")]));
    const lm = mac(dataDir, s);
    await lm.refreshList();
    chooseRecommended(lm, s);
    await call(lm);
    // Advanced with a by hand, then back to Recommended.
    s.model = "a";
    lm.prepare();
    expect([lm.info().mode, saved(dataDir).origins[model("a").sha256], saved(dataDir).consentAt]).toEqual([
      "advanced",
      "chosen",
      undefined,
    ]);
    chooseRecommended(lm, s);
    hold("c.gguf");
    publish(list("c", [model("a"), model("c")]));
    await lm.refreshList();
    await until(() => !!lm.info().upgrade?.downloading && downloads.includes("c.gguf"));
    // settings.json edited to name a model: Advanced, the download stopped and its part file deleted.
    s.model = "a";
    lm.prepare();
    expect([lm.info().mode, lm.info().upgrade, here(dataDir, "c.gguf.part"), saved(dataDir).next]).toEqual([
      "advanced",
      undefined,
      false,
      undefined,
    ]);
    tick(lm);
    expect(downloads).toEqual(["a.gguf", "c.gguf"]);
    // Back in Recommended, c is switched to; a, chosen by hand once, stays, even after the week.
    chooseRecommended(lm, s);
    release("c.gguf");
    await until(() => lm.info().state !== "downloading" && here(dataDir, "c.gguf"));
    await call(lm);
    clock += KEEP_PREVIOUS_MS + MIN;
    tick(lm);
    expect([lm.current()?.id, here(dataDir, "a.gguf")]).toEqual(["c", true]);
    lm.stop();
  });

  test("downloads only while Run on this Mac is in use, on the smallest tier's Mac (18 GB) too", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-rec-off-"));
    const s: Mac = { active: false, contexts: [] };
    const small = (pick: string, models: ReturnType<typeof model>[]) => ({
      ...list(pick, models),
      tiers: [{ minMemoryGB: 18, model: models[0]!.id }],
      recommended: [{ minMemoryGB: 18, model: pick, context: 65_536 }],
    });
    publish(small("a", [model("a")]));
    const lm = mac(dataDir, s, { memoryGB: 18 });
    await lm.refreshList();
    chooseRecommended(lm, s);
    await until(() => lm.info().state === "ready");
    hold("b.gguf");
    publish(small("b", [model("a"), model("b")]));
    await lm.refreshList();
    await until(() => !!lm.info().upgrade?.downloading && downloads.includes("b.gguf"));
    // Another provider: the download stops, and nothing more downloads.
    s.active = false;
    lm.leave();
    await Bun.sleep(50);
    expect(lm.info().upgrade).toBeUndefined();
    tick(lm);
    expect(downloads).toEqual(["a.gguf", "b.gguf"]);
    lm.stop();
  });

  test("a Mac from before the modes: on its pick it's Recommended (a waiting newer pick downloads quietly); picked by hand, Advanced", async () => {
    // The list it read last already picks b; it runs a, its earlier pick (offered b with Switch before).
    publish(list("b", [model("a"), model("b")]));
    const before = async (catalog: object, settings: Partial<Mac>) => {
      const dir = mkdtempSync(join(tmpdir(), "lm-rec-old-"));
      const reader = mac(dir, { active: false, contexts: [] });
      await reader.refreshList();
      reader.stop();
      writeFileSync(join(dir, "models", "a.gguf"), "a.gguf");
      writeFileSync(join(dir, "models", "catalog.json"), JSON.stringify({ ...saved(dir), ...catalog }));
      const s: Mac = { ...settings, contexts: [] };
      return { dir, s, lm: mac(dir, s) };
    };
    const old = await before({ default: "a", approved: [model("a").sha256, model("x").sha256], settings: "a" }, { model: "a" });
    expect([old.s.model, old.lm.info().mode, old.lm.current()?.id]).toEqual(["", "recommended", "a"]);
    const c = saved(old.dir);
    expect([c.following.id, c.origins[model("a").sha256], c.origins[model("x").sha256]]).toEqual(["a", "auto", "chosen"]);
    tick(old.lm);
    await until(() => here(old.dir, "b.gguf"));
    expect(old.lm.info().upgrade).toMatchObject({ modelId: "b" });
    old.lm.stop();

    // Picked by hand, or a context changed by hand: Advanced, its values kept, nothing downloads.
    for (const [catalog, settings] of [
      [{ approved: [model("a").sha256], settings: "a" }, { model: "a" }],
      [
        { default: "a", approved: [model("a").sha256], settings: "a" },
        { model: "a", context: 131_072 },
      ],
    ] as const) {
      const { dir, s, lm } = await before(catalog, settings);
      tick(lm);
      expect([s.model, s.context, lm.info().mode, saved(dir).origins[model("a").sha256], lm.info().upgrade]).toEqual([
        "a",
        (settings as Partial<Mac>).context,
        "advanced",
        "chosen",
        undefined,
      ]);
      lm.stop();
    }
    expect(downloads).toEqual(["b.gguf"]);
  });
});

describe("an 8 GB Mac", () => {
  test("keeps reading the list after one that needs 16 GB: a newer list's 8 GB tier is offered (review #179)", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-8gb-list-"));
    const s: Mac = { active: false, contexts: [] };
    const small = (more: object = {}) => model("small", { minMemoryGB: 8, ...more });
    // The list as it is now: 16 GB at least.
    publish({ ...list("a", [model("a", { minMemoryGB: 16 })]), tiers: [{ minMemoryGB: 16, model: "a" }], recommended: [] });
    const lm = mac(dataDir, s, { memoryGB: 8, noList: true });
    await lm.refreshList();
    expect(lm.unavailable()).toContain("at least 16 GB");
    lm.stop();
    // The 16 GB list stays cached across the restart: nothing is deleted by hand.
    const cached = readFileSync(join(dataDir, "models", "catalog.json"), "utf8");
    expect(JSON.parse(cached).manifest).toContain('"minMemoryGB":16');
    // The next launches, with that list cached: the list is still read, and once it has an 8 GB tier it's offered.
    const fetched = () => downloads.length;
    publish({
      ...list("small", [small()], 32_768),
      tiers: [{ minMemoryGB: 8, model: "small" }],
      recommended: [{ minMemoryGB: 8, model: "small", context: 32_768 }],
    });
    const again = mac(dataDir, s, { memoryGB: 8, noList: true });
    // Restarted on that cache (it's read first: still 16 GB until the newer list arrives).
    expect(readFileSync(join(dataDir, "models", "catalog.json"), "utf8")).toBe(cached);
    expect(again.unavailable()).toContain("at least 16 GB");
    await again.refreshList();
    expect(again.unavailable()).toBeUndefined();
    expect(again.info().recommended).toBe("small");
    expect(fetched()).toBe(0); // nothing downloaded until it's chosen
    again.stop();
  });

  test("an Intel Mac or one under 8 GB never reads the list", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-4gb-list-"));
    const s: Mac = { active: false, contexts: [] };
    publish({ ...list("a", [model("a", { minMemoryGB: 8 })]), tiers: [{ minMemoryGB: 8, model: "a" }], recommended: [] });
    const lm = mac(dataDir, s, { memoryGB: 4, noList: true });
    await lm.refreshList();
    expect(lm.info().models).toEqual([]);
    lm.stop();
  });
});
