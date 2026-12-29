import { z } from "zod";
import { bytesInside, copyInside, statInside } from "../../core/no-links.ts";
import { contentsHtml, joinPdfs, pageCounts, printedPages, printerChrome, printHtml, type PdfPart } from "../../files/pdf-combine.ts";
import { freeBytes, SAVE_LIMITS, safeFileName } from "../../mail/save-files.ts";
import { defineTool } from "../endpoint.ts";

/** The joining's process has 512 MB and holds the files about twice over while pdf.js reads them. */
export const PDF_LIMITS = { files: 50, bytes: 50 * 1024 * 1024 };

/** How the contents page is printed (tests replace it). */
export interface Printer {
  find(): Promise<string | undefined>;
  print(exe: string, html: string): Promise<Uint8Array | undefined>;
}
const CHROME: Printer = { find: printerChrome, print: printHtml };

/**
 * Combining PDFs in the workspace into one new PDF there (decided 2026-12-29: "this week's reports from my mail as one
 * PDF with a table of contents"), with a contents page first when a browser is here to print it. Nothing is changed or
 * replaced: the new file gets a name of its own.
 */
export function pdfTools(workspace: string | undefined, onSaved?: () => void, printer: Printer = CHROME) {
  return [
    defineTool({
      name: "pdf_combine",
      title: "Combine PDFs",
      description: `Combine PDF files of your workspace into one new PDF in your workspace (it shows in the Library), in the order given, with a contents page first that lists each part's title and the page it starts on (contents: false for none). Give the files by their workspace paths (e.g. "from mail/Week 12.pdf"), the new file's name, and optionally a title per file (default: its name) and a heading for the contents page. At most ${PDF_LIMITS.files} files and ${PDF_LIMITS.bytes / 1024 / 1024} MB. The files are copied as they are; none is changed. Other kinds of file (Word, pictures): make them PDFs first.`,
      input: {
        files: z.array(z.string().min(1).max(1000)).min(1).max(PDF_LIMITS.files).describe("Workspace paths of the PDFs, in order"),
        name: z.string().min(1).max(200).describe("The new PDF's file name, e.g. Weekly reports.pdf"),
        titles: z.array(z.string().min(1).max(300)).optional().describe("A title per file, in the same order, for the contents page"),
        heading: z.string().min(1).max(200).optional().describe("The contents page's heading (default: the new file's name)"),
        contents: z.boolean().optional().describe("A contents page first (default true)"),
      },
      available: () => !!workspace,
      handler: async (_ctx, { files, name, titles, heading, contents }) => {
        if (!workspace) return { text: "Combining PDFs isn't available here.", isError: true };
        if (titles && titles.length !== files.length) return { text: `Give one title per file (${files.length}), or none.`, isError: true };
        const parts: PdfPart[] = [];
        let total = 0;
        for (const [i, path] of files.entries()) {
          const rel = path.replace(/^\.?\/+/, "");
          if (rel.split("/").some((p) => p === ".." || p === "" || p.startsWith(".")) || /^[a-z]:|^~|\\/i.test(rel))
            return { text: `${path}: give a path inside your workspace (e.g. from mail/Week 12.pdf).`, isError: true };
          const st = statInside(workspace, rel);
          if (!st?.isFile()) return { text: `${path} isn't a file in your workspace.`, isError: true };
          const tooMuch = { text: `Over ${PDF_LIMITS.bytes / 1024 / 1024} MB in all: combine fewer files at once.`, isError: true };
          if (total + st.size > PDF_LIMITS.bytes) return tooMuch;
          const bytes = bytesInside(workspace, rel);
          // What was read counts, not what the folder said a moment before.
          if (bytes && (total += bytes.length) > PDF_LIMITS.bytes) return tooMuch;
          if (!bytes || bytes.subarray(0, 1024).indexOf("%PDF-") < 0)
            return { text: `${path} isn't a PDF: make it one first.`, isError: true };
          parts.push({
            title:
              titles?.[i] ??
              rel
                .split("/")
                .pop()!
                .replace(/\.pdf$/i, ""),
            bytes,
          });
        }
        let counts: number[];
        try {
          counts = await pageCounts(parts);
        } catch (err) {
          return { text: err instanceof Error ? err.message : String(err), isError: true };
        }
        const outName = (() => {
          const safe = safeFileName(name);
          return /\.pdf$/i.test(safe) ? safe : `${safe}.pdf`;
        })();
        let first: Uint8Array | undefined;
        let frontPages = 0;
        let note = "";
        if (contents !== false) {
          const exe = await printer.find();
          if (!exe) note = "\nNo browser is here to print a contents page, so it has none.";
          else {
            const title = heading ?? outName.replace(/\.pdf$/i, "");
            const html = (front: number) => {
              let page = front + 1;
              return contentsHtml(
                title,
                parts.map((p, i) => {
                  const e = { title: p.title, page };
                  page += counts[i]!;
                  return e;
                }),
              );
            };
            // A long list may take more than one page: printed again with the parts' pages moved by that, until it stays.
            let front = 1;
            for (let tries = 0; tries < 3; tries++) {
              first = await printer.print(exe, html(front));
              const took = first ? printedPages(first) : 0;
              if (!first || took === front) break;
              front = took;
              if (tries === 2) first = undefined;
            }
            frontPages = first ? front : 0;
            if (!first) note = "\nThe contents page couldn't be printed, so it has none.";
          }
        }
        let joined: Uint8Array;
        try {
          joined = await joinPdfs(parts, first);
        } catch (err) {
          return { text: `The PDFs couldn't be combined: ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
        if (freeBytes(workspace) - joined.length < SAVE_LIMITS.spare)
          return { text: "The disk is almost full: nothing was saved.", isError: true };
        const ext = ".pdf";
        const stem = outName.slice(0, -ext.length);
        for (let i = 1; i < 1000; i++) {
          const file = i === 1 ? outName : `${stem} (${i})${ext}`;
          try {
            if (!copyInside(workspace, file, joined)) continue;
          } catch {
            return { text: "The new PDF couldn't be written in your workspace.", isError: true };
          }
          onSaved?.();
          const pages = counts.reduce((a, b) => a + b, 0) + frontPages;
          return {
            text: `Saved ${file} (${pages} page${pages === 1 ? "" : "s"}: ${first ? "a contents page, then " : ""}${parts.length} file${parts.length > 1 ? "s" : ""}).${note}`,
          };
        }
        return { text: "The new PDF couldn't be written: too many files with that name.", isError: true };
      },
    }),
  ];
}
