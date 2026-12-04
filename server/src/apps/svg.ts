// A strict SVG allowlist for third-party logos (design §15, I7). The file is parsed, every element and
// attribute must be on the lists below with a value of the expected shape, and the result is written out
// again from the parse, so what gets rendered is exactly what was checked. Anything else rejects the whole
// file: nothing is repaired.

/** The largest canvas a logo may declare, in px, either side. */
export const MAX_SVG_SIDE = 4096;
const MAX_DEPTH = 24;
const MAX_ELEMENTS = 4000;
const MAX_USES = 50;
/** Elements drawn once `<use>`, clip paths and masks are expanded. */
const MAX_EXPANDED = 5000;

const SVG_NS = "http://www.w3.org/2000/svg";
const XLINK_NS = "http://www.w3.org/1999/xlink";

const ELEMENTS = new Set([
  "svg",
  "g",
  "path",
  "rect",
  "circle",
  "ellipse",
  "line",
  "polyline",
  "polygon",
  "defs",
  "linearGradient",
  "radialGradient",
  "stop",
  "clipPath",
  "mask",
  "title",
  "desc",
  "use",
]);
/** Elements whose text is kept; elsewhere only whitespace may appear between tags. */
const TEXT_ELEMENTS = new Set(["title", "desc"]);
/** Elements a local href may appear on. */
const HREF_ELEMENTS = new Set(["use", "linearGradient", "radialGradient"]);

// Each shape below matches a string one way only: an ambiguous one (`\d+\.?\d*`) backtracks quadratically.
const NUM = String.raw`[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?`;
const ID = String.raw`[A-Za-z_][\w.-]*`;
const LOCAL_URL = String.raw`url\(\s*#${ID}\s*\)`;
const COLOR = String.raw`(?:none|currentColor|transparent|#[0-9a-fA-F]{3,8}|[a-zA-Z]+|(?:rgb|rgba|hsl|hsla)\([\d.,%\s/+-]*\))`;

const re = (s: string) => new RegExp(`^(?:${s})$`);
const length = re(`${NUM}(?:px|pt|pc|mm|cm|in|em|ex|%)?`);
const number = re(NUM);
const numberList = re(String.raw`[\d\s,.eE+-]*`);
const pathData = re(String.raw`[MmZzLlHhVvCcSsQqTtAa\d\s,.eE+-]*`);
const transform = re(String.raw`\s*(?:(?:matrix|translate|scale|rotate|skewX|skewY)\s*\([\d\s,.eE+-]*\)[\s,]*)*`);
const paint = re(`\\s*(?:${COLOR}|${LOCAL_URL}(?:\\s+${COLOR})?)\\s*`);
const color = re(`\\s*${COLOR}\\s*`);
const reference = re(`\\s*(?:none|${LOCAL_URL})\\s*`);
const keyword = re(String.raw`[A-Za-z][A-Za-z -]*`);
const opacity = re(`${NUM}%?`);
const dashArray = re(String.raw`none|[\d\s,.eE+%px-]*`);
/** The shapes whose values can be long (paths, point lists, transforms); any other value is at most this long. */
const LONG = new Set([pathData, numberList, transform, dashArray]);
const MAX_VALUE = 128;
const valid = (rule: RegExp | undefined, value: string) => !!rule && (value.length <= MAX_VALUE || LONG.has(rule)) && rule.test(value);

/** Presentation attributes: allowed on every element and inside `style`. */
const PRESENTATION: Record<string, RegExp> = {
  fill: paint,
  "fill-opacity": opacity,
  "fill-rule": keyword,
  stroke: paint,
  "stroke-width": length,
  "stroke-opacity": opacity,
  "stroke-linecap": keyword,
  "stroke-linejoin": keyword,
  "stroke-miterlimit": number,
  "stroke-dasharray": dashArray,
  "stroke-dashoffset": length,
  opacity,
  "clip-path": reference,
  "clip-rule": keyword,
  mask: reference,
  color,
  "stop-color": color,
  "stop-opacity": opacity,
  display: keyword,
  visibility: keyword,
  overflow: keyword,
  "shape-rendering": keyword,
  // Seen in vendors' logos (Composio's, 2026-11-15); both only change how what's there is drawn.
  "vector-effect": keyword,
  "mask-type": keyword,
};

