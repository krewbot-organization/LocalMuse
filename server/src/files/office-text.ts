// The text of a Word (.docx) or Excel (.xlsx) file: XML files in a zip. Only the parts with text are unpacked, in
// pieces, up to a limit, so a small file that unpacks to gigabytes stops there.
import { Unzip, UnzipInflate } from "fflate";
import sax from "sax";

const UNPACKED = 60 * 1024 * 1024;
const PIECE = 64 * 1024;

export class TooBig extends Error {}

/** The entries `want` names, unpacked. */
function unzip(data: Uint8Array, want: (name: string) => boolean): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  let total = 0;
  const zip = new Unzip((file) => {
    if (!want(file.name) || files.has(file.name)) return;
    const parts: Uint8Array[] = [];
    file.ondata = (err, chunk, final) => {
      if (err) throw err;
      total += chunk.length;
      if (total > UNPACKED) throw new TooBig();
      parts.push(chunk);
      if (final) files.set(file.name, Buffer.concat(parts));
    };
    file.start();
  });
  zip.register(UnzipInflate);
  for (let i = 0; i < data.length; i += PIECE) zip.push(data.subarray(i, i + PIECE), i + PIECE >= data.length);
  return files;
}

type Attributes = Record<string, string>;
interface Handler {
  open?(name: string, attributes: Attributes): void;
  text?(text: string): void;
  close?(name: string): void;
}

/** Reads XML by its names without their prefix. Entities a file defines itself aren't expanded (sax doesn't). */
function readXml(xml: Uint8Array | undefined, on: Handler): void {
  if (!xml) return;
  const p = sax.parser(true, {});
  const local = (name: string) => name.slice(name.indexOf(":") + 1);
  p.onopentag = (t) => on.open?.(local(t.name), Object.fromEntries(Object.entries(t.attributes).map(([k, v]) => [local(k), String(v)])));
  p.ontext = p.oncdata = (t) => on.text?.(t);
  p.onclosetag = (n) => on.close?.(local(n));
  p.onerror = (err) => {
    throw err;
  };
  const decoder = new TextDecoder();
  for (let i = 0; i < xml.length; i += PIECE) p.write(decoder.decode(xml.subarray(i, i + PIECE), { stream: true }));
  p.close();
}

/** Text collected up to `max` characters; more ends the reading. */
export class Collected {
  private parts: string[] = [];
  private length = 0;
  constructor(private readonly max: number) {}
  get full(): boolean {
    return this.length >= this.max;
  }
  add(s: string): void {
    if (this.full) return;
    this.parts.push(s.slice(0, this.max - this.length));
    this.length += s.length;
  }
  toString(): string {
    return this.parts.join("");
  }
}

export function wordText(data: Uint8Array, out: Collected): void {
  const parts = /^word\/(document|header\d*|footer\d*|footnotes|endnotes)\.xml$/;
  const files = unzip(data, (n) => parts.test(n));
  if (!files.has("word/document.xml")) throw new Error("Not a Word file");
  const order = (n: string) => (n === "word/document.xml" ? "" : n);
  for (const name of [...files.keys()].sort((a, b) => order(a).localeCompare(order(b)))) {
    let inText = false;
    readXml(files.get(name), {
      open: (n) => {
        inText = n === "t";
        if (n === "tab") out.add("\t");
        else if (n === "br" || n === "cr") out.add("\n");
      },
      text: (t) => inText && out.add(t),
      close: (n) => {
        if (n === "t") inText = false;
        else if (n === "p") out.add("\n");
        else if (n === "tc") out.add("\t");
      },
    });
  }
}

