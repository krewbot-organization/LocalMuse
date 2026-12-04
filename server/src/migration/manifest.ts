// What a live migration copies (design §17) and how the two sides agree on it: a list of files per area
// with sizes and hashes, a database snapshot and its row counts.
import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { accessSync, constants, createReadStream, existsSync, lstatSync, readdirSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { Db } from "../db/database.ts";
import type { Paths } from "../core/paths.ts";

/**
 * `data`: the server's private files that move (attachments). `user`: the visible folder (wiki, workspace, skills,
 * Spaces). `history`: the memory's git history, private since 2026-12-04 (a server before that has none, and sends it
 * as memory/.git in `user`, which the new one moves in at its start: Wiki.init).
 */
export type Area = "data" | "user" | "history";
export const AREAS: Area[] = ["data", "user", "history"];

export interface FileEntry {
  path: string;
  size: number;
  mtimeMs: number;
  sha256: string;
}

export interface Manifest {
  files: Record<Area, FileEntry[]>;
  /** Row counts of the database snapshot, per table. */
  counts: Record<string, number>;
  secrets: number;
}

/** The roots of each area on this server. */
export function areaRoots(paths: Paths): Record<Area, string> {
  return { data: paths.attachments, user: paths.userDir, history: paths.memoryHistory };
}

/** JuiceFS's own entries at a mount's root (the hosted storage folder, cloud D227): virtual, never the person's files. */
const JUICEFS_VIRTUAL = new Set([".accesslog", ".stats", ".config", ".trash", ".control"]);

/** `name` in `dir` is one of a mount's own virtual entries (JuiceFS's, at the root of a file system of its own). */
export function mountVirtual(dir: string, name: string): boolean {
  if (!JUICEFS_VIRTUAL.has(name)) return false;
  try {
    return lstatSync(dir).dev !== lstatSync(dirname(dir)).dev;
  } catch {
    return true;
  }
}

/**
 * Files under `root`, relative, regular files only (no symlinks); skips the server's own dirs nested in a container's
 * userDir, a mount's virtual entries (the storage folder's .accesslog), and what can't be read.
 */
export function listFiles(root: string, skip: string[] = []): string[] {
  if (!existsSync(root)) return [];
  const out: string[] = [];
  const walk = (dir: string) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return; // unreadable: left out, not a failed move
    }
    for (const name of names) {
      const full = join(dir, name);
      if (skip.includes(full) || mountVirtual(dir, name)) continue;
      const st = lstatSync(full, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isDirectory()) walk(full);
      else if (st.isFile() && readable(full)) out.push(relative(root, full).split(sep).join("/"));
    }
  };
  walk(root);
  return out.sort();
}

function readable(path: string): boolean {
  try {
    accessSync(path, constants.R_OK);
    return true;
  } catch {
    return false;
  }
}

/** The bytes of the regular files under `root` (no symlinks), leaving out `skip`. */
export function folderBytes(root: string, skip: string[] = []): number {
  let n = 0;
  for (const path of listFiles(root, skip)) n += lstatSync(join(root, path), { throwIfNoEntry: false })?.size ?? 0;
  return n;
}

export async function sha256File(path: string): Promise<string> {
  const h = createHash("sha256");
  for await (const chunk of createReadStream(path)) h.update(chunk as Buffer);
  return h.digest("hex");
}

/**
 * Describe the files of one area. `previous` (from an earlier copy) lets unchanged files (same size and
 * mtime) keep their hash instead of being read again.
 */
export async function describe(root: string, previous: FileEntry[] = [], skip: string[] = []): Promise<FileEntry[]> {
  const before = new Map(previous.map((e) => [e.path, e]));
  const out: FileEntry[] = [];
  for (const path of listFiles(root, skip)) {
    const st = lstatSync(join(root, path), { throwIfNoEntry: false });
    if (!st) continue; // gone meanwhile
    const old = before.get(path);
    let sha256: string;
    try {
      sha256 = old && old.size === st.size && old.mtimeMs === st.mtimeMs ? old.sha256 : await sha256File(join(root, path));
    } catch {
      continue; // unreadable after all (or gone): left out rather than failing the move
    }
    out.push({ path, size: st.size, mtimeMs: st.mtimeMs, sha256 });
  }
  return out;
}

/** Entries that are new or differ from `previous` (what the final copy sends). */
export function changed(now: FileEntry[], previous: FileEntry[]): FileEntry[] {
  const before = new Map(previous.map((e) => [e.path, e]));
  return now.filter((e) => before.get(e.path)?.sha256 !== e.sha256);
}

/** A consistent copy of the live database (SQLite's VACUUM INTO), safe while the server keeps writing. */
export function snapshotDb(db: Db, to: string): void {
  db.run("VACUUM INTO ?", [to]);
}

export function tableCounts(file: string): Record<string, number> {
  const db = new Database(file, { readonly: true });
  try {
    const tables = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {
      name: string;
    }[];
    return Object.fromEntries(tables.map(({ name }) => [name, (db.query(`SELECT COUNT(*) AS n FROM "${name}"`).get() as { n: number }).n]));
  } finally {
    db.close();
  }
}
