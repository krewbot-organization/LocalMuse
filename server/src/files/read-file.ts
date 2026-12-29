// Reads the text of one file from outside (an email's attachment): the file on stdin, the answer as JSON on stdout.
// In a process of its own, which gives up the network and takes a memory limit before it reads a byte (lockdown.ts)
// and which the server stops at a time limit (file-text.ts). In the compiled server: `krewbot-server read-file <kind>`.
import { unframe } from "./frames.ts";
import { lockDown } from "./lockdown.ts";
import { Collected, excelText, TooBig, wordText } from "./office-text.ts";
import { stripHtml } from "./html-text.ts";
import type { FileKind, FileText } from "./file-text.ts";

/** Characters of text kept of one file. */
const MAX_TEXT = 2_000_000;

export async function readFileFromStdin(args: string[]): Promise<void> {
  if (args[0] === "pdf-pages" || args[0] === "pdf-join") return pdfWork(args[0]);
  let answer: FileText;
  try {
    // Loaded before: afterwards no file can be opened, its own neither.
    const pdf = args[0] === "pdf" ? (await import("unpdf/pdfjs"), await import("unpdf")) : undefined;
    lockDown();
    answer = await read(new Uint8Array(await Bun.stdin.arrayBuffer()), args[0] as FileKind, pdf);
  } catch {
    answer = { problem: "failed" };
  }
  await Bun.write(Bun.stdout, JSON.stringify(answer));
}

async function read(data: Uint8Array, kind: FileKind, pdf?: typeof import("unpdf")): Promise<FileText> {
  const out = new Collected(MAX_TEXT);
  // An Office file with a password, and the old .doc and .xls, are the same older container inside.
  if (Buffer.from(data.subarray(0, 4)).toString("hex") === "d0cf11e0")
    return { problem: Buffer.from(data).includes(Buffer.from("EncryptedPackage", "utf16le")) ? "password" : "old" };
  let note: Pick<FileText, "blank" | "pages"> = {};
  try {
    if (kind === "pdf") {
      const { pages, blank } = await pdfText(data, out, pdf!);
      if (blank === pages) return { problem: "scan" };
      if (blank) note = { blank, pages };
    } else if (kind === "word") wordText(data, out);
    else if (kind === "excel") excelText(data, out);
    else out.add(kind === "html" ? stripHtml(plainText(data)) : plainText(data));
  } catch (err) {
    if (err instanceof TooBig || err instanceof RangeError) return { problem: "big" };
    return { problem: (err as Error).name === "PasswordException" ? "password" : "broken" };
  }
  return { text: out.toString().trim(), ...(out.full ? { cut: true } : {}), ...note };
}

/** The pages' text, with what's filled in on forms; and how many pages have none. */
async function pdfText(
  data: Uint8Array,
  out: Collected,
  { getDocumentProxy }: typeof import("unpdf"),
): Promise<{ pages: number; blank: number }> {
  const pdf = await getDocumentProxy(data, { disableFontFace: true, useSystemFonts: false, verbosity: 0 });
  let [pages, blank] = [0, 0];
  for (let i = 1; i <= pdf.numPages && !out.full; i++) {
    const page = await pdf.getPage(i);
    let words = false;
    const add = (text: string, end = "") => {
      words ||= !!text.trim();
      out.add(text + end);
    };
    for (const item of (await page.getTextContent()).items) if ("str" in item) add(item.str, item.hasEOL ? "\n" : "");
    for (const field of (await page.getAnnotations()) as Array<{ fieldName?: string; fieldValue?: unknown }>) {
      const value = Array.isArray(field.fieldValue) ? field.fieldValue.join(", ") : field.fieldValue;
      if (typeof value === "string" && value.trim() && value !== "Off") add(`\n${field.fieldName ? `${field.fieldName}: ` : ""}${value}`);
    }
    out.add("\n\n");
    pages++;
    if (!words) blank++;
    page.cleanup();
  }
  return { pages, blank };
}

/** UTF-8 or UTF-16 with its mark; else the old Western encoding. */
function plainText(data: Uint8Array): string {
  const mark = Buffer.from(data.subarray(0, 2)).toString("hex");
  if (mark === "fffe" || mark === "feff") return new TextDecoder(mark === "fffe" ? "utf-16le" : "utf-16be").decode(data);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return new TextDecoder("windows-1252").decode(data);
  }
}

if (import.meta.main) await readFileFromStdin(process.argv.slice(2));

/**
 * PDFs from outside (pdf-combine.ts), each on stdin as its length (4 bytes) and its bytes. "pdf-pages": their page
 * counts as JSON ({pages} or {bad: the index of one that can't be read}); "pdf-join": one PDF of them all, in order.
 */
async function pdfWork(mode: "pdf-pages" | "pdf-join"): Promise<void> {
  let out: Uint8Array | string = "";
  try {
    await import("unpdf/pdfjs");
    const { getDocumentProxy } = await import("unpdf");
    lockDown();
    const parts = unframe(new Uint8Array(await Bun.stdin.arrayBuffer()));
    if (mode === "pdf-pages") {
      const pages: number[] = [];
      for (const [i, p] of parts.entries()) {
        try {
          pages.push((await getDocumentProxy(p, { verbosity: 0 })).numPages);
        } catch {
          out = JSON.stringify({ bad: i });
          break;
        }
      }
      if (!out) out = JSON.stringify({ pages });
    } else if (parts.length) {
      const [base, ...rest] = parts;
      const doc = await getDocumentProxy(base!, { verbosity: 0 });
      // pdf.js's page editor: the document itself (null), then each other one's pages.
      const joined = await (
        doc as unknown as { extractPages(p: Array<{ document: Uint8Array | null }>): Promise<Uint8Array | null> }
      ).extractPages([{ document: null }, ...rest.map((document) => ({ document }))]);
      if (joined?.length) out = joined;
    }
  } catch {
    out = "";
  }
  await Bun.write(Bun.stdout, out);
}
