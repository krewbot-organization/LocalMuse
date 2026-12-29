// Saving a mail's files into the Library (decided 2026-12-29): other people's files, kept as they came, in the
// workspace folder "from mail" (the Library shows the workspace on the Mac, the iPhone and hosted). A safe name of its
// own (never a path, never over another file), never through a link, never made runnable; where each came from is
// noted beside them. Within a size and count limit, and only while the disk keeps room to spare.
import { lstatSync, mkdirSync, statfsSync } from "node:fs";
import { basename, extname, join } from "node:path";
import { bytesInside, copyInside, statInside, writeInside } from "../core/no-links.ts";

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

/** Bytes a saved name may take: file names are at most 255 bytes, and " (999)" may be added. */
const NAME_BYTES = 200;

/**
 * A file's name as given by the mail, made safe: no folders, no control or invisible format characters (a right-to-left
 * mark could show "x.exe" as "x.pdf"), no leading dots, at most NAME_BYTES bytes (whole characters, its extension kept).
 */
export function safeFileName(raw: string): string {
  const clean = (t: string) =>
    t
      .replace(/[\p{Cc}\p{Cf}]/gu, "")
      .replace(/[:*?"<>|]/g, "_")
      .replace(/^[.\s]+/, "")
      .trim();
  const name = clean(basename(raw.replace(/\\/g, "/")));
  const ext = extname(name);
  if (!name || name === ext) return `file${/^\.[\p{L}\p{N}_-]{1,10}$/u.test(ext) ? ext : ""}`;
  if (Buffer.byteLength(name) <= NAME_BYTES) return name;
  const keep = Buffer.byteLength(ext) <= 20 ? ext : "";
  let out = "";
  for (const ch of basename(name, keep)) {
    if (Buffer.byteLength(out + ch + keep) > NAME_BYTES) break;
    out += ch;
  }
  return out + keep;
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
  try {
    const dir = join(workspace, SAVE_DIR);
    if (!lstatSync(dir, { throwIfNoEntry: false })) mkdirSync(dir, { mode: 0o755, recursive: true });
    if (!lstatSync(dir).isDirectory()) return undefined;
    const name = safeFileName(rawName);
    const ext = extname(name);
    const stem = basename(name, ext);
    for (let i = 1; i < 1000; i++) {
      const file = i === 1 ? name : `${stem} (${i})${ext}`;
      const rel = `${SAVE_DIR}/${file}`;
      // copyInside writes 0644 and only a new file (O_EXCL), never through a link.
      if (copyInside(workspace, rel, data)) {
        note(workspace, file, source);
        return rel;
      }
      // Sizes first: a big file there isn't read for nothing.
      if (statInside(workspace, rel)?.size === data.length && bytesInside(workspace, rel)?.equals(data)) return rel;
    }
  } catch {
    // A link in the way, or the folder can't be written.
  }
  return undefined;
}

/** Notes where a saved file came from, in the folder's .sources.json (replaced in one step, never through a link). */
function note(workspace: string, file: string, source: MailSource): void {
  const rel = `${SAVE_DIR}/${SOURCES}`;
  try {
    let all: Record<string, unknown> = {};
    try {
      const had: unknown = JSON.parse(bytesInside(workspace, rel)?.toString("utf8") ?? "{}");
      if (had && typeof had === "object" && !Array.isArray(had)) all = had as Record<string, unknown>;
    } catch {
      // Unreadable: started again.
    }
    const next = Object.assign(Object.create(null) as Record<string, unknown>, all);
    next[file] = { ...source, savedAt: new Date().toISOString() };
    writeInside(workspace, rel, JSON.stringify(next, null, 1), 0o644);
  } catch {
    // A note that can't be written doesn't undo the file.
  }
}
