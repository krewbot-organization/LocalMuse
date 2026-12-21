// The files in a person's mails: which a mail has, their text (read by files/file-text.ts), and what a search looks for
// in it. The text stays in memory for an hour, so a follow-up question is quick; nothing is written to disk.
import type { MessageStructureObject } from "imapflow";
import { fileKind, type FileKind, type FileText } from "../files/file-text.ts";
import type { MailFile } from "./types.ts";

const MB = 1024 * 1024;
/** Looking inside files comes on top of the normal search, so it's kept short: `find` is its part for finding the files. */
export const FILE_LIMITS = {
  searchMs: 20_000,
  findMs: 10_000,
  files: 25,
  bytes: 40 * MB,
  searchFile: 10 * MB,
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
  const walk = (n: MessageStructureObject) => {
    const name = nameOf(n);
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
        part: n.part ?? "1",
        kind: whole ? undefined : fileKind(name ?? "", type),
      });
    }
    for (const c of n.childNodes ?? []) walk(c);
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
    // These may go better the next time.
    if (file.problem === "slow" || file.problem === "failed") return;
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
const has = (text: string, word: string) => plain(text).toLowerCase().includes(plain(word).toLowerCase());

/**
 * Where a file's text has the searched words: the text around the first one it has. Undefined when it has none, or when
 * one is neither in it nor in its mail (`mail`: subject, sender, and its text once `body` was asked).
 */
export async function matchIn(text: string, words: string[], mail: string, body: () => Promise<string>): Promise<string | undefined> {
  const line = plain(text);
  const low = line.toLowerCase();
  const inFile = words.filter((w) => low.includes(plain(w).toLowerCase()));
  if (!inFile.length) return undefined;
  let rest = words.filter((w) => !inFile.includes(w) && !has(mail, w));
  if (rest.length) {
    const more = await body();
    rest = rest.filter((w) => !has(more, w));
  }
  if (rest.length) return undefined;
  const at = low.indexOf(plain(inFile[0]!).toLowerCase());
  const [from, to] = [Math.max(0, at - 80), Math.min(line.length, at + 160)];
  return `${from > 0 ? "…" : ""}${line.slice(from, to).trim()}${to < line.length ? "…" : ""}`;
}
