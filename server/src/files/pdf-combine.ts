// Combining PDFs into one (decided 2026-12-29), with a contents page first when a browser is here to print it. The
// joining is pdf.js's (in unpdf, already a dependency): pages copied as they are, in the reader's process of its own
// (no network, no files, limited memory and time: read-file.ts), as these are often files from outside. The contents page is HTML printed to
// PDF by a short headless run of the Chrome or Chromium the browser uses (every script shows; our own PDF writer would
// need fonts), on its own empty profile. No browser: no contents page.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromeSandboxWorks, findChrome } from "../browser/chrome.ts";
import { lowPriority } from "../core/low-priority.ts";
import { inReader } from "./file-text.ts";
import { frame } from "./frames.ts";
import { logger } from "../core/log.ts";

const log = logger("pdf");

/** How long the contents page may take to print. */
const PRINT_MS = 30_000;

export interface PdfPart {
  title: string;
  bytes: Uint8Array;
}

/** How long counting or joining may take in the reader's process. */
const READER_MS = 60_000;

/** Pages of each PDF, counted in the reader's process; throws with the title of one that can't be read. */
export async function pageCounts(parts: PdfPart[]): Promise<number[]> {
  const got = await inReader("pdf-pages", frame(parts.map((p) => p.bytes)), READER_MS, 1024 * 1024);
  if ("problem" in got) throw new Error(`The PDFs couldn't be read (${readerWhy(got.problem)})`);
  let answer: { pages?: unknown; bad?: unknown };
  try {
    answer = JSON.parse(got.bytes.toString("utf8"));
  } catch {
    throw new Error("The PDFs couldn't be read");
  }
  if (typeof answer.bad === "number")
    throw new Error(`“${parts[answer.bad]?.title ?? "a file"}” couldn't be read as a PDF (damaged, or it has a password)`);
  const pages = answer.pages;
  if (!Array.isArray(pages) || pages.length !== parts.length || !pages.every((n) => Number.isInteger(n) && n > 0))
    throw new Error("The PDFs couldn't be read");
  return pages as number[];
}

/** The PDFs as one, in order, `first` (a contents page) before them: joined in the reader's process. */
export async function joinPdfs(parts: PdfPart[], first?: Uint8Array): Promise<Uint8Array> {
  const all = [...(first ? [first] : []), ...parts.map((p) => p.bytes)];
  if (!all.length) throw new Error("No PDFs to combine");
  const most = all.reduce((n, b) => n + b.length, 0) * 2 + 1024 * 1024;
  const got = await inReader("pdf-join", frame(all), READER_MS, most);
  if ("problem" in got) throw new Error(readerWhy(got.problem));
  if (got.bytes.subarray(0, 5).toString() !== "%PDF-") throw new Error("they couldn't be joined");
  return new Uint8Array(got.bytes);
}

function readerWhy(problem: string): string {
  return problem === "slow"
    ? "it took too long"
    : problem === "memory" || problem === "hungry" || problem === "big"
      ? "too little memory free for files this big"
      : "they couldn't be read";
}

/** The contents page's HTML: each part's title and the page it starts on. */
export function contentsHtml(heading: string, entries: Array<{ title: string; page: number }>): string {
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const rows = entries.map((e) => `<tr><td>${esc(e.title)}</td><td class="n">${e.page}</td></tr>`).join("");
  return `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'"><style>
@page { size: A4; margin: 22mm 20mm; }
body { font: 12pt system-ui, -apple-system, "Segoe UI", "Noto Sans", sans-serif; color: #111; }
h1 { font-size: 20pt; font-weight: 600; margin: 0 0 14pt; }
table { width: 100%; border-collapse: collapse; }
td { padding: 5pt 0; border-bottom: 0.5pt solid #ccc; vertical-align: top; }
td.n { text-align: right; padding-left: 12pt; white-space: nowrap; font-variant-numeric: tabular-nums; }
</style></head><body><h1>${esc(heading)}</h1><table>${rows}</table></body></html>`;
}

/** A Chrome or Chromium that's on this machine already (never downloaded for this). */
export async function printerChrome(): Promise<string | undefined> {
  const found = findChrome();
  if (found) return found;
  try {
    const { chromium } = await import("playwright-core");
    const exe = chromium.executablePath();
    return exe && (await Bun.file(exe).exists()) ? exe : undefined;
  } catch {
    return undefined;
  }
}

/** HTML printed to a PDF by a short headless run of `exe`; undefined when it fails (logged). */
export async function printHtml(exe: string, html: string, timeoutMs = PRINT_MS): Promise<Uint8Array | undefined> {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-print-"));
  try {
    const page = join(dir, "contents.html");
    const out = join(dir, "contents.pdf");
    writeFileSync(page, html);
    const args = [
      "--headless=new",
      `--user-data-dir=${join(dir, "profile")}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-extensions",
      "--disable-background-networking",
      "--disable-sync",
      "--mute-audio",
      ...(chromeSandboxWorks() ? [] : ["--no-sandbox"]),
      "--no-pdf-header-footer",
      `--print-to-pdf=${out}`,
      `file://${page}`,
    ];
    // Not in the browser's memory cap: short of memory there, the kernel could end the person's open browser for it. In a
    // process group of its own, so a stuck run is stopped with everything it started.
    const p = Bun.spawn(lowPriority([exe, ...args]), { stdout: "ignore", stderr: "ignore", detached: true });
    const timer = setTimeout(() => {
      try {
        process.kill(-p.pid, "SIGKILL");
      } catch {
        p.kill(9);
      }
    }, timeoutMs);
    const code = await p.exited;
    clearTimeout(timer);
    const bytes = (() => {
      try {
        return readFileSync(out);
      } catch {
        return undefined;
      }
    })();
    if (!bytes?.length || bytes.subarray(0, 5).toString() !== "%PDF-") {
      log.warn("the contents page couldn't be printed", { code });
      return undefined;
    }
    return new Uint8Array(bytes);
  } catch (err) {
    log.warn("the contents page couldn't be printed", { error: err instanceof Error ? err.message : String(err) });
    return undefined;
  } finally {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 });
    } catch {
      // Left for the system's temporary files.
    }
  }
}

/** Pages of a PDF the browser printed here (ours, not from outside): its page objects counted. */
export function printedPages(pdf: Uint8Array): number {
  const n =
    Buffer.from(pdf)
      .toString("latin1")
      .match(/\/Type\s*\/Page(?![a-zA-Z])/g)?.length ?? 0;
  return Math.max(1, n);
}
