// Library → System files on the Mac (decided 2026-12-02, after Muse's Library): the assistant's whole folder
// (~/KrewBot), one folder level at a time, and any text file in it to read and save. Any file, big ones included, is
// downloaded (Quick Look, Save) through the file routes, `GET /files/<path>` or a relay file channel, and
// can be deleted; a memory page only through the assistant (memory_forget). Hidden files (.git) and symlinks
// are left out. A memory page is saved through its MemoryPage, so the save is a commit the passes treat as the
// user's (design §7); INDEX.md is rebuilt by code on every commit, so it's read-only.
import { lstatSync, realpathSync, readFileSync, writeFileSync, utimesSync } from "node:fs";
import { lstat, readdir, realpath, unlink } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { revision } from "../core/revision.ts";
import { RpcError } from "../core/errors.ts";
import { ErrorCodes } from "../protocol/methods.ts";
import type { MemoryPage } from "../memory/page.ts";
import { INDEX, PAGES, SOUL } from "../memory/wiki.ts";
import type { SystemFile, SystemFileContent } from "../protocol/models.ts";
import type { FileSource } from "../relay/files.ts";

/** Larger files are listed but not opened as text. */
const MAX_TEXT = 1_000_000;
/** What memory.set takes for a page. */
const MAX_PAGE = 50_000;
const MEMORY = "memory";

export interface SystemFilesDeps {
  root: string;
  soul: MemoryPage;
  memoryPage(name: string): MemoryPage;
}

export class SystemFiles {
  constructor(private readonly d: SystemFilesDeps) {}

