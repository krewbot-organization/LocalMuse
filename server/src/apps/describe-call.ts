/**
 * The line an approval card shows for an app action (security and UX reviews, 2026-11-15): the action, then
 * who it reaches, how much and where first, in words, then the rest of the input. What matters is never cut
 * off by a long body.
 */

/** Fields shown first, whole, in this order: people, then money and access, then what it acts on. */
const FIRST = [
  /^(to|cc|bcc|recipients?|recipient_emails?|attendees?|guests?|invitees?|participants?|members?|emails?|share_with|shared_with)$/i,
  /^(amount|currency|price|quantity|customer|account|destination|role|permission|visibility|public)$/i,
  /^(repo|repository|branch|channel|url|link|domain|path|file|folder|subject|title|name|summary)$/i,
];
const tier = (k: string) => FIRST.findIndex((r) => r.test(k));
const FIRST_MAX = 500;
const REST_MAX = 200;
const TOTAL_MAX = 4000;

export function describeCall(action: string, args: Record<string, unknown>): string {
  const entries = Object.entries(args).filter(([, v]) => v !== undefined && v !== null && v !== "");
  const first = entries.filter(([k]) => tier(k) >= 0).sort(([a], [b]) => tier(a) - tier(b));
  const rest = entries.filter(([k]) => tier(k) < 0);
  const lines = [action];
  for (const [k, v] of first) lines.push(`${label(k)}: ${show(v, FIRST_MAX)}`);
  for (const [k, v] of rest) lines.push(`${label(k)}: ${show(v, REST_MAX)}`);
  const text = lines.join("\n");
  return text.length > TOTAL_MAX ? `${text.slice(0, TOTAL_MAX - 1)}…` : text;
}

/** `recipient_email`, `sendUpdates` → "Recipient email", "Send updates". */
function label(key: string): string {
  const s = key
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase();
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function show(v: unknown, max: number): string {
  const s =
    typeof v === "string"
      ? v
      : Array.isArray(v) && v.every((x) => typeof x !== "object" || x === null)
        ? v.join(", ")
        : typeof v === "object"
          ? JSON.stringify(v)
          : String(v);
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > max ? `${one.slice(0, max - 1)}…` : one;
}
