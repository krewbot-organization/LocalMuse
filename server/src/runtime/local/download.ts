// A model's download: resumed where it stopped (a quit, a sleep, a dropped network) with an HTTP range, checked
// against its pinned SHA-256 at the end, and only started with room on the disk for it and 2 GB more.
import { createReadStream, existsSync, lstatSync, renameSync, rmSync, statfsSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";

/** Free space kept on top of the model. */
export const DISK_HEADROOM = 2 * 2 ** 30;

/** An error whose message is written for the person (others are only logged). */
export class WordsError extends Error {}

export class LowDiskError extends Error {
  constructor(readonly needed: number) {
    super("Not enough free disk space for the model");
  }
}

/** Cheap change detection for files whose contents have already been checked. */
export function fileIdentity(path: string) {
  const s = lstatSync(path, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n) throw new Error("Expected a regular file with one link");
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}

export async function sha256File(path: string, signal?: AbortSignal): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { highWaterMark: 1024 * 1024 })) {
    signal?.throwIfAborted();
    hash.update(chunk as Buffer);
  }
  return hash.digest("hex");
}

/** Bytes free on the disk holding `dir`. */
export function freeBytes(dir: string): number {
  const s = statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
}

/**
 * Downloads `url` to `dest` (through `dest.part`, kept between attempts). `size` is the expected size (0: unknown
 * until the server says). Resolves once `dest` is complete and matches `sha256`; a file that doesn't match, or a
 * download that goes past `size`, is deleted and the download fails.
 */
export async function download(
  url: string,
  dest: string,
  o: {
    sha256: string;
    size: number;
    signal: AbortSignal;
    onProgress(received: number, total: number): void;
    free?: (dir: string) => number;
  },
): Promise<void> {
  const part = `${dest}.part`;
  let have = existsSync(part) ? statSync(part).size : 0;
  // A part already the whole size (the last run stopped before checking it): checked here, never asked for again (a
  // range past the end isn't answered the same by every server). One that doesn't match, or is longer, starts over.
  if (o.size && have >= o.size) {
    if (have === o.size && (await sha256File(part, o.signal)) === o.sha256.toLowerCase()) {
      o.onProgress(have, have);
      renameSync(part, dest);
      return;
    }
    rmSync(part, { force: true });
    have = 0;
  }
  if (o.size && (o.free ?? freeBytes)(dirname(dest)) < o.size - have + DISK_HEADROOM) throw new LowDiskError(o.size - have + DISK_HEADROOM);
  const res = await fetch(url, { headers: have ? { range: `bytes=${have}-` } : {}, signal: o.signal });
  if (res.status === 416 && have) {
    // The part is already whole (the last run stopped before checking it).
  } else if (!res.ok || !res.body) {
    throw new WordsError(`The model's download failed (HTTP ${res.status})`);
  } else {
    // A server that ignores the range sends it all again: start over.
    if (res.status !== 206) have = 0;
    const length = Number(res.headers.get("content-length") ?? 0);
    const total = length ? have + length : o.size;
    const file = await open(part, have ? "a" : "w");
    let tooBig = false;
    try {
      let received = have;
      let told = 0;
      for await (const chunk of res.body as unknown as AsyncIterable<Uint8Array>) {
        // More than the model's size: never the pinned file, and it could fill the disk.
        if (o.size && received + chunk.length > o.size) {
          tooBig = true;
          break;
        }
        await file.write(chunk);
        received += chunk.length;
        // About once a second, for ServerInfo.
        if (Date.now() - told >= 1000) {
          told = Date.now();
          o.onProgress(received, total);
        }
      }
      o.onProgress(received, total);
    } finally {
      await file.close();
    }
    if (tooBig) {
      rmSync(part, { force: true });
      throw new WordsError("The model's download was bigger than expected, so it was stopped and deleted. Try again.");
    }
  }
  const sum = await sha256File(part, o.signal);
  if (sum !== o.sha256.toLowerCase()) {
    rmSync(part, { force: true });
    throw new WordsError("The downloaded model didn't match its checksum; it was deleted. Try again.");
  }
  renameSync(part, dest);
}

/** A model's file, or one part of a split model. */
export interface ModelFile {
  file: string;
  sha256: string;
  sizeBytes: number;
}

/**
 * Every file of a model into `dir`, each resumed and checked as download() does, with progress over all of them. The
 * parts after the first come first and the first file last, so once it's there the whole model is; a file already
 * here is skipped (one the list added to a model already downloaded). Room on the disk is checked for all that's left
 * before anything starts.
 */
export async function downloadModel(
  files: ModelFile[],
  dir: string,
  o: {
    url(file: string): string;
    verified?(file: ModelFile): void;
    signal: AbortSignal;
    onProgress(received: number, total: number): void;
    free?: (dir: string) => number;
    /** Room needed on top of the files (a lamq model's folder, unpacked from them). */
    reserve?: number;
  },
): Promise<void> {
  const [first, ...rest] = files;
  if (!first) return;
  const here = (f: ModelFile) => existsSync(join(dir, f.file));
  const partial = (f: ModelFile) => (existsSync(join(dir, `${f.file}.part`)) ? statSync(join(dir, `${f.file}.part`)).size : 0);
  const left = files.reduce((n, f) => n + (here(f) ? 0 : f.sizeBytes - partial(f)), 0) + (o.reserve ?? 0);
  if ((o.free ?? freeBytes)(dir) < left + DISK_HEADROOM) throw new LowDiskError(left + DISK_HEADROOM);
  const opts = (f: ModelFile) => ({ sha256: f.sha256, size: f.sizeBytes, signal: o.signal, ...(o.free ? { free: o.free } : {}) });
  if (!rest.length) {
    await download(o.url(first.file), join(dir, first.file), { ...opts(first), onProgress: o.onProgress });
    o.verified?.(first);
    return;
  }
  const total = files.reduce((n, f) => n + f.sizeBytes, 0);
  let done = 0;
  for (const f of [...rest, first]) {
    if (here(f)) {
      done += f.sizeBytes;
      continue;
    }
    await download(o.url(f.file), join(dir, f.file), { ...opts(f), onProgress: (received) => o.onProgress(done + received, total) });
    o.verified?.(f);
    done += f.sizeBytes;
  }
}
