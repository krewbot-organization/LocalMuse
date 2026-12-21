// Reads the text of one file from outside (an email's attachment): the file on stdin, the answer as JSON on stdout.
// In a process of its own, which gives up the network and takes a memory limit before it reads a byte (lockdown.ts)
// and which the server stops at a time limit (file-text.ts). In the compiled server: `krewbot-server read-file <kind>`.
import { lockDown } from "./lockdown.ts";
import { Collected, excelText, TooBig, wordText } from "./office-text.ts";
import { stripHtml } from "./html-text.ts";
import type { FileKind, FileText } from "./file-text.ts";

/** Characters of text kept of one file. */
const MAX_TEXT = 2_000_000;

export async function readFileFromStdin(args: string[]): Promise<void> {
  let answer: FileText;
  try {
    lockDown();
    answer = await read(new Uint8Array(await Bun.stdin.arrayBuffer()), args[0] as FileKind);
  } catch {
    answer = { problem: "failed" };
  }
  await Bun.write(Bun.stdout, JSON.stringify(answer));
}

async function read(data: Uint8Array, kind: FileKind): Promise<FileText> {
  const out = new Collected(MAX_TEXT);
  // An Office file with a password, and the old .doc and .xls, are the same older container inside.
  if (Buffer.from(data.subarray(0, 4)).toString("hex") === "d0cf11e0")
    return { problem: Buffer.from(data).includes(Buffer.from("EncryptedPackage", "utf16le")) ? "password" : "old" };
  try {
    if (kind === "pdf") {
      const problem = await pdfText(data, out);
      if (problem) return { problem };
    } else if (kind === "word") wordText(data, out);
    else if (kind === "excel") excelText(data, out);
    else out.add(kind === "html" ? stripHtml(plainText(data)) : plainText(data));
  } catch (err) {
    if (err instanceof TooBig || err instanceof RangeError) return { problem: "big" };
    return { problem: (err as Error).name === "PasswordException" ? "password" : "broken" };
  }
  return { text: out.toString().trim(), ...(out.full ? { cut: true } : {}) };
}

async function pdfText(data: Uint8Array, out: Collected): Promise<FileText["problem"]> {
  const { getDocumentProxy } = await import("unpdf");
  const pdf = await getDocumentProxy(data, { disableFontFace: true, useSystemFonts: false, verbosity: 0 });
  let words = false;
  for (let i = 1; i <= pdf.numPages && !out.full; i++) {
    const page = await pdf.getPage(i);
    const { items } = await page.getTextContent();
    for (const item of items) {
      if (!("str" in item)) continue;
      words ||= !!item.str.trim();
      out.add(item.str + (item.hasEOL ? "\n" : ""));
    }
    out.add("\n\n");
    page.cleanup();
  }
  return words ? undefined : "scan";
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
