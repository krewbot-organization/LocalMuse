import { getDomain } from "tldts";
import { luhn, maskSecrets } from "../telemetry/mask.ts";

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
  return askPrivate(destination);
}

const askPrivate = (destination: string) =>
  ({
    tier: "ask",
    kind: "private-search",
    scope: "",
    reason: "The query may contain private details.",
    action: `Send a query containing potentially private details to ${destination}?`,
  }) as const;

/** YYYYMMDD, optionally with HHMMSS for an archive timestamp. Reject rollover dates. */
function calendarDate(key: string, value: string) {
  // A stay's or a trip's days too (checkin=20270122, departure_date=…), not only `date` and `timestamp`.
  if (key !== "timestamp" && !/date|day|check_?(?:in|out)|arriv|depart|start|end|from|to$/i.test(key)) return false;
  const stamp = /^((?:19|20)\d{2})(\d{2})(\d{2})(?:([01]\d|2[0-3])([0-5]\d)([0-5]\d))?$/.exec(value);
  if (!stamp || (key !== "timestamp" && stamp[4])) return false;
  const iso = stamp.slice(1, 4).join("-");
  const date = Date.parse(iso);
  return Number.isFinite(date) && new Date(date).toISOString().startsWith(iso);
}

/**
 * A link's query, field by field: never joined, so a place, two dates and a guest count don't read as one card number.
 * A card number split over fields (4111 / 1111 / 1111 / 1111) is still found: neighbouring all-digit fields that
 * together are 13–19 digits and pass the Luhn check.
 */
export function privateQuery(url: URL) {
  const fields = [...url.searchParams].filter(([key, value]) => !calendarDate(key, value));
  for (const [key, value] of fields) {
    const found = privateSearch(`${key}=${value}`, url.hostname) ?? privateSearch(value, url.hostname);
    if (found) return found;
  }
  return splitCard(fields.map(([, value]) => value)) ? askPrivate(url.hostname) : undefined;
}

/** Neighbouring fields of 1–6 digits each that together make a card number (13–19 digits, Luhn). */
function splitCard(values: string[]): boolean {
  for (let i = 0; i < values.length; i++) {
    let run = "";
    for (let j = i; j < values.length && /^\d{1,6}$/.test(values[j]!.trim()); j++) {
      run += values[j]!.trim();
      if (j > i && run.length >= 13 && run.length <= 19 && luhn(run)) return true;
      if (run.length > 19) break;
    }
  }
  return false;
}

const controls = new Map([
  ["action", /^(parse|query|read)$/],
  ["formatversion", /^[12]$/],
  ["format", /^(json|xml|html|text|csv)$/],
  ["prop", /^(wikitext|text|extracts|info)$/],
  ["section", /^\d{1,3}$/],
]);

/** After privateQuery, recognize a complete read operation. A generic query alone
 * still needs a subject from the request. Search history never authorizes a transfer. */
export function publicSearchLink(url: URL, request: string): boolean {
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
    // A snapshot lookup carries just a bare site and a valid archive timestamp.
    if (key === "url" && params.size === 2 && params.has("timestamp") && getDomain(host, { allowPrivateDomains: true }) === host)
      return true;
    return url.protocol === "https:" && !url.port && namedSites(request).some((name) => name.replace(/^www\./, "") === host);
  }
  if (!/^(q|query|search|text|page|titles?)$/i.test(key)) return false;
  // Article APIs pair a read action with a title and an explicit response property.
  if (
    ((key === "page" && params.get("action") === "parse") || (key === "titles" && params.get("action") === "query")) &&
    params.has("prop") &&
    !params.has("date") &&
    !params.has("timestamp") &&
    /^[\p{L}][\p{L}\p{M}\d ,.'()_-]{0,99}$/u.test(value)
  )
    return true;
  if (!/^\p{L}[\p{L}\p{N}]*(?:[ _-][\p{L}\p{N}]+){0,15}$/u.test(value)) return false;
  if (!request || url.protocol !== "https:" || url.port) return false;
  const words = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  return (" " + words(request) + " ").includes(" " + words(value) + " ");
}
