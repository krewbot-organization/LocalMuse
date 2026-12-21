// The files in a person's mails: which a mail has, their text (read by files/file-text.ts), and what a search looks for
// in it. The text stays in memory for an hour, so a follow-up question is quick; nothing is written to disk.
import type { MessageStructureObject } from "imapflow";
import { fileKind, type FileKind, type FileText } from "../files/file-text.ts";
import type { MailFile } from "./types.ts";

const MB = 1024 * 1024;
/** Looking inside files comes on top of the normal search, so it's kept short: `find` is its part for finding the files. */
export const FILE_LIMITS = {
  searchMs: 20_000,
  /** Mails of a folder whose dates are asked at once; with more, only the newest are looked at. */
  dated: 5_000,
  findMs: 10_000,
  files: 25,
  bytes: 40 * MB,
  searchFile: 10 * MB,
  searchFileMs: 5_000,
  openMs: 20_000,
  openFile: 25 * MB,
};
export type FileLimits = typeof FILE_LIMITS;
/** How far back a search without dates looks inside files. */
export const FILE_DAYS = 365;

/** A file in a mail, and where it is there. */
export interface FilePart extends MailFile {
  part: string;
  kind?: FileKind;
}

const typeOf = (n: MessageStructureObject) => (n.type ?? "").toLowerCase();
const nameOf = (n: MessageStructureObject) => n.dispositionParameters?.filename ?? n.parameters?.name;

/**
 * A mail's files, numbered in their order in it. Not its own text (`text`), nor a picture shown within that (a logo). A
 * mail forwarded as a file counts, and so do the files in it.
 */
export function filesOf(root: MessageStructureObject, text?: MessageStructureObject): FilePart[] {
  const files: FilePart[] = [];
  // `inside`: the forwarded mail it's all there is of. Its parts are then numbered below that one's.
  const walk = (n: MessageStructureObject, inside?: string) => {
    const name = nameOf(n);
    const part = inside && (!n.part || inside.startsWith(n.part)) ? `${inside}.1` : (n.part ?? "1");
    const type = typeOf(n);
    const shown = type.startsWith("image/") && !!n.id && n.disposition !== "attachment";
    const whole = type === "message/rfc822";
    if (
      n !== text &&
      !type.startsWith("multipart/") &&
      !shown &&
      (name || whole || n.disposition === "attachment" || type === "application/pdf")
    ) {
      const size = n.size ?? 0;
      files.push({
        number: files.length + 1,
        name: name || (whole ? "forwarded email" : "file without a name"),
        type,
        // As the server counts it, in its transfer encoding.
        size: n.encoding?.toLowerCase() === "base64" ? Math.floor((size * 3) / 4 / 1.027) : size,
        part,
        kind: whole ? undefined : fileKind(name ?? "", type),
      });
    }
    for (const c of n.childNodes ?? []) walk(c, whole ? part : undefined);
  };
  walk(root);
  return files;
}

const KEPT_MS = 60 * 60_000;
/** Characters kept in all; the oldest go first. */
const KEPT = 20_000_000;

/** The text of files read in the last hour. */
export class FileTexts {
  private readonly kept = new Map<string, { file: FileText; timer: ReturnType<typeof setTimeout> }>();
  private size = 0;

  constructor(
    private readonly ms = KEPT_MS,
    private readonly max = KEPT,
  ) {}

  get(key: string): FileText | undefined {
    return this.kept.get(key)?.file;
  }

  set(key: string, file: FileText): void {
    // It may go better the next time.
    if (file.problem === "failed" || file.problem === "memory") return;
    this.drop(key);
    const timer = setTimeout(() => this.drop(key), this.ms);
    timer.unref();
    this.kept.set(key, { file, timer });
    this.size += file.text?.length ?? 0;
    for (const old of this.kept.keys()) if (this.size > this.max) this.drop(old);
  }

  /** Those whose key starts so: an account that was removed. */
  forget(start: string): void {
    for (const key of [...this.kept.keys()]) if (key.startsWith(start)) this.drop(key);
  }

  private drop(key: string): void {
    const had = this.kept.get(key);
    if (!had) return;
    clearTimeout(had.timer);
    this.kept.delete(key);
    this.size -= had.file.text?.length ?? 0;
  }
}

export const fileTexts = new FileTexts();

const plain = (s: string) => s.normalize("NFKC").replace(/\s+/g, " ");
/** Looks for the words as they are, in any capitals. */
const finder = (word: string) => new RegExp(plain(word).replace(/[\\^$.*+?()[\]{}|]/g, "\\$&"), "iu");

/** A file's text is looked through in pieces, so the server does other things between; words are whole in one of them. */
const PIECE = 100_000;
const OVERLAP = 1_000;

/**
 * Where a file has the searched words: the text around the first one, or its beginning when only its name has them.
 * Undefined when it has none, or when one is neither in it nor in its mail (`mail`: subject, sender, and its text once
 * `body` was asked). "unsure": that text didn't come, so it can't be told.
 */
export async function matchIn(
  file: { name: string; text: string },
  words: string[],
  mail: string,
  body: () => Promise<string | undefined>,
): Promise<{ line: string } | "unsure" | undefined> {
  let left = words.map((word) => ({ word, find: finder(word) }));
  let line: string | undefined;
  for (let at = 0; left.length && at < file.text.length; at += PIECE) {
    if (at) await new Promise((r) => setImmediate(r));
    const piece = plain(file.text.slice(at, at + PIECE + OVERLAP));
    left = left.filter(({ find }) => {
      const place = piece.search(find);
      if (place < 0) return true;
      const [from, to] = [Math.max(0, place - 80), Math.min(piece.length, place + 160)];
      line ??= `${at || from ? "…" : ""}${piece.slice(from, to).trim()}${at + PIECE < file.text.length || to < piece.length ? "…" : ""}`;
      return false;
    });
  }
  const name = plain(file.name);
  const named = left.filter(({ find }) => find.test(name));
  if (line === undefined && !named.length) return undefined;
  const about = plain(mail);
  left = left.filter((w) => !named.includes(w) && !w.find.test(about));
  if (left.length) {
    const text = await body();
    if (text === undefined) return "unsure";
    const more = plain(text);
    if (left.some(({ find }) => !find.test(more))) return undefined;
  }
  return { line: line ?? plain(file.text.slice(0, 200)).trim() };
}
