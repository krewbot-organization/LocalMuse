// Files the server reads and writes in folders the agent can also write (memory, Spaces): a link the agent planted
// there, or a folder swapped for one, must never send the server's read or write somewhere else (security audit
// 2026-12-03, #5–#7). Anything that isn't a regular file reached without a link reads as missing, and is logged.
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeSync,
} from "node:fs";
import type { Stats } from "node:fs";
import { basename, dirname, isAbsolute, join, normalize, sep } from "node:path";
import { logger } from "./log.ts";

const log = logger("files");
/** macOS: open refuses a link anywhere in the path (O_NOFOLLOW_ANY). */
const NOFOLLOW_ANY = 0x20000000;

/**
 * Opens `rel` under `root` only when no part of the path below root's own folder is a link (root itself included):
 * O_NOFOLLOW_ANY on macOS; on Linux, the opened file's own path must be the one asked for. Never blocks on a FIFO.
 */
function openNoLinks(root: string, rel: string, flags: number, mode?: number): number {
  if (isAbsolute(rel) || normalize(rel).split(sep).includes(".."))
    throw Object.assign(new Error(`${rel} leaves ${root}`), { code: "ELOOP" });
  const path = join(realpathSync(dirname(root)), basename(root), rel);
  flags |= constants.O_NONBLOCK;
  if (process.platform === "darwin") return openSync(path, flags | NOFOLLOW_ANY, mode);
  const fd = openSync(path, flags | constants.O_NOFOLLOW, mode);
  if (process.platform === "linux" && readlinkSync(`/proc/self/fd/${fd}`) !== path) {
    closeSync(fd);
    throw Object.assign(new Error(`${path} is reached through a link`), { code: "ELOOP" });
  }
  return fd;
}

const missing = (err: unknown) => ["ENOENT", "ENOTDIR"].includes((err as NodeJS.ErrnoException).code ?? "");

/** The text of a regular file under `root`, or undefined when there's none or it's a link (logged). */
export function readInside(root: string, rel: string): string | undefined {
  return bytesInside(root, rel)?.toString("utf8");
}

export function bytesInside(root: string, rel: string): Buffer | undefined {
  let fd: number;
  try {
    fd = openNoLinks(root, rel, constants.O_RDONLY);
  } catch (err) {
    if (!missing(err)) log.warn("refused a linked or odd file", { root, path: rel, error: String(err) });
    return undefined;
  }
  try {
    if (!fstatSync(fd).isFile()) {
      log.warn("refused a file that isn't a regular file", { root, path: rel });
      return undefined;
    }
    return readFileSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** A regular file's stats under `root`, or undefined (none, a link, or not a regular file). */
export function statInside(root: string, rel: string): Stats | undefined {
  let fd: number;
  try {
    fd = openNoLinks(root, rel, constants.O_RDONLY);
  } catch (err) {
    if (!missing(err)) log.warn("refused a linked or odd file", { root, path: rel, error: String(err) });
    return undefined;
  }
  try {
    const st = fstatSync(fd);
    return st.isFile() ? st : undefined;
  } finally {
    closeSync(fd);
  }
}

/**
 * Writes a file under `root` in one step (a temporary file, then a rename, which replaces a link in its place rather
 * than following it). Throws when the folder it goes in is reached through a link.
 */
export function writeInside(root: string, rel: string, data: string, mode = 0o666): void {
  const tmp = `${rel}.tmp-${process.pid}`;
  const fd = openNoLinks(root, tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, mode);
  try {
    writeSync(fd, data);
  } finally {
    closeSync(fd);
  }
  const real = join(realpathSync(dirname(root)), basename(root));
  try {
    renameSync(join(real, tmp), join(real, rel));
  } catch (err) {
    rmSync(join(real, tmp), { force: true });
    throw err;
  }
}

/**
 * Copies `from` (a file, or its bytes) to a new file under `root` (never one that's there: O_EXCL, so not through a link in its place either,
 * security audit #44). False when the name is taken; throws when the folder is reached through a link.
 */
export function copyInside(root: string, rel: string, from: string | Uint8Array): boolean {
  let fd: number;
  try {
    fd = openNoLinks(root, rel, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o644);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw err;
  }
  try {
    writeSync(fd, typeof from === "string" ? readFileSync(from) : from);
  } finally {
    closeSync(fd);
  }
  return true;
}

/**
 * Where `path` really is, following links only while every step stays inside one of `allowed` (real paths) or on
 * the way down to one: each link is read with readlink and its target judged as text before anything there is
 * touched (an automounted folder such as /net blocks on any look-up). Undefined when it leaves them (logged).
 */
export function resolveWithin(path: string, allowed: string[]): string | undefined {
  const near = (p: string) => allowed.some((a) => p === a || p.startsWith(`${a}/`) || a.startsWith(p === "/" ? "/" : `${p}/`));
  const parts = path.split("/").filter(Boolean);
  let at = "/";
  for (let hops = 0; parts.length;) {
    const part = parts.shift()!;
    const next = part === "." ? at : part === ".." ? dirname(at) : join(at, part);
    if (!near(next)) {
      log.warn("refused a link outside the allowed folders", { path, at: next });
      return undefined;
    }
    let link: string | undefined;
    try {
      link = lstatSync(next).isSymbolicLink() ? readlinkSync(next) : undefined;
    } catch {
      return undefined;
    }
    if (link === undefined) {
      at = next;
      continue;
    }
    if (++hops > 8) return undefined;
    parts.unshift(...link.split("/").filter(Boolean));
    if (isAbsolute(link)) at = "/";
  }
  return at;
}
