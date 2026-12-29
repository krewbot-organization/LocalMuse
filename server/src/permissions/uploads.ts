// curl and wget sending data (security audit 2026-12-03, #35): their arguments read the way curl and wget read them
// (short flags letter by letter, a value attached or not, as vault/plain-send.ts does), not by glob, so `--json @f`,
// `-Ff=@f`, `-T../f` and `--method=POST --body-file=f` ask like `-d @f`. A speed bump, not a boundary: GET query checks are separate. Code in another language
// (python3 -c, node -e) is outside this check (permissions.md).

import { getDomain, parse } from "tldts";

/** curl's short options that take a value (the rest of a cluster, or the next word). */
const CURL_SHORT_VALUE = new Set("AbcCdDeEFHKmoPQrtTuUwxXyYz");
/** curl options that send a body, a form or a file, set the method, or read options or data from elsewhere. */
const CURL_SENDS = new Set("dFTXK");
const CURL_LONG_SENDS =
  /^--(data(-ascii|-binary|-raw|-urlencode)?|json|form(-string)?|upload-file|request|config|url-query|variable|expand-.*)$/;
/** wget's options that do (getopt takes any unambiguous start of a long name: --post-f is --post-file). */
const WGET_LONG_SENDS = ["post-data", "post-file", "body-data", "body-file", "method", "execute", "config"];
/** wget's short options that take a value; -e runs a .wgetrc command (post_file = …). */
const WGET_SHORT_VALUE = new Set("aABDeiIloOPQRtTUwX");

/** Whether a simple command (words joined by single spaces) is curl or wget sending data. */
export function sendsData(command: string): boolean {
  const [program, ...args] = command.split(" ");
  const name = program?.split("/").pop();
  if (name === "curl") return curlSends(args);
  if (name === "wget") return wgetSends(args);
  return false;
}

function curlSends(args: string[]): boolean {
  let value = false; // the next word is an option's value
  for (const w of args) {
    // A value read from a file (`-H @f`, `--url-query @f`), however it's given.
    if (w.startsWith("@")) return true;
    if (value || !w.startsWith("-") || w === "-") {
      value = false;
      continue;
    }
    if (w === "--") break;
    if (w.startsWith("--")) {
      if (CURL_LONG_SENDS.test(w)) return true;
      continue; // shortcut: a long option's value is read as a word of its own; an "@" there asks anyway
    }
    for (let i = 1; i < w.length; i++) {
      const letter = w[i]!;
      if (CURL_SENDS.has(letter)) return true;
      if (CURL_SHORT_VALUE.has(letter)) {
        if (w[i + 1] === "@") return true;
        value = i === w.length - 1;
        break;
      }
    }
  }
  return false;
}

function wgetSends(args: string[]): boolean {
  for (const w of args) {
    if (w === "--") break;
    if (w.startsWith("--")) {
      const name = w.slice(2).split("=")[0]!;
      if (name.length >= 2 && WGET_LONG_SENDS.some((o) => o.startsWith(name))) return true;
    } else if (w.startsWith("-"))
      for (const letter of w.slice(1)) {
        if (letter === "e") return true;
        if (WGET_SHORT_VALUE.has(letter)) break;
      }
  }
  return false;
}

/**
 * The links a curl or wget command opens: its words with a web scheme, or shaped like a host (curl adds http://).
 * An option's value can read as one too (`-o out.html`); it then has no query or long path, so it carries no data.
 */
export function fetchedUrls(command: string): URL[] {
  const [program, ...args] = command.split(" ");
  const name = program?.split("/").pop();
  if (name !== "curl" && name !== "wget") return [];
  return args.flatMap((w) => {
    try {
      const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(w) ? w : `http://${w}`);
      return /^(https?|ftps?):$/.test(u.protocol) && u.hostname.includes(".") ? [u] : [];
    } catch {
      return [];
    }
  });
}

/** A fixed list of literal domains in a read-only loop can be checked as individual GETs.
 * Never evaluate shell text. Unknown loop bodies and computed values keep the ordinary review path. */
export function literalReads(command: string): URL[] | undefined {
  if (!command.includes("for ")) return;
  const [header, ...body] = command.trim().split(/;\s*/);
  const loop = /^(?:cd [\w./-]+ && )?for ([a-zA-Z_]\w*) in ([\w.-]+(?: [\w.-]+){0,63})$/.exec(header!);
  if (!loop || body.pop() !== "done" || !body[0]?.startsWith("do ")) return;
  body[0] = body[0].slice(3);
  const variable = "$" + loop[1];
  const reads = body.filter((line) => !/^echo(?: "[ =:A-Za-z0-9._-]*")?$/.test(line.replace(variable, "")));
  if (reads.length !== 1) return;
  const template = /^curl(?: -[fsSL]+)? "(https?:\/\/[\w.:-]+\/[\w./-]*\?[\w.=&%$-]+)"(?: \| head -c \d+)?$/.exec(reads[0]!)?.[1];
  if (!template || template.match(/\$\w+/g)?.join() !== variable || !URL.canParse(template)) return;
  return loop[2]!.split(" ").map((value) => new URL(template.replace(variable, value)));
}