export function excelText(data: Uint8Array, out: Collected): void {
  const files = unzip(data, (n) =>
    /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedStrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/.test(n),
  );
  const sheets: Array<{ name: string; id: string }> = [];
  let from1904 = false;
  readXml(files.get("xl/workbook.xml"), {
    open: (n, a) => {
      if (n === "sheet") sheets.push({ name: a.name ?? "", id: a.id ?? "" });
      else if (n === "workbookPr") from1904 = a.date1904 === "1" || a.date1904 === "true";
    },
  });
  if (!sheets.length) throw new Error("Not an Excel file");
  const paths = new Map<string, string>();
  readXml(files.get("xl/_rels/workbook.xml.rels"), {
    open: (n, a) => n === "Relationship" && paths.set(a.Id ?? "", (a.Target ?? "").replace(/^\/xl\/|^\.\//, "")),
  });
  const strings = sharedStrings(files.get("xl/sharedStrings.xml"));
  const dates = dateStyles(files.get("xl/styles.xml"));
  for (const sheet of sheets) {
    const xml = files.get(`xl/${paths.get(sheet.id)}`);
    if (!xml || out.full) continue;
    out.add(`Sheet: ${sheet.name}\n`);
    let row: string[] = [];
    let cell = { type: "", style: "" };
    let value = "";
    let inValue = false;
    readXml(xml, {
      open: (n, a) => {
        if (n === "row") row = [];
        else if (n === "c") [cell, value] = [{ type: a.t ?? "", style: a.s ?? "" }, ""];
        else inValue = n === "v" || n === "t";
      },
      text: (t) => inValue && (value += t),
      close: (n) => {
        if (n === "v" || n === "t") inValue = false;
        else if (n === "c") {
          const date = !cell.type && value && dates.has(Number(cell.style || 0)) ? serialDate(Number(value), from1904) : undefined;
          row.push(
            cell.type === "s" ? (strings[Number(value)] ?? "") : cell.type === "b" ? (value === "1" ? "TRUE" : "FALSE") : (date ?? value),
          );
        } else if (n === "row" && row.some(Boolean)) out.add(`${row.join("\t").trimEnd()}\n`);
      },
    });
    out.add("\n");
  }
}

function sharedStrings(xml?: Uint8Array): string[] {
  const all: string[] = [];
  let s = "";
  let [inText, phonetic] = [false, false];
  readXml(xml, {
    open: (n) => {
      if (n === "si") s = "";
      else if (n === "rPh") phonetic = true;
      inText = n === "t" && !phonetic;
    },
    text: (t) => inText && (s += t),
    close: (n) => {
      if (n === "si") all.push(s);
      else if (n === "rPh") phonetic = false;
      else if (n === "t") inText = false;
    },
  });
  return all;
}

/** The cell styles that show a number as a date or time. */
function dateStyles(xml?: Uint8Array): Set<number> {
  const custom = new Map<number, string>();
  const dates = new Set<number>();
  let [inCells, index] = [false, 0];
  readXml(xml, {
    open: (n, a) => {
      if (n === "numFmt") custom.set(Number(a.numFmtId), a.formatCode ?? "");
      else if (n === "cellXfs") inCells = true;
      else if (n === "xf" && inCells) {
        const id = Number(a.numFmtId ?? 0);
        const code = (custom.get(id) ?? "").replace(/"[^"]*"|\\.|\[[^\]]*\]/g, "");
        if ((id >= 14 && id <= 22) || (id >= 45 && id <= 47) || /[dmyhs]/i.test(code)) dates.add(index);
        index++;
      }
    },
    close: (n) => {
      if (n === "cellXfs") inCells = false;
    },
  });
  return dates;
}

/** Excel's day count as "2026-12-21", with the time when it has one. */
function serialDate(serial: number, from1904: boolean): string | undefined {
  // Excel counts a February 29 in 1900: from day 60 on, one day less.
  const days = from1904 ? serial + 1462 : serial < 60 ? serial + 1 : serial;
  const at = new Date(Math.round((days - 25_569) * 86_400) * 1000);
  if (Number.isNaN(at.getTime())) return undefined;
  const [day, time] = [at.toISOString().slice(0, 10), at.toISOString().slice(11, 16)];
  return serial < 1 ? time : time === "00:00" ? day : `${day} ${time}`;
}
