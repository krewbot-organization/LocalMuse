// A plain curl (security review 2026-11-25, three adversarial passes): the only command a vault secret goes out in
// without a card. The command is read the way the shell reads it (quotes, escapes, line continuations), its
// flags are checked letter by letter, and what runs is rebuilt from those same words, each one quoted, with
// the system's own program: nothing the shell would expand, and nothing on PATH the agent could have put there.
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { PLACEHOLDER } from "./vault.ts";

/** The command's words as the shell passes them, or undefined when it has more than quoting in it. */
export function shellWords(command: string): string[] | undefined {
  const words: string[] = [];
  let cur = "";
  let inWord = false;
  let quote: "'" | '"' | undefined;
  const sticky = new RegExp(PLACEHOLDER.source, "iy");
  for (let i = 0; i < command.length; i++) {
    const c = command[i]!;
    // A placeholder is filled in later, inside its word: kept as written, quoted or not.
    sticky.lastIndex = i;
    const ph = c === "{" ? sticky.exec(command) : null;
    if (ph) {
      cur += ph[0];
      inWord = true;
      i += ph[0].length - 1;
      continue;
    }
    if (quote === "'") {
      if (c === "'") quote = undefined;
      else cur += c;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = undefined;
      else if (c === "$" || c === "`") return undefined;
      else if (c === "\\") {
        const n = command[i + 1];
        if (n === "\n") i++;
        else if (n === "\r" && command[i + 2] === "\n") i += 2;
        else if (n === '"' || n === "\\") {
          cur += n;
          i++;
        } else cur += c;
      } else cur += c;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      inWord = true;
      continue;
    }
    if (c === "\\") {
      const n = command[i + 1];
      if (n === "\n") i++;
      else if (n === "\r" && command[i + 2] === "\n") i += 2;
      else if (n === undefined) return undefined;
      else {
        cur += n;
        inWord = true;
        i++;
      }
      continue;
    }
    if (c === " " || c === "\t") {
      if (inWord) words.push(cur);
      cur = "";
      inWord = false;
      continue;
    }
    // Lists, pipes, redirects, expansions, subshells, a new command on a new line; a comment.
    if (/[;|&$`<>(){}\n\r]/.test(c) || (c === "#" && !inWord)) return undefined;
    // ~ at a word's start: only ~/, which is filled in here; ~user isn't.
    if (c === "~" && !inWord) {
      const n = command[i + 1];
      if (n !== undefined && n !== "/" && n !== " " && n !== "\t") return undefined;
      cur += homedir();
      inWord = true;
      continue;
    }
    cur += c;
    inWord = true;
  }
  if (quote) return undefined;
  if (inWord) words.push(cur);
  return words;
}

// The options a plain send may use: a short list of what an API call needs (three adversarial passes found a
// leak in each wider one: a config or proxy, the request written out, the secret in a file name or an
// attribute, a library loaded). Anything else makes it not plain, and it asks. wget isn't one: macOS has
// none, and it names its file after the URL.
const FLAGS = new Set(
  "silent show-error fail fail-with-body location include head get insecure compressed http1.1 http2 ipv4 ipv6 no-progress-meter verbose create-dirs".split(
    " ",
  ),
);
/** Options with a value. Their value may hold a secret, except where it's a file name. */
const VALUES = new Set(
  "header data data-raw data-binary data-urlencode json request user user-agent referer output max-time connect-timeout retry retry-delay url-query write-out url form form-string upload-file dump-header oauth2-bearer".split(
    " ",
  ),
);
// -v writes the request's headers (a Basic header is the secret in base64): with a secret in it, a send isn't
// plain and asks (security audit 2026-12-03, #12). --trace and --trace-ascii aren't listed at all.
const FILE_VALUES = new Set(["output", "upload-file", "dump-header"]);
const SHORT = new Set("sSfLiIkG46v");
const SHORT_VALUE = new Set("HdXuoAemwFTD");
const LONG_OF: Record<string, string> = {
  H: "header",
  d: "data",
  X: "request",
  u: "user",
  o: "output",
  A: "user-agent",
  e: "referer",
  m: "max-time",
  w: "write-out",
  F: "form",
  T: "upload-file",
  D: "dump-header",
};
/** What -w may print: the reply's own numbers, never the URL (with the secret in it) or a file. */
const WRITE_OUT_VARS = new Set([
  "http_code",
  "response_code",
  "size_download",
  "size_upload",
  "time_total",
  "content_type",
  "num_redirects",
]);

/** The system's own curl: on PATH the agent could have put another one first. */
export const SYSTEM_BIN = "/usr/bin";

export interface PlainSend {
  program: "curl";
  /** Every word after the program. */
  args: string[];
  /** The words that are where the request goes (not flags or their values). */
  targets: string[];
  /** -k / --insecure: TLS without checking the certificate. */
  insecure: boolean;
}

const HAS_PLACEHOLDER = () => new RegExp(PLACEHOLDER.source, "i");

/** The command as a plain curl, or undefined when it isn't one (then a secret in it asks first). */
export function readPlainSend(command: string, binExists: (path: string) => boolean = existsSync): PlainSend | undefined {
  const words = shellWords(command);
  if (!words?.length) return undefined;
  const first = words[0]!;
  if ((first !== "curl" && first !== `${SYSTEM_BIN}/curl`) || !binExists(`${SYSTEM_BIN}/curl`)) return undefined;
  const args = words.slice(1);
  // A new line inside a quoted word goes out as is: another header line (a second Host), another request line.
  if (args.some((w) => /[\r\n]/.test(w))) return undefined;
  const targets: string[] = [];
  // A secret curl keeps on a redirect to another host: anywhere but -u and an Authorization or Cookie header,
  // which curl drops there (since 7.83).
  let carried = false;
  let redirects = false;
  let verbose = false;
  let insecure = false;
  let pending: string | undefined; // the option whose value is the next word
  const valueOf = (short: string, v: string): boolean => {
    const option = LONG_OF[short] ?? short;
    const secret = HAS_PLACEHOLDER().test(v);
    // A file name never holds a secret: the next command (no placeholder, nothing masked) would list it.
    if (FILE_VALUES.has(option) && secret) return false;
    // Another host's name for the same address, or headers from a file that could hold one.
    if (option === "header" && (/^\s*host\s*:/i.test(v) || v.startsWith("@"))) return false;
    if (option === "request" && !/^[A-Z]+$/.test(v)) return false;
    if (option === "write-out" && !writeOutOk(v)) return false;
    const auth = option === "user" || option === "oauth2-bearer" || (option === "header" && /^\s*(authorization|cookie)\s*:/i.test(v));
    if (!auth && secret) carried = true;
    return true;
  };
  let ended = false;
  for (const w of args) {
    if (pending !== undefined) {
      // --url's value is where the request goes (the shape API docs generate: --request GET --url …).
      if (pending === "url") {
        targets.push(w);
        if (HAS_PLACEHOLDER().test(w)) carried = true;
      } else if (!valueOf(pending, w)) return undefined;
      pending = undefined;
      continue;
    }
    if (ended || !w.startsWith("-") || w === "-") {
      targets.push(w);
      if (HAS_PLACEHOLDER().test(w)) carried = true;
      continue;
    }
    if (w === "--") {
      ended = true;
      continue;
    }
    if (w.startsWith("--")) {
      // curl has no --name=value.
      const name = w.slice(2);
      if (FLAGS.has(name)) {
        if (name === "location") redirects = true;
        if (name === "verbose") verbose = true;
        if (name === "insecure") insecure = true;
        continue;
      }
      if (!VALUES.has(name)) return undefined;
      pending = name;
      continue;
    }
    // A cluster of short flags (-sSL, -4K conf): each letter until one that takes a value.
    for (let i = 1; i < w.length; i++) {
      const letter = w[i]!;
      if (SHORT_VALUE.has(letter)) {
        if (i === w.length - 1) pending = letter;
        else if (!valueOf(letter, w.slice(i + 1))) return undefined;
        break;
      }
      if (!SHORT.has(letter)) return undefined;
      if (letter === "L") redirects = true;
      if (letter === "v") verbose = true;
      if (letter === "k") insecure = true;
    }
  }
  if (pending !== undefined) return undefined;
  if (redirects && carried) return undefined;
  if (verbose && args.some((w) => HAS_PLACEHOLDER().test(w))) return undefined;
  return { program: "curl", args, targets, insecure };
}

/** A -w format with only the reply's own numbers: no %{url}, %{json}, %output{file}, @file or %header{…}. */
function writeOutOk(v: string): boolean {
  if (v.startsWith("@")) return false;
  const vars = [...v.matchAll(/%(\w*)\{([^}]*)\}/g)];
  if (vars.some((m) => m[1] !== "" || !WRITE_OUT_VARS.has(m[2]!))) return false;
  return !v
    .replace(/%\{[^}]*\}/g, "")
    .replace(/%%/g, "")
    .includes("%");
}

/** A URL's host, read from where its authority starts (the userinfo can't hold /, ?, # or a backslash). */
const URL_HOST = /\b[a-z][a-z0-9+.-]*:\/\/(?:[^\s/?#@\\'"]*@)?(\[[^\]\s]+\]|[^\s/:?#@\\'"]+)/gi;

/**
 * Where a plain send goes: the host of every URL in it, or undefined when that can't be told. Every word that
 * isn't a flag or a flag's value is a URL to curl, even one with no scheme (`evil.com/x://site.com`
 * goes to evil.com), so each must start with http:// or https://, and its host is read from there. URLs in
 * the other words (a Referer, a body) count too.
 */
export function plainSendHosts(send: PlainSend): string[] | undefined {
  const own = /^https?:\/\/(?:[^\s/?#@\\]*@)?(\[[^\]\s]+\]|[^\s/:?#@\\]+)(?=[:/?#]|$)/i;
  if (!send.targets.length) return undefined;
  const hosts: string[] = [];
  for (const t of send.targets) {
    const authority = t.replace(/^https?:\/\//i, "").split(/[/?#]/)[0]!;
    const m = own.exec(t);
    if (!m || authority.includes("\\")) return undefined;
    hosts.push(m[1]!);
  }
  for (const w of send.args) for (const m of w.matchAll(URL_HOST)) hosts.push(m[1]!);
  return [...new Set(hosts.map((h) => h.toLowerCase().replace(/\.$/, "")))];
}

/**
 * The sites a plain send reaches without checked encryption (security audit 2026-12-03, #41): each http://
 * target, and every target with -k, as scheme://host:port. Empty when all of it goes over checked https.
 */
export function unencryptedSites(send: PlainSend): string[] {
  const sites = send.targets.flatMap((t) => {
    const m = /^(https?):\/\/(?:[^\s/?#@\\]*@)?(\[[^\]\s]+\]|[^\s/:?#@\\]+)(?::(\d+))?/i.exec(t);
    if (!m) return [];
    const scheme = m[1]!.toLowerCase();
    if (scheme === "https" && !send.insecure) return [];
    return [`${scheme}://${m[2]!.toLowerCase().replace(/\.$/, "")}:${m[3] ?? (scheme === "https" ? "443" : "80")}`];
  });
  return [...new Set(sites)];
}

/**
 * The command to run for a plain send: the system's program, and every word single-quoted, with `fill` giving each placeholder's
 * replacement as shell text.
 */
export function plainCommand(send: PlainSend, fill: (name: string, field: string | undefined) => string): string {
  const quote = (s: string) => (s ? `'${s.replace(/'/g, `'\\''`)}'` : "");
  const word = (w: string) => {
    let out = "";
    let last = 0;
    for (const m of w.matchAll(new RegExp(PLACEHOLDER.source, "gi"))) {
      out += quote(w.slice(last, m.index)) + fill(m[1]!, m[2]);
      last = m.index! + m[0].length;
    }
    out += quote(w.slice(last));
    return out || "''";
  };
  // No config file (-q has to come first), no URL globbing.
  const head = [`${SYSTEM_BIN}/curl`, "-q", "--globoff"];
  return [...head, ...send.args.map(word)].join(" ");
}
