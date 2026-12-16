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
