import { expect, test } from "bun:test";
import { renameSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DISK_HEADROOM, LowDiskError } from "../../src/runtime/local/download.ts";
import { omlxFolder, treeDigest } from "../../src/runtime/local/lamq.ts";
import { type LocalModelSpec } from "../../src/runtime/local/models.ts";
import { installOmlx, peakInstallBytes, stagedBytes, CACHE_RESERVE } from "../../src/runtime/local/omlx-install.ts";

const sha = (data: Buffer) => new Bun.CryptoHasher("sha256").update(data).digest("hex");

async function fixture(link = false) {
  const dir = mkdtempSync(join(tmpdir(), "staged-omlx-"));
  const source = join(dir, "source");
  mkdirSync(source);
  const archive = (name: string, size: number) => {
    const file = name + ".tar";
    if (link && name === "config.json") symlinkSync("a.safetensors", join(source, name));
    else writeFileSync(join(source, name), Buffer.alloc(size, 7));
    const path = join(source, file);
    expect(Bun.spawnSync(["tar", "-cf", path, "-C", source, name]).exitCode).toBe(0);
    const bytes = readFileSync(path);
    rmSync(path);
    return { spec: { file, sizeBytes: bytes.length, sha256: sha(bytes) }, bytes };
  };
  const [config, small, large] = [archive("config.json", 7), archive("a.safetensors", 25000), archive("b.safetensors", 60000)] as const;
  const model: LocalModelSpec = {
    id: "trial",
    name: "Trial",
    engine: "omlx",
    minMemoryGB: 16,
    slots: 1,
    minApp: "1.0.0",
    ...config.spec,
    parts: [small.spec, large.spec],
    treeSha256: link ? "0".repeat(64) : await treeDigest(source),
  };
  const entries = [large, small, config];
  const requests: string[] = [];
  const overlaps: string[] = [];
  const runtime = { file: "runtime.tar.gz", sizeBytes: 4, sha256: sha(Buffer.from("test")) };
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const file = new URL(req.url).pathname.slice(1);
      const range = req.headers.get("range");
      requests.push(file + (range ?? ""));
      for (const e of entries) if (existsSync(join(dir, e.spec.file))) overlaps.push(e.spec.file);
      if (file === runtime.file) return new Response("test");
      const e = entries.find((x) => x.spec.file === file);
      if (!e) return new Response("", { status: 404 });
      if (range) return new Response(e.bytes.subarray(Number(range.slice(6, -1))), { status: 206 });
      return new Response(e.bytes);
    },
  });
  const opts = {
    signal: new AbortController().signal,
    url: (file: string) => server.url + file,
    free: () => 20 * 2 ** 30,
    onProgress: () => {},
  };
  return {
    dir,
    model,
    opts,
    requests,
    overlaps,
    entries,
    runtime,
    dest: omlxFolder(dir, model),
    large,
    small,
    config,
    stop() {
      server.stop(true);
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

test("largest first, one verified archive at a time, runtime retained and offline restart", async () => {
  const f = await fixture();
  try {
    const { dir, model, opts, requests, entries, dest, runtime } = f;
    const order = entries.map((e) => e.spec.file);
    expect(await installOmlx(dir, model, { ...opts, runtime })).toBe(dest);
    expect(requests).toEqual([...order, runtime.file]);
    expect(f.overlaps).toEqual([]);
    expect(order.some((file) => existsSync(join(dir, file)))).toBe(false);
    expect(await treeDigest(dest)).toBe(model.treeSha256!);
    expect(readFileSync(join(dir, runtime.file), "utf8")).toBe("test");
    expect(await installOmlx(dir, model, { ...opts, runtime, free: () => 0 })).toBe(dest);
    expect(requests).toHaveLength(4);
  } finally {
    f.stop();
  }
});

test("cancel after a checkpoint, then resume a partial second archive with Range", async () => {
  const f = await fixture();
  try {
    const { dir, model, opts, large, small, dest } = f;
    const abort = new AbortController();
    await expect(
      installOmlx(dir, model, {
        ...opts,
        signal: abort.signal,
        onProgress() {
          if (stagedBytes(dir, model)) abort.abort();
        },
      }),
    ).rejects.toThrow();
    expect(stagedBytes(dir, model)).toBe(large.spec.sizeBytes);
    expect(existsSync(dest)).toBe(false);
    expect(existsSync(join(dir, large.spec.file))).toBe(false);
    writeFileSync(join(dir, small.spec.file + ".part"), small.bytes.subarray(0, 512));
    await installOmlx(dir, model, opts);
    expect(f.requests).toEqual([large.spec.file, small.spec.file + "bytes=512-", f.config.spec.file]);
    expect(await treeDigest(dest)).toBe(model.treeSha256!);
  } finally {
    f.stop();
  }
});

test("reject a corrupt download and a mismatched signed tree before publication", async () => {
  const f = await fixture();
  try {
    const { dir, model, opts, large, dest } = f;
    large.bytes[0] = 0;
    await expect(installOmlx(dir, model, opts)).rejects.toThrow("checksum");
    expect(existsSync(dest)).toBe(false);
    await expect(installOmlx(dir, { ...model, parts: [f.small.spec], treeSha256: "f".repeat(64) }, opts)).rejects.toThrow("verification");
    expect(existsSync(dest)).toBe(false);
    expect(stagedBytes(dir, model)).toBe(0);
  } finally {
    f.stop();
  }
});

test("reject links before merging another archive", async () => {
  const f = await fixture(true);
  try {
    await expect(installOmlx(f.dir, f.model, f.opts)).rejects.toThrow("plain file");
    expect(existsSync(f.dest)).toBe(false);
  } finally {
    f.stop();
  }
});

test("preflight uses peak live bytes and rejects a one-byte shortfall before fetching", async () => {
  const f = await fixture();
  try {
    const [a, b, c] = f.entries.map((e) => e.spec.sizeBytes) as [number, number, number];
    const peak = Math.max(2 * a, a + 2 * b, a + b + 2 * c);
    expect(peakInstallBytes(f.entries.map((e) => ({ ...e.spec, here: 0 })))).toBe(peak);
    expect(peak).toBeLessThan(2 * (a + b + c));
    const budget = peak + DISK_HEADROOM + CACHE_RESERVE;
    await expect(installOmlx(f.dir, f.model, { ...f.opts, free: () => budget - 1 })).rejects.toThrow(LowDiskError);
    expect(f.requests).toEqual([]);
    await installOmlx(f.dir, f.model, { ...f.opts, free: () => budget });
  } finally {
    f.stop();
  }
});

test("restart at the original peak after checkpoint rename or interrupted final assembly", async () => {
  const f = await fixture();
  try {
    const { dir, opts, model, large, small, config, dest } = f;
    const abort = new AbortController();
    await expect(
      installOmlx(dir, model, {
        ...opts,
        signal: abort.signal,
        onProgress() {
          if (stagedBytes(dir, model) === large.spec.sizeBytes + small.spec.sizeBytes) abort.abort();
        },
      }),
    ).rejects.toThrow();
    // Crash after the second directory rename, before unlinking the tar.
    const path = join(dir, small.spec.file);
    writeFileSync(path, small.bytes);
    const work = join(dest, "../install");
    const abort2 = new AbortController();
    const free = () => {
      const occupied =
        60000 +
        25000 +
        (existsSync(path) ? small.spec.sizeBytes : 0) +
        (existsSync(join(dir, config.spec.file)) ? config.spec.sizeBytes : 0);
      return 2 * large.spec.sizeBytes + DISK_HEADROOM + CACHE_RESERVE - occupied;
    };
    await expect(
      installOmlx(dir, model, {
        ...opts,
        free,
        signal: abort2.signal,
        onProgress() {
          if (stagedBytes(dir, model) === large.spec.sizeBytes + small.spec.sizeBytes + config.spec.sizeBytes) abort2.abort();
        },
      }),
    ).rejects.toThrow();
    expect(existsSync(path)).toBe(false);
    expect(f.requests).toHaveLength(3);
    // One shard moved when the app stopped. Its empty directory still counts.
    renameSync(join(work, "0", "b.safetensors"), join(work, "weights", "b.safetensors"));
    await installOmlx(dir, model, { ...opts, free });
    expect(await treeDigest(dest)).toBe(model.treeSha256!);
    expect(f.requests).toHaveLength(3);
  } finally {
    f.stop();
  }
});