/** A query value too small to hold anything of the person's: a flag or a page number (`rules=1`, `lang=en`, `p=true`). */
const TINY_VALUE = /^([a-z0-9]{0,3}|true|false|yes|no|on|off)$/i;

/**
 * Whether a link carries data out: a query with a value bigger than a flag (`?d=…`), or a path long enough to hold
 * some (over 100 characters; an article's path is shorter). shortcut: data split over many short links, or put in
 * the host name, goes without a card; a speed bump like the upload card.
 */
export const carriesData = (u: URL) => [...u.searchParams.values()].some((v) => !TINY_VALUE.test(v)) || u.pathname.length > 100;

/** The same, for a run nobody follows: any query, fragment or user name a link holds, however small its parts. */
export const carriesAnything = (u: URL) => !!(u.search || u.hash || u.username || u.password) || u.pathname.length > 100;

/**
 * The links a text shows, as `sameLink` matches them: whole ones, and a page's own (`/path?query`, `href="…"`).
 * Opening one sends nothing of the person's: its data came with what was read.
 */
export function linksIn(text: string): string[] {
  const t = text.replaceAll("&amp;", "&");
  return [...t.matchAll(/https?:\/\/[^\s"'<>()[\]]+/gi), ...t.matchAll(/(?<=["'(\s])\/[^\s"'<>()[\]]*\?[^\s"'<>()[\]]+/g)].map((m) => m[0]);
}

/** A host's site: "pay.bank.co.uk" is bank.co.uk. */
export const siteName = (host: string) => getDomain(host, { allowPrivateDomains: true }) ?? host;

/**
 * The sites a text names, with or without "https://" ("bank.com/login" too). `address`: only as part of an email address;
 * `bare`: by name alone, with nothing to open.
 */
export function sitesIn(text: string): Array<{ site: string; url: URL; bare: boolean; address: boolean }> {
  const t = text.replaceAll("&amp;", "&");
  const found = t.matchAll(
    /(https?:\/\/)?(?:(?<=\/\/)[^\s"'<>()[\]]+|(?:[\p{L}\p{N}-]+\.)+[\p{L}\p{N}-]{2,}(?::\d+)?(?:[/?#][^\s"'<>()[\]]*)?)/giu,
  );
  return [...found].flatMap((m) => {
    const [whole, scheme] = m;
    const address = !scheme && t[m.index - 1] === "@";
    const at = `${scheme ? "" : "https://"}${whole.replace(/[.,;:!?*_]+$/, "")}`;
    if (!URL.canParse(at)) return [];
    const url = new URL(at);
    // Without a scheme or an "@", "offers.pdf" and "3.5" aren't sites.
    const bare = !scheme && !/[/?#:]/.test(whole);
    if (!scheme && !address && (!parse(url.hostname).isIcann || (bare && /\.(?:zip|mov|md|py|sh)$/i.test(url.hostname)))) return [];
    return [{ site: siteName(url.hostname), url, bare: bare && !/^www\./i.test(whole), address }];
  });
}

/**
 * The address a whole value is, however it's written: without a scheme, encoded, with backslashes, spaces or brackets.
 * Undefined for an email address, a name, a file or a sentence.
 */
export function addressIn(value: string): URL | undefined {
  const tidy = (s: string) =>
    s
      .trim()
      .replace(/[\t\r\n]/g, "")
      .replaceAll("\\", "/")
      .replace(/[。．｡]/g, ".");
  let decoded = value;
  try {
    decoded = decodeURIComponent(value);
  } catch {
    // Not encoded: as it is.
  }
  for (const v of [tidy(value), tidy(decoded)]) {
    if (/^https?:/i.test(v)) {
      if (URL.canParse(v)) return new URL(v);
      continue;
    }
    const at = `https://${v.replace(/^\/\//, "")}`;
    if (/\s/.test(v) || /^[^/?#]+@[^/?#]+$/.test(v) || !URL.canParse(at)) continue;
    const url = new URL(at);
    if (/^(?:[^/?#]*@)?\d+(?:\.\d+){3}(?![\d.])/.test(v) || (url.hostname.includes(".") && parse(url.hostname).isIcann)) return url;
  }
  return undefined;
}

/** Whether a link is one of `seen` (linksIn): the whole link, or its path and query as a page's own link. */
export const sameLink = (u: URL, seen: ReadonlySet<string>) => seen.has(u.href) || seen.has(u.pathname + u.search);
