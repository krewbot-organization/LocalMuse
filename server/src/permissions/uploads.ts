// curl and wget sending data (security audit 2026-12-03, #35): their arguments read the way curl and wget read them
// (short flags letter by letter, a value attached or not, as vault/plain-send.ts does), not by glob, so `--json @f`,
// `-Ff=@f`, `-T../f` and `--method=POST --body-file=f` ask like `-d @f`. A speed bump, not a boundary: a GET with the
// data in its URL (except after content from outside, fetchedUrls), and code in another language (python3 -c,
// node -e), still send without a card (permissions.md).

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

/**
 * Whether a link carries data out: any query (`?d=…`), or a path long enough to hold some (over 100 characters;
 * an article's path is shorter). shortcut: data split over many short links, or put in the host name, goes
 * without a card; a speed bump like the upload card.
 */
export const carriesData = (u: URL) => u.search !== "" || u.pathname.length > 100;
