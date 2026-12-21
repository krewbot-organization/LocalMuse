import sax from "sax";

/** HTML's named characters ("auml"). */
const NAMED = (sax as unknown as { ENTITIES: Record<string, string> }).ENTITIES;
const BREAKS = new Set(["div", "tr", "li", "h1", "h2", "h3", "h4", "h5", "h6", "table", "ul", "ol", "blockquote", "pre"]);

function decode(text: string): string {
  return text.replace(/&(?:#x([0-9a-f]{1,6})|#(\d{1,7})|([a-z][a-z0-9]{1,8}));/gi, (all, hex?: string, dec?: string, name?: string) => {
    if (name) return Object.hasOwn(NAMED, name) ? (name === "nbsp" ? " " : NAMED[name]!) : all;
    const code = hex ? parseInt(hex, 16) : Number(dec);
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : all;
  });
}

/**
 * A web page's or an email's HTML as text: table cells apart by tabs, blocks by lines. In one pass, whatever the HTML is:
 * it comes from strangers and also runs in the server, so nothing here may look twice at the same text.
 */
export function stripHtml(html: string): string {
  const low = html.toLowerCase();
  const out: string[] = [];
  let ended = true; // the text so far ends a line
  const add = (s: string) => {
    if (!s) return;
    out.push(s);
    ended = s.endsWith("\n");
  };
  let at = 0;
  while (at < html.length) {
    const tag = html.indexOf("<", at);
    if (tag < 0) break;
    add(decode(html.slice(at, tag)));
    if (html.startsWith("<!--", tag)) {
      const end = html.indexOf("-->", tag + 4);
      if (end < 0) return out.join("");
      at = end + 3;
      continue;
    }
    const name = /^<\/?([a-z][a-z0-9]{0,20})|^<[!?/]/.exec(low.slice(tag, tag + 24));
    if (!name) {
      add("<");
      at = tag + 1;
      continue;
    }
    const end = html.indexOf(">", tag);
    if (end < 0) return out.join("");
    at = end + 1;
    const [closes, what] = [low[tag + 1] === "/", name[1] ?? ""];
    if (!closes && (what === "script" || what === "style")) {
      const close = low.indexOf(`</${what}`, at);
      if (close < 0) return out.join("");
      at = close;
    } else if (what === "br" || (closes && what === "p")) add("\n");
    else if (closes && (what === "td" || what === "th")) add("\t");
    else if (BREAKS.has(what) && !ended) add("\n");
  }
  add(decode(html.slice(at)));
  return out.join("");
}
