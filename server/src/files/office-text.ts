// The text of a Word (.docx) or Excel (.xlsx) file: XML files in a zip. Only the parts with text are unpacked, in
// pieces, up to a limit, so a small file that unpacks to gigabytes stops there.
import { Unzip, UnzipInflate } from "fflate";
import sax from "sax";

const UNPACKED = 60 * 1024 * 1024;
const PIECE = 64 * 1024;

export class TooBig extends Error {}

/** The entries `want` names, unpacked, by their names in small letters. */
function unzip(data: Uint8Array, want: RegExp): Map<string, Uint8Array> {
  const files = new Map<string, Uint8Array>();
  let total = 0;
  const zip = new Unzip((file) => {
    // Some programs write the names in other capitals.
    const name = file.name.toLowerCase();
    if (!want.test(name) || files.has(name)) return;
    const parts: Uint8Array[] = [];
    file.ondata = (err, chunk, final) => {
      if (err) throw err;
      total += chunk.length;
      if (total > UNPACKED) throw new TooBig();
      parts.push(chunk);
      if (final) files.set(name, Buffer.concat(parts));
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
  const files = unzip(data, /^word\/(document\d*|header\d*|footer\d*|footnotes|endnotes)\.xml$/);
  const order = (n: string) => (n.startsWith("word/document") ? "" : n);
  if (![...files.keys()].some((n) => !order(n))) throw new Error("Not a Word file");
  for (const name of [...files.keys()].sort((a, b) => order(a).localeCompare(order(b)))) {
    let inText = false;
    let moved = 0; // inside text that was moved elsewhere: it's there too
    readXml(files.get(name), {
      open: (n) => {
        if (n === "moveFrom") moved++;
        inText = n === "t" && !moved;
        if (n === "noBreakHyphen") out.add("-");
        else if (n === "tab") out.add("\t");
        else if (n === "br" || n === "cr") out.add("\n");
      },
      text: (t) => inText && out.add(t),
      close: (n) => {
        if (n === "t") inText = false;
        else if (n === "moveFrom") moved--;
        else if (n === "p") out.add("\n");
        else if (n === "tc") out.add("\t");
      },
    });
  }
}

/** The column of a cell's place: 0 for "A7". */
function column(place: string | undefined): number | undefined {
  const letters = /^[A-Z]{1,3}/.exec(place ?? "")?.[0];
  return letters ? [...letters].reduce((n, l) => n * 26 + l.charCodeAt(0) - 64, 0) - 1 : undefined;
}
/** Empty cells between two others are kept, so each value stays under its heading; not more than this many. */
const GAP = 200;

export function excelText(data: Uint8Array, out: Collected): void {
  const files = unzip(data, /^xl\/(workbook\.xml|_rels\/workbook\.xml\.rels|sharedstrings\.xml|styles\.xml|worksheets\/[^/]+\.xml)$/);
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
    open: (n, a) => n === "Relationship" && paths.set(a.Id ?? "", (a.Target ?? "").toLowerCase().replace(/^\/xl\/|^\.\//, "")),
  });
  const strings = sharedStrings(files.get("xl/sharedstrings.xml"));
  const times = timeStyles(files.get("xl/styles.xml"));
  for (const sheet of sheets) {
    if (out.full) return;
    const path = paths.get(sheet.id) ?? "";
    if (/^(chart|dialog|macro)sheets\//.test(path)) continue;
    const xml = files.get(`xl/${path}`);
    // Never left out without a word.
    if (!xml) throw new Error("A sheet is missing");
    out.add(`Sheet: ${sheet.name}\n`);
    let row: string[] = [];
    let [at, last] = [-1, -1]; // the columns of this cell and of the last one that had something
    let cell: Attributes = {};
    let [value, inValue, formula] = ["", false, false];
    const shown = (): string => {
      if (cell.t === "s") {
        const text = strings[Number(value)];
        if (value && text === undefined) throw new Error("A text is missing");
        return text ?? "";
      }
      if (cell.t === "b") return value === "1" ? "TRUE" : "FALSE";
      if (!value) return formula && cell.t !== "str" ? "[not calculated]" : "";
      const time = !cell.t || cell.t === "n" ? times.get(Number(cell.s || 0)) : undefined;
      return (time && (time === "length" ? duration(Number(value)) : serialDate(Number(value), from1904))) ?? value;
    };
    readXml(xml, {
      open: (n, a) => {
        if (n === "row") [row, at, last] = [[], -1, -1];
        else if (n === "c") [cell, value, formula, at] = [a, "", false, column(a.r) ?? at + 1];
        else if (n === "f") formula = true;
        inValue = n === "v" || n === "t";
      },
      text: (t) => inValue && (value += t),
      close: (n) => {
        if (n === "v" || n === "t") inValue = false;
        else if (n === "c") {
          const text = shown();
          if (!text) return;
          for (let i = 0; i < Math.min(at - last - 1, GAP); i++) row.push("");
          row.push(text);
          last = at;
        } else if (n === "row" && row.length) out.add(`${row.join("\t")}\n`);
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

/** The cell styles that show a number as a date or time, or as a length of time ("30:00" hours). */
function timeStyles(xml?: Uint8Array): Map<number, "date" | "length"> {
  const custom = new Map<number, string>();
  const styles = new Map<number, "date" | "length">();
  let [inCells, index] = [false, 0];
  readXml(xml, {
    open: (n, a) => {
      if (n === "numFmt") custom.set(Number(a.numFmtId), a.formatCode ?? "");
      else if (n === "cellXfs") inCells = true;
      else if (n === "xf" && inCells) {
        const id = Number(a.numFmtId ?? 0);
        const code = (custom.get(id) ?? "").replace(/"[^"]*"|\\./g, "");
        if ((id >= 45 && id <= 47) || /\[(h+|m+|s+)\]|^m+:s/i.test(code)) styles.set(index, "length");
        else if ((id >= 14 && id <= 22) || /[dmyhs]/i.test(code.replace(/\[[^\]]*\]/g, ""))) styles.set(index, "date");
        index++;
      }
    },
    close: (n) => {
      if (n === "cellXfs") inCells = false;
    },
  });
  return styles;
}

/** A part of days as hours and minutes: "30:00". */
function duration(days: number): string | undefined {
  if (!Number.isFinite(days)) return undefined;
  const seconds = Math.round(Math.abs(days) * 86_400);
  const two = (n: number) => String(n).padStart(2, "0");
  const rest = seconds % 60 ? `:${two(seconds % 60)}` : "";
  return `${days < 0 ? "-" : ""}${Math.floor(seconds / 3600)}:${two(Math.floor(seconds / 60) % 60)}${rest}`;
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
