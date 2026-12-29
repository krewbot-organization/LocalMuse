// Saving a mail's files into the Library (decided 2026-12-29): other people's files, kept as they came, in the
// workspace folder "from mail" (the Library shows the workspace on the Mac, the iPhone and hosted). A safe name of its
// own (never a path, never over another file), never through a link, never made runnable; where each came from is
// noted beside them. Within a size and count limit, and only while the disk keeps room to spare.
import { lstatSync, mkdirSync, rmSync, statfsSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { bytesInside, copyInside } from "../core/no-links.ts";

const MB = 1024 * 1024;
export const SAVE_LIMITS = {
  /** Files in one call. */
  files: 10,
  /** One file. */
  file: 25 * MB,
  /** All of one call's files. */
  bytes: 60 * MB,
  /** Room the disk keeps after saving: small hosted machines share it with everything else. */
  spare: 500 * MB,
};
export type SaveLimits = typeof SAVE_LIMITS;

export const SAVE_DIR = "from mail";
/** Where each saved file came from (a dot file: the Library doesn't show it). */
const SOURCES = ".sources.json";

export interface MailSource {
  account: string;
  from: string;
  subject: string;
  messageId: string;
}

/** A file's name as given by the mail, made safe: no folders, no control characters, no leading dots, not too long. */
export function safeFileName(raw: string): string {
  const ext = extname(raw.replace(/\\/g, "/"));
  const name = basename(raw.replace(/\\/g, "/"))
    // eslint-disable-next-line no-control-regex -- control characters are what this strips
    .replace(/[\x00-\x1f\x7f]/g, "")
    .replace(/[:*?"<>|]/g, "_")
    .replace(/^[.\s]+/, "")
    .trim();
  if (!name) return `file${/^\.[\w-]{1,10}$/.test(ext) ? ext : ""}`;
  if (name.length <= 150) return name;
  const keep = ext.length <= 10 ? ext : "";
  return name.slice(0, 150 - keep.length) + keep;
}

/** Free bytes on the disk the workspace is on. */
export function freeBytes(dir: string): number {
  const s = statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
}

/**
 * Writes one file into the workspace's "from mail" folder under its own name, or "name (2)" and so on when that's
 * taken; the same bytes already there under that name are that file. Returns its path in the workspace, or undefined
 * when the folder isn't a real folder (a link) or can't be written.
 */
export function saveIntoWorkspace(workspace: string, rawName: string, data: Uint8Array, source: MailSource): string | undefined {
  const dir = join(workspace, SAVE_DIR);
  const there = lstatSync(dir, { throwIfNoEntry: false });
  if (!there) mkdirSync(dir, { mode: 0o755 });
  else if (!there.isDirectory()) return undefined;
  const name = safeFileName(rawName);
  const ext = extname(name);
  const stem = basename(name, ext);
  for (let i = 1; i < 1000; i++) {
    const file = i === 1 ? name : `${stem} (${i})${ext}`;
    const rel = `${SAVE_DIR}/${file}`;
    try {
      // copyInside writes 0644 and only a new file (O_EXCL), never through a link.
      if (copyInside(workspace, rel, data)) {
        note(workspace, file, source);
        return rel;
      }
      if (bytesInside(workspace, rel)?.equals(data)) return rel;
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function note(workspace: string, file: string, source: MailSource): void {
  const rel = `${SAVE_DIR}/${SOURCES}`;
  let all: Record<string, MailSource & { savedAt: string }>;
  try {
    all = JSON.parse(bytesInside(workspace, rel)?.toString("utf8") ?? "{}");
  } catch {
    all = {};
  }
  all[file] = { ...source, savedAt: new Date().toISOString() };
  const json = Buffer.from(JSON.stringify(all, null, 1));
  try {
    // Replaced whole: removed first, then written as a new file (never through a link).
    const path = join(workspace, rel);
    const st = lstatSync(path, { throwIfNoEntry: false });
    if (st) rmSync(path);
    copyInside(workspace, rel, json);
  } catch {
    // A note that can't be written doesn't undo the file.
  }
}
