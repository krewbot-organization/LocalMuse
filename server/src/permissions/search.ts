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

/** Only a single, plain-language search copied from the user's current request.
 * Never grant permission to the host, to arbitrary parameters or to a shell command. */
export function publicSearchLink(url: URL, request: string): boolean {
  if (
    !request ||
    url.protocol !== "https:" ||
    url.port ||
    url.username ||
    url.password ||
    url.hash ||
    url.pathname.length > 100 ||
    url.searchParams.size !== 1
  )
    return false;
  const [key, value] = url.searchParams.entries().next().value!;
  if (!/^(q|query|search|text)$/i.test(key) || !/^[\p{L}]+(?: [\p{L}]+){0,15}$/u.test(value)) return false;
  const words = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, " ")
      .trim();
  return (" " + words(request) + " ").includes(" " + words(value) + " ");
}