  /** A folder's files and folders, folders first, each A to Z. */
  async list(path: string): Promise<SystemFile[]> {
    const dir = await this.resolve(path);
    const out: SystemFile[] = [];
    for (const name of await readdir(dir)) {
      if (name.startsWith(".")) continue;
      const s = await lstat(join(dir, name)).catch(() => undefined);
      if (!s || s.isSymbolicLink() || !(s.isDirectory() || s.isFile())) continue;
      const rel = path ? `${path}/${name}` : name;
      out.push(
        s.isDirectory()
          ? { name, path: rel, folder: true, modifiedAt: Math.round(s.mtimeMs), items: await visible(join(dir, name)) }
          : { name, path: rel, folder: false, modifiedAt: Math.round(s.mtimeMs), size: s.size },
      );
    }
    return out.sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name));
  }

  async get(path: string): Promise<SystemFileContent> {
    return this.content(path, await this.resolve(path));
  }

  private content(path: string, file: string): SystemFileContent {
    const s = lstatSync(file);
    if (!s.isFile()) throw new RpcError(-32602, `${path} isn't a file`);
    const base = { path, size: s.size, modifiedAt: Math.round(s.mtimeMs) };
    const text = s.size <= MAX_TEXT ? asText(readFileSync(file)) : undefined;
    return text === undefined
      ? { ...base, editable: false }
      : { ...base, text, revision: revision(file, text), editable: path !== `${MEMORY}/${INDEX}` };
  }

  /** Saves a text file. `modifiedAt` (from files.get) refuses a save over a change made since it was opened. */
  async set(path: string, text: string, modifiedAt?: number, expected?: string): Promise<SystemFileContent> {
    const file = await this.resolve(path);
    // Compare and write without yielding. Memory runs the same check under its wiki lock.
    const check = () => {
      const now = this.content(path, file);
      if (!now.editable) throw new RpcError(-32602, `${path} can't be edited here`);
      if ((expected !== undefined && expected !== now.revision) || (modifiedAt !== undefined && modifiedAt !== now.modifiedAt))
        throw new RpcError(-32602, `${path} changed since you opened it: open it again to see the change`);
      return now.modifiedAt;
    };
    const page = this.page(path);
    if (page) {
      if (text.length > MAX_PAGE) throw new RpcError(-32602, `A memory page holds at most ${MAX_PAGE} characters`);
      await page.set(text, undefined, check);
    } else {
      const previous = check();
      writeFileSync(file, text);
      // Older clients send millisecond timestamps. Two saves can land in the same tick.
      const current = lstatSync(file);
      if (Math.round(current.mtimeMs) <= previous) utimesSync(file, current.atime, new Date(previous + 1));
    }
    return this.content(path, file);
  }

  /** A file to download (`GET /files/<path>`, a relay file channel's `file` op): any size, streamed by the route. */
  source(path: string): FileSource {
    // Not through a symlink (as the list hides them): only the folder's own files go out.
    const file = this.resolveSync(path, true);
    if (!lstatSync(file).isFile()) throw new RpcError(-32602, `${path} isn't a file`);
    const name = file.slice(file.lastIndexOf(sep) + 1);
    return { path: file, mime: Bun.file(file).type.split(";")[0] || "application/octet-stream", name };
  }

  /** Deletes a file (not a folder). The memory folder's pages are the assistant's to forget (memory_forget). */
  async delete(path: string): Promise<string> {
    // Not through a symlink (deleting the link's target), and memory/ judged on the path as resolved (on the Mac's
    // case-insensitive disk `Memory/USER.md` is memory/USER.md).
    const root = await realpath(this.d.root);
    const file = await this.resolve(path, true);
    const rel = fold(relative(root, file).split(sep).join("/"));
    if (rel === MEMORY || rel.startsWith(`${MEMORY}/`))
      throw new RpcError(-32602, "Memory pages are removed by asking your assistant to forget what's on them");
    if (!(await lstat(file)).isFile()) throw new RpcError(-32602, `${path} isn't a file`);
    await unlink(file);
    return rel;
  }

  /** The memory page behind a file in memory/, if it is one. */
  private page(path: string): MemoryPage | undefined {
    const m = new RegExp(`^${MEMORY}/(.+)$`).exec(path);
    if (!m) return undefined;
    const name = m[1]!;
    if (name === SOUL) return this.d.soul;
    if (/^[A-Z]+\.md$/.test(name) || new RegExp(`^${PAGES}/[a-z0-9]+(-[a-z0-9]+)*\\.md$`).test(name)) return this.d.memoryPage(name);
    throw new RpcError(-32602, `${path} isn't a memory page: it can't be edited here`);
  }

  /** The real path of `path` (relative to the root), refused when it leaves the root or names a hidden file. */
  private async resolve(path: string, noLinks = false): Promise<string> {
    const parts = this.parts(path);
    const root = await realpath(this.d.root);
    const real = await realpath(join(root, ...parts)).catch(() => {
      throw new RpcError(-32602, `${path || "The assistant's folder"} doesn't exist`);
    });
    if (noLinks) this.noLinks(root, parts, real, path);
    return this.inside(root, real, path);
  }

  /** The same, for the file routes (synchronous, as they are). */
  private resolveSync(path: string, noLinks = false): string {
    const parts = this.parts(path);
    const root = realpathSync(this.d.root);
    let real: string;
    try {
      real = realpathSync(join(root, ...parts));
    } catch {
      throw new RpcError(ErrorCodes.NotFound, `${path || "The assistant's folder"} doesn't exist`);
    }
    if (noLinks) this.noLinks(root, parts, real, path);
    return this.inside(root, real, path);
  }

  /** Refuses a path that goes through a symlink anywhere: resolved, it's somewhere other than where it's named. */
  private noLinks(root: string, parts: string[], real: string, path: string): void {
    if (fold(real) !== fold(join(root, ...parts))) throw new RpcError(-32602, `${path} is a link: it can't be used here`);
  }

  private parts(path: string): string[] {
    const parts = path ? path.split("/") : [];
    if (parts.some((p) => !p || p === "." || p === ".." || p.startsWith(".") || p.includes("\\")))
      throw new RpcError(-32602, `Not a path in the assistant's folder: ${path}`);
    return parts;
  }

  private inside(root: string, real: string, path: string): string {
    if (real !== root && !real.startsWith(root + sep)) throw new RpcError(-32602, `Not a path in the assistant's folder: ${path}`);
    return real;
  }
}

/** Paths as the disk compares them: the Mac's is case-insensitive. */
function fold(p: string): string {
  return process.platform === "darwin" ? p.toLowerCase() : p;
}

async function visible(dir: string): Promise<number> {
  return (await readdir(dir).catch(() => [] as string[])).filter((n) => !n.startsWith(".")).length;
}

/** The bytes as text, or undefined when they aren't UTF-8 text. */
function asText(bytes: Buffer): string | undefined {
  if (bytes.includes(0)) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return undefined;
  }
}