const ATTRIBUTES: Record<string, RegExp> = {
  ...PRESENTATION,
  id: re(ID),
  transform,
  gradientTransform: transform,
  x: length,
  y: length,
  width: length,
  height: length,
  rx: length,
  ry: length,
  cx: length,
  cy: length,
  r: length,
  fx: length,
  fy: length,
  fr: length,
  x1: length,
  y1: length,
  x2: length,
  y2: length,
  d: pathData,
  points: numberList,
  offset: opacity,
  pathLength: number,
  gradientUnits: keyword,
  spreadMethod: keyword,
  clipPathUnits: keyword,
  maskUnits: keyword,
  maskContentUnits: keyword,
};

/** Only on the root `<svg>`. */
const ROOT_ATTRIBUTES: Record<string, RegExp> = {
  xmlns: re(SVG_NS.replace(/[./]/g, "\\$&")),
  "xmlns:xlink": re(XLINK_NS.replace(/[./]/g, "\\$&")),
  // The SVG namespace under a prefix of its own (editors write it; no element uses the prefix here).
  "xmlns:svg": re(SVG_NS.replace(/[./]/g, "\\$&")),
  viewBox: numberList,
  preserveAspectRatio: keyword,
  version: number,
  "xml:space": re("default|preserve"),
};
const HREF = re(`#${ID}`);
const SVG_DOCTYPES = [
  '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">',
  '<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.0//EN" "http://www.w3.org/TR/2001/REC-SVG-20010904/DTD/svg10.dtd">',
];

interface Node {
  name: string;
  attrs: Map<string, string>;
  children: Node[];
  text: string;
}

export interface CleanSvg {
  /** The checked document, written out again. */
  svg: string;
  /** Its declared size in px. */
  width: number;
  height: number;
}

/** The SVG in these bytes when it passes the allowlist; undefined otherwise. */
export function cleanSvg(data: Uint8Array): CleanSvg | undefined {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(data);
  } catch {
    return undefined;
  }
  let root: Node;
  try {
    root = parse(text);
  } catch {
    return undefined;
  }
  if (!check(root)) return undefined;
  const size = canvas(root);
  if (!size) return undefined;
  return { svg: serialize(root, true), ...size };
}

class Reject extends Error {}

function fail(): never {
  throw new Reject();
}

