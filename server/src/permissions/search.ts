import { maskSecrets } from "../telemetry/mask.ts";

/** The sites a message names (`ups.com`, `https://www.nytimes.com/…`). */
export const namedSites = (text: string) =>
  [...text.toLowerCase().matchAll(/\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}\b/g)].map((m) => m[0]);

// Use the same recognition of structured personal data across both engines.
// A decision is for one specific search. Never repeat private values on the card.
export function privateSearch(query: string, destination = "your search provider") {
  if (
    maskSecrets(query) === query &&
    !/\b(?:passport|ssn|iban|account number|tax id|routing number|passcode|password)\b\s*(?:number|no\.?|is|[:=#])?\s*(?=[a-z\d-]*\d)[a-z\d-]{4,}\b|\b[A-Z]{0,2}\d{7,12}\b/i.test(
      query,
    )
  )
    return;
  return {
    tier: "ask",
    kind: "private-search",
    scope: "",
    reason: "The query may contain private details.",
    action: `Send a query containing potentially private details to ${destination}?`,
  } as const;
}

/** YYYYMMDD, optionally with HHMMSS for an archive timestamp. Reject rollover dates. */
function calendarDate(key: string, value: string) {
  if (key !== "timestamp" && key !== "date") return false;
  const stamp = /^((?:19|20)\d{2})(\d{2})(\d{2})(?:([01]\d|2[0-3])([0-5]\d)([0-5]\d))?$/.exec(value);
  if (!stamp || (key === "date" && stamp[4])) return false;
  const iso = stamp.slice(1, 4).join("-");
  const date = Date.parse(iso);
  return Number.isFinite(date) && new Date(date).toISOString().startsWith(iso);
}

export function privateQuery(url: URL) {
  const fields = [...url.searchParams].filter(([key, value]) => !calendarDate(key, value));
  return (
    privateSearch(fields.map(([key, value]) => key + "=" + value).join(" "), url.hostname) ??
    privateSearch(fields.map(([, value]) => value).join(" "), url.hostname)
  );
}

const controls = new Map([
  ["action", /^(parse|query|read)$/],
  ["formatversion", /^[12]$/],
  ["format", /^(json|xml|html|text|csv)$/],
  ["prop", /^(wikitext|text|extracts|info)$/],
  ["section", /^\d{1,3}$/],
]);

/** Require one evidenced subject. Every other parameter must be a closed read option. */
export function publicSearchLink(url: URL, request: string, terms?: ReadonlySet<string>): boolean {
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.hash || url.pathname.length > 100) return false;
  const params = url.searchParams;
  if (new Set(params.keys()).size !== params.size) return false;
  const subjects = [...params].filter(([key, value]) => !calendarDate(key, value) && !controls.get(key)?.test(value));
  if (subjects.length !== 1) return false;
  const [key, value] = subjects[0]!;
  const subject = value.toLowerCase();
  if (/^(url|domain|host)$/.test(key)) {
    if (!/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}$/.test(subject)) return false;
    const host = subject.replace(/^www\./, "");
    if (terms?.has(host)) return true;
    return url.protocol === "https:" && !url.port && namedSites(request).some((name) => name.replace(/^www\./, "") === host);
  }
  if (!/^(q|query|search|text|page|titles?)$/i.test(key)) return false;
  if (/^(page|titles?)$/i.test(key) && terms?.has("article:" + subject)) return true;
  if (terms?.has(subject.replace(/[_-]/g, " "))) return true;
  if (!/^[\p{L}]+(?: [\p{L}]+){0,15}(?: \d{1,3})?$/u.test(value)) return false;
  if (!request || url.protocol !== "https:" || url.port) return false;
  const words = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  return (" " + words(request) + " ").includes(" " + words(value) + " ");
}
