import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { DISK_HEADROOM, download, freeBytes, LowDiskError, sha256File, WordsError, type ModelFile } from "./download.ts";
import { assembleShards, extractShard, MARK, omlxFolder, verifiedOmlxFolder, verifyInstallation } from "./lamq.ts";
import { modelFiles, totalBytes, type LocalModelSpec } from "./models.ts";

export function staged(m: LocalModelSpec) {
  return m.engine === "omlx" && !!m.treeSha256;
}

function plan(dir: string, m: LocalModelSpec) {
  const dest = omlxFolder(dir, m);
  const work = join(dirname(dest), "install");
  const part = join(work, "weights");
  const checkpoint = join(work, "progress");
  const files = modelFiles(m).sort((a, b) => b.sizeBytes - a.sizeBytes);
  const key = [m.treeSha256, ...files.map((f) => f.sha256)].join(":");
  const shards = files.map((_, i) => join(work, String(i)));
  let done = 0;
  if (existsSync(checkpoint) && readFileSync(checkpoint, "utf8") === key) {
    for (const shard of shards) {
      if (!existsSync(shard)) break;
      done++;
    }
  }
  return { dest, work, part, checkpoint, files, key, shards, done };
}

export function stagedBytes(dir: string, m: LocalModelSpec) {
  const { files, done } = plan(dir, m);
  return files.slice(0, done).reduce((sum, f) => sum + f.sizeBytes, 0);
}

// A completed archive leaves the disk after extraction. A partial archive
// already occupies space, so count only its missing bytes until then.
export function peakInstallBytes(parts: { sizeBytes: number; here: number }[]) {
  let used = 0,
    peak = 0;
  for (const { sizeBytes, here } of parts) {
    used += sizeBytes - Math.min(here, sizeBytes);
    peak = Math.max(peak, used + sizeBytes);
  }
  return peak;
}

export const CACHE_RESERVE = 10 * 2 ** 30;
type Options = {
  url(file: string): string;
  signal: AbortSignal;
  onProgress(received: number, total: number): void;
  free?: (dir: string) => number;
  runtime?: ModelFile;
};

// A cancelled background upgrade can overlap a foreground selection. Let
// the previous writer finish even when its tar process is still exiting.
const writers = new Map<string, Promise<string>>();
export async function installOmlx(dir: string, m: LocalModelSpec, o: Options) {
  const dest = omlxFolder(dir, m);
  const previous = writers.get(dest);
  const next = (previous?.catch(() => {}) ?? Promise.resolve()).then(() => install(dir, m, o));
  writers.set(dest, next);
  try {
    return await next;
  } finally {
    if (writers.get(dest) === next) writers.delete(dest);
  }
}

async function install(dir: string, m: LocalModelSpec, o: Options) {
  if (!staged(m) || !m.treeSha256) throw new Error("Missing signed oMLX tree");
  const { signal, runtime } = o;
  signal.throwIfAborted();
  const { dest, work, part, checkpoint, files, key, shards, done } = plan(dir, m);
  const free = o.free ?? freeBytes;
  const total = totalBytes(m) + (runtime?.sizeBytes ?? 0);
  const present = (f: ModelFile) => existsSync(join(dir, f.file));
  const existing = await verifiedOmlxFolder(dir, m, signal);
  signal.throwIfAborted();
  if (existing) {
    rmSync(work, { recursive: true, force: true });
    for (const f of files) {
      rmSync(join(dir, f.file), { force: true });
      rmSync(join(dir, f.file + ".part"), { force: true });
    }
  } else {
    // Invalid trees cannot keep a second copy during repair. A failed
    // preload must never start a fresh model download in the background.
    if (existsSync(dest)) {
      rmSync(dest, { recursive: true, force: true });
      if (!files.every(present)) throw new WordsError("The installed model was damaged. Choose it again to download a verified copy.");
    }
    if (!done) rmSync(work, { recursive: true, force: true });
    else if (shards[done]) rmSync(shards[done] + ".part", { recursive: true, force: true });
    for (const f of files.slice(0, done)) rmSync(join(dir, f.file), { force: true });
    const left = files.slice(done);
    const sizes = left.map((f) => {
      const partial = join(dir, f.file + ".part");
      return { sizeBytes: f.sizeBytes, here: present(f) ? f.sizeBytes : existsSync(partial) ? statSync(partial).size : 0 };
    });
    const extra = runtime && !present(runtime) ? runtime.sizeBytes : 0;
    const reserve = DISK_HEADROOM + (extra || left.some((f) => !present(f)) ? CACHE_RESERVE : 0);
    const needed = peakInstallBytes(sizes) + extra + reserve;
    if (free(dir) < needed) throw new LowDiskError(needed);
    mkdirSync(part, { recursive: true, mode: 0o700 });
    if (!done) writeFileSync(checkpoint, key, { mode: 0o600 });
    let received = stagedBytes(dir, m);
    for (const [i, f] of left.entries()) {
      signal.throwIfAborted();
      const path = join(dir, f.file);
      if (present(f)) {
        if ((await sha256File(path, signal)) !== f.sha256) {
          rmSync(path, { force: true });
          throw new WordsError("The downloaded model archive was damaged. Try again.");
        }
      } else {
        await download(o.url(f.file), path, {
          sha256: f.sha256,
          size: f.sizeBytes,
          signal,
          free,
          onProgress: (n) => o.onProgress(received + n, total),
        });
      }
      signal.throwIfAborted();
      if (free(dir) < f.sizeBytes + reserve) throw new LowDiskError(f.sizeBytes + reserve);
      // A crash leaves either a disposable .part or a complete checkpoint.
      await extractShard(path, shards[done + i]!);
      rmSync(path);
      received += f.sizeBytes;
      o.onProgress(received, total);
    }
    signal.throwIfAborted();
    assembleShards(shards, part);
    // Never use an embedded receipt or a progress record as authentication.
    rmSync(join(part, MARK), { force: true });
    if (!(await verifyInstallation(part, m.treeSha256, signal))) {
      rmSync(work, { recursive: true, force: true });
      throw new WordsError("The unpacked model failed verification. Try downloading it again.");
    }
    signal.throwIfAborted();
    renameSync(part, dest);
    rmSync(work, { recursive: true, force: true });
  }
  signal.throwIfAborted();
  if (runtime && !present(runtime)) {
    await download(o.url(runtime.file), join(dir, runtime.file), {
      size: runtime.sizeBytes,
      sha256: runtime.sha256,
      signal,
      free,
      onProgress: (n) => o.onProgress(totalBytes(m) + n, total),
    });
  }
  return dest;
}
