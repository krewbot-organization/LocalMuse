import { maskSecrets } from "../telemetry/mask.ts";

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

/** A calendar date in a date field, never an exception for arbitrary eight-digit values. */
function calendarDate(key: string, value: string) {
  if (!/^(timestamp|date)$/.test(key) || !/^(19|20)\d{6}$/.test(value)) return false;
  const iso = value.slice(0, 4) + "-" + value.slice(4, 6) + "-" + value.slice(6);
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
  ["format", /^(json|xml|html|text|csv)$/],
  ["prop", /^(wikitext|text|extracts|info)$/],
  ["section", /^\d{1,3}$/],
]);

/** Require one evidenced subject. Every other parameter must be a closed read option. */
export function publicSearchLink(url: URL, request: string, hosts?: ReadonlySet<string>): boolean {
  if (!/^https?:$/.test(url.protocol) || url.username || url.password || url.hash || url.pathname.length > 100) return false;
  const params = url.searchParams;
  if (new Set(params.keys()).size !== params.size) return false;
  const subjects = [...params].filter(([key, value]) => !calendarDate(key, value) && !controls.get(key)?.test(value));
  if (subjects.length !== 1) return false;
  const [key, value] = subjects[0]!;
  if (/^(url|domain|host)$/.test(key)) return !!hosts?.has(value.toLowerCase());
  if (!/^(q|query|search|text|page|title)$/i.test(key) || !/^[\p{L}]+(?: [\p{L}]+){0,15}$/u.test(value)) return false;
  const subject = value.toLowerCase();
  if (hosts && [...hosts].some((h) => h.split(".")[0] === subject)) return true;
  if (!request || url.protocol !== "https:" || url.port) return false;
  const words = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  return (" " + words(request) + " ").includes(" " + words(value) + " ");
}