/** A deliberately small XML parser: elements, attributes, text, comments, an XML declaration. Nothing else. */
function parse(text: string): Node {
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0;
  const skipMisc = () => {
    for (;;) {
      while (i < text.length && /\s/.test(text[i]!)) i++;
      if (text.startsWith("<!--", i)) {
        const end = text.indexOf("-->", i + 4);
        if (end < 0) fail();
        i = end + 3;
      } else return;
    }
  };
  // The XML declaration, only at the very start, only UTF-8.
  if (text.startsWith("<?xml", i)) {
    const end = text.indexOf("?>", i);
    if (end < 0) fail();
    const decl = text.slice(i + 5, end);
    if (!/^(\s+(version|encoding|standalone)\s*=\s*("[^"]*"|'[^']*'))*\s*$/.test(decl)) fail();
    const enc = decl.match(/encoding\s*=\s*["']([^"']*)["']/);
    if (enc && !/^utf-?8$/i.test(enc[1]!)) fail();
    i = end + 2;
  }
  skipMisc();
  // The standard SVG doctypes only, word for word: they declare no entities, and nothing fetches the DTD.
  // Any other DOCTYPE (an internal subset could define entities) rejects below. Not written back out.
  for (const doctype of SVG_DOCTYPES) {
    if (text.startsWith(doctype, i)) {
      i += doctype.length;
      skipMisc();
      break;
    }
  }
  const stack: Node[] = [];
  let root: Node | undefined;
  let elements = 0;
  while (i < text.length) {
    const top = stack.at(-1);
    if (!top) {
      if (root) {
        skipMisc();
        if (i < text.length) fail();
        break;
      }
    }
    if (text[i] !== "<") {
      if (!top) fail();
      const end = text.indexOf("<", i);
      if (end < 0) fail();
      const chunk = decode(text.slice(i, end));
      if (TEXT_ELEMENTS.has(top.name)) top.text += chunk;
      else if (!/^\s*$/.test(chunk)) fail();
      i = end;
      continue;
    }
    if (text.startsWith("<!--", i)) {
      const end = text.indexOf("-->", i + 4);
      if (end < 0) fail();
      i = end + 3;
      continue;
    }
    // DOCTYPE, CDATA, processing instructions: never.
    if (text[i + 1] === "!" || text[i + 1] === "?") fail();
    if (text[i + 1] === "/") {
      const m = /^<\/([A-Za-z][A-Za-z0-9]*)\s*>/.exec(text.slice(i, i + 64));
      if (!m || !top || m[1] !== top.name) fail();
      stack.pop();
      i += m[0].length;
      continue;
    }
    const nameMatch = /^<([A-Za-z][A-Za-z0-9]*)(?=[\s/>])/.exec(text.slice(i, i + 64));
    if (!nameMatch) fail(); // includes namespaced names such as svg:script
    const node: Node = { name: nameMatch[1]!, attrs: new Map(), children: [], text: "" };
    if (++elements > MAX_ELEMENTS || stack.length >= MAX_DEPTH) fail();
    if (!top && node.name !== "svg") fail();
    if (top && node.name === "svg") fail();
    i += nameMatch[0].length;
    const attrRe = /\s+([A-Za-z_][\w.-]*(?::[A-Za-z_][\w.-]*)?)\s*=\s*(?:"([^"<]*)"|'([^'<]*)')/y;
    for (;;) {
      attrRe.lastIndex = i;
      const a = attrRe.exec(text);
      if (!a) break;
      if (node.attrs.has(a[1]!)) fail();
      node.attrs.set(a[1]!, decode(a[2] ?? a[3]!));
      i = attrRe.lastIndex;
    }
    const close = /^\s*(\/?)>/.exec(text.slice(i, i + 64));
    if (!close) fail();
    i += close[0].length;
    if (top) top.children.push(node);
    else root = node;
    if (!close[1]) stack.push(node);
  }
  if (!root || stack.length) fail();
  return root;
}

/** Text with the five XML entities and character references decoded; any other `&` rejects. */
function decode(s: string): string {
  const out = s.replace(/&(?:#(\d{1,7})|#x([0-9a-fA-F]{1,6})|(amp|lt|gt|quot|apos));|&/g, (all, dec, hex, named) => {
    if (named) return { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" }[named as "amp"];
    if (!dec && !hex) fail();
    const cp = dec ? Number(dec) : parseInt(hex, 16);
    if (cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) fail();
    return String.fromCodePoint(cp);
  });
  // Control characters (other than tab and newlines) never belong in a logo.
  for (const ch of out) {
    const c = ch.codePointAt(0)!;
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f) fail();
  }
  return out;
}

function check(root: Node): boolean {
  const ids = new Map<string, Node>();
  let uses = 0;
  const visit = (node: Node, isRoot: boolean): boolean => {
    if (!ELEMENTS.has(node.name)) return false;
    if (node.name === "use" && ++uses > MAX_USES) return false;
    for (const [name, value] of node.attrs) {
      if (name === "href" || name === "xlink:href") {
        if (!HREF_ELEMENTS.has(node.name) || !HREF.test(value)) return false;
      } else if (name === "style") {
        if (!checkStyle(value)) return false;
      } else {
        const rule = ATTRIBUTES[name] ?? (isRoot ? ROOT_ATTRIBUTES[name] : undefined);
        if (!valid(rule, value)) return false;
      }
    }
    const id = node.attrs.get("id");
    if (id !== undefined) {
      if (ids.has(id)) return false;
      ids.set(id, node);
    }
    return node.children.every((c) => visit(c, false));
  };
  if (!visit(root, true)) return false;

  // What's drawn once `<use>`, clip paths and masks are expanded: bounded, and without cycles.
  const sizes = new Map<Node, number>();
  const visiting = new Set<Node>();
  const expanded = (node: Node): number => {
    const known = sizes.get(node);
    if (known !== undefined) return known;
    if (visiting.has(node)) return Infinity;
    visiting.add(node);
    let n = 1;
    for (const c of node.children) n += expanded(c);
    const refs = [node.attrs.get("href") ?? node.attrs.get("xlink:href")];
    for (const attr of ["clip-path", "mask"]) refs.push(node.attrs.get(attr)?.match(/#([\w.-]+)/)?.[0]);
    for (const ref of refs) {
      const target = ref && node.name !== "linearGradient" && node.name !== "radialGradient" ? ids.get(ref.slice(1)) : undefined;
      if (target) n += expanded(target);
    }
    for (const ref of styleRefs(node)) {
      const target = ids.get(ref);
      if (target) n += expanded(target);
    }
    visiting.delete(node);
    const capped = Math.min(n, MAX_EXPANDED + 1);
    sizes.set(node, capped);
    return capped;
  };
  return expanded(root) <= MAX_EXPANDED;
}

function styleDeclarations(style: string): Array<[string, string]> | undefined {
  // No comments, escapes, at-rules, quotes or priorities: plain `property: value` pairs only.
  if (/\/\*|\\|@|["'!<>{}]/.test(style)) return undefined;
  const out: Array<[string, string]> = [];
  for (const part of style.split(";")) {
    if (/^\s*$/.test(part)) continue;
    const colon = part.indexOf(":");
    const prop = part.slice(0, colon).trim();
    if (colon < 0 || !/^[a-z-]+$/.test(prop)) return undefined;
    out.push([prop, part.slice(colon + 1).trim()]);
  }
  return out;
}

function checkStyle(style: string): boolean {
  const decls = styleDeclarations(style);
  return !!decls && decls.every(([prop, value]) => valid(PRESENTATION[prop], value));
}

function styleRefs(node: Node): string[] {
  const decls = styleDeclarations(node.attrs.get("style") ?? "") ?? [];
  return decls.filter(([p]) => p === "clip-path" || p === "mask").flatMap(([, v]) => v.match(/#([\w.-]+)/)?.[1] ?? []);
}

const UNIT_PX: Record<string, number> = { "": 1, px: 1, pt: 4 / 3, pc: 16, mm: 96 / 25.4, cm: 96 / 2.54, in: 96, em: 16, ex: 8 };

/** The root's size in px, or undefined when it's empty or larger than MAX_SVG_SIDE. */
function canvas(root: Node): { width: number; height: number } | undefined {
  let vbW: number | undefined;
  let vbH: number | undefined;
  const vb = root.attrs.get("viewBox");
  if (vb !== undefined) {
    const parts = vb
      .trim()
      .split(/[\s,]+/)
      .map(Number);
    if (parts.length !== 4 || parts.some((p) => !Number.isFinite(p))) return undefined;
    [vbW, vbH] = [parts[2]!, parts[3]!];
    if (!(vbW > 0 && vbH > 0) || vbW > MAX_SVG_SIDE || vbH > MAX_SVG_SIDE) return undefined;
    if (Math.abs(parts[0]!) > 1e6 || Math.abs(parts[1]!) > 1e6) return undefined;
  }
  const side = (attr: string, fallback: number | undefined): number | undefined => {
    const v = root.attrs.get(attr);
    if (v === undefined || v.trim().endsWith("%")) return fallback ?? 100;
    const m = /^\s*([^a-z]+)([a-z]*)\s*$/.exec(v);
    const factor = m ? UNIT_PX[m[2]!] : undefined;
    return factor === undefined ? undefined : Number(m![1]) * factor;
  };
  const width = side("width", vbW);
  const height = side("height", vbH);
  if (width === undefined || height === undefined) return undefined;
  if (!(width > 0 && height > 0) || width > MAX_SVG_SIDE || height > MAX_SVG_SIDE) return undefined;
  return { width, height };
}

function escape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function serialize(node: Node, isRoot = false): string {
  const attrs = [...node.attrs].filter(([name]) => !isRoot || (name !== "xmlns" && name !== "xmlns:xlink"));
  if (isRoot) attrs.unshift(["xmlns", SVG_NS], ["xmlns:xlink", XLINK_NS]);
  const open = `<${node.name}${attrs.map(([k, v]) => ` ${k}="${escape(v)}"`).join("")}`;
  const inner = escape(node.text) + node.children.map((c) => serialize(c)).join("");
  return inner ? `${open}>${inner}</${node.name}>` : `${open}/>`;
}
