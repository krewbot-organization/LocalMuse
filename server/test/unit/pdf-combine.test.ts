// pdf_combine: PDFs of the workspace joined into one new PDF there, in order, with a contents page first (printed by a
// browser; a stand-in here) that gives each part's first page; without a browser, none, and that's said.
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractText, getDocumentProxy } from "unpdf";
import { contentsHtml, printedPages } from "../../src/files/pdf-combine.ts";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { pdfTools, type Printer } from "../../src/mcp/tools/pdf.ts";

/** A small PDF with one line of text on each page. */
function pdf(...pages: string[]): Buffer {
  const n = pages.length;
  const objs: string[] = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(" ")}] /Count ${n} >>`,
  ];
  const font = 3 + n * 2;
  pages.forEach((text, i) => {
    const s = `BT /F1 18 Tf 72 700 Td (${text}) Tj ET`;
    objs.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${font} 0 R >> >> >>`,
    );
    objs.push(`<< /Length ${s.length} >>\nstream\n${s}\nendstream`);
  });
  objs.push("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  let out = "%PDF-1.4\n";
  const off: number[] = [];
  objs.forEach((o, i) => {
    off.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const x = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${off.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`;
  return Buffer.from(out);
}

let ws: string;
let printed: string[];
let saved: number;
/** A stand-in browser: "prints" the contents as one page listing the titles and pages. */
const printer = (on = true): Printer => ({
  find: async () => (on ? "/fake/chrome" : undefined),
  print: async (_exe, html) => {
    printed.push(html);
    const rows = [...html.matchAll(/<td>([^<]*)<\/td><td class="n">(\d+)<\/td>/g)].map((m) => `${m[1]} ${m[2]}`);
    return new Uint8Array(pdf(`Contents: ${rows.join(", ")}`));
  },
});
const run = (args: object, p = printer()) =>
  pdfTools(ws, () => saved++, p)[0]!.handler({ chatId: "c", timeZone: "UTC" } as McpCallContext, args as never);
const pagesOf = async (rel: string) => {
  const doc = await getDocumentProxy(new Uint8Array(readFileSync(join(ws, rel))));
  return (await extractText(doc, { mergePages: false })).text as string[];
};

beforeEach(() => {
  ws = mkdtempSync(join(tmpdir(), "pdf-combine-"));
  mkdirSync(join(ws, "from mail"));
  writeFileSync(join(ws, "from mail", "Week 1.pdf"), pdf("Week one, page 1", "Week one, page 2"));
  writeFileSync(join(ws, "from mail", "Week 2.pdf"), pdf("Week two"));
  printed = [];
  saved = 0;
});
afterEach(() => rmSync(ws, { recursive: true, force: true }));

test("the reports as one PDF: a contents page with each one's first page, then their pages in order", async () => {
  const r = await run({ files: ["from mail/Week 1.pdf", "from mail/Week 2.pdf"], name: "Weekly reports", titles: ["Week 1", "Week 2"] });
  expect(r.text).toBe("Saved Weekly reports.pdf (4 pages: a contents page, then 2 files).");
  expect(await pagesOf("Weekly reports.pdf")).toEqual(["Contents: Week 1 2, Week 2 4", "Week one, page 1", "Week one, page 2", "Week two"]);
  expect(printed[0]).toContain("<h1>Weekly reports</h1>");
  expect(saved).toBe(1);
  // The parts are untouched, and a second time the name is taken: a new one, nothing replaced.
  expect(readFileSync(join(ws, "from mail", "Week 2.pdf")).equals(pdf("Week two"))).toBe(true);
  expect((await run({ files: ["from mail/Week 2.pdf"], name: "Weekly reports.pdf", contents: false })).text).toBe(
    "Saved Weekly reports (2).pdf (1 page: 1 file).",
  );
  expect((await pagesOf("Weekly reports.pdf")).length).toBe(4);
});

test("no browser here: combined without a contents page, and that's said", async () => {
  const r = await run({ files: ["from mail/Week 2.pdf", "from mail/Week 1.pdf"], name: "Both.pdf" }, printer(false));
  expect(r.text).toContain("No browser is here to print a contents page, so it has none.");
  expect(await pagesOf("Both.pdf")).toEqual(["Week two", "Week one, page 1", "Week one, page 2"]);
});

test("only PDFs inside the workspace: no paths out of it, no links, not other kinds of file", async () => {
  writeFileSync(join(ws, "notes.txt"), "hello");
  const outside = mkdtempSync(join(tmpdir(), "pdf-outside-"));
  writeFileSync(join(outside, "secret.pdf"), pdf("secret"));
  symlinkSync(join(outside, "secret.pdf"), join(ws, "linked.pdf"));
  try {
    expect((await run({ files: ["../secret.pdf"], name: "x" })).isError).toBe(true);
    expect((await run({ files: ["notes.txt"], name: "x" })).text).toBe("notes.txt isn't a PDF: make it one first.");
    expect((await run({ files: ["linked.pdf"], name: "x" })).isError).toBe(true);
    writeFileSync(join(ws, "broken.pdf"), "%PDF-1.4 not really");
    expect((await run({ files: ["broken.pdf"], name: "x" })).text).toContain("“broken” couldn't be read as a PDF");
    expect(existsSync(join(ws, "x.pdf"))).toBe(false);
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

test("the contents page's text is escaped, never run", () => {
  const html = contentsHtml("<b>Reports</b>", [{ title: `<script>alert(1)</script> & "x"`, page: 2 }]);
  expect(html).not.toContain("<script>");
  expect(html).toContain("&#60;script&#62;");
  expect(html).toContain("default-src 'none'");
});

test("a long contents list over two pages: the parts' first pages move by two", async () => {
  const many = Array.from({ length: 3 }, (_, i) => `from mail/Week ${i + 1}.pdf`);
  writeFileSync(join(ws, "from mail", "Week 3.pdf"), pdf("Week three"));
  const twoPages: Printer = {
    find: async () => "/fake/chrome",
    print: async (_exe, html) => {
      printed.push(html);
      const rows = [...html.matchAll(/<td>([^<]*)<\/td><td class="n">(\d+)<\/td>/g)].map((m) => `${m[1]} ${m[2]}`);
      return new Uint8Array(pdf(`Contents: ${rows.join(", ")}`, "Contents, page 2"));
    },
  };
  const r = await run({ files: many, name: "All" }, twoPages);
  expect(r.text).toBe("Saved All.pdf (6 pages: a contents page, then 3 files).");
  expect((await pagesOf("All.pdf"))[0]).toBe("Contents: Week 1 3, Week 2 5, Week 3 6");
});

test("over the size limit in all: refused before anything is read in full", async () => {
  writeFileSync(join(ws, "big.pdf"), Buffer.concat([Buffer.from("%PDF-1.4\n"), Buffer.alloc(51 * 1024 * 1024)]));
  expect((await run({ files: ["big.pdf"], name: "x" })).text).toBe("Over 50 MB in all: combine fewer files at once.");
});

test("pages the browser printed are counted from its page objects", () => {
  expect(printedPages(new Uint8Array(pdf("a", "b", "c")))).toBe(3);
});
