// What never leaves the machine in a trace (design §21, "Telemetry"): secrets the user's own tools used (the
// vault's values, known once a command used them) and anything shaped like a credential. Applied to every string
// of an upload just before it's signed, after Langfuse's processor, so spans from any source are covered.

/** Credential shapes and what replaces them. Ordered: specific ones before the generic `key = value` rule. */
const PATTERNS: Array<[RegExp, string]> = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, "[PRIVATE KEY]"],
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, "[ANTHROPIC KEY]"],
  [/\b[sp]k-lf-[A-Za-z0-9-]{10,}/g, "[LANGFUSE KEY]"],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, "[API KEY]"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})/g, "[GITHUB TOKEN]"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, "[SLACK TOKEN]"],
  [/\bAKIA[0-9A-Z]{16}\b/g, "[AWS KEY]"],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, "[GOOGLE KEY]"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "[JWT]"],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{16,}/gi, "$1 [TOKEN]"],
  [
    /((?:password|passwd|passcode|secret|api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|client[_-]?secret)\\?["']?\s*[:=]\s*\\?["']?)[^\s"'\\,;}]{4,}/gi,
    "$1[REDACTED]",
  ],
];

/** A run of 13–19 digits (spaces or dashes between groups) that passes the Luhn check: a payment card. */
const CARD = /\b\d(?:[ -]?\d){12,18}\b/g;

function luhn(digits: string): boolean {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = Number(digits[digits.length - 1 - i]);
    if (i % 2 === 1) d = d * 2 > 9 ? d * 2 - 9 : d * 2;
    sum += d;
  }
  return sum % 10 === 0;
}

/** Personal data with a shape, after cards (a card's digits aren't a phone number). */
const EMAIL = /(?<![\p{L}\p{N}._%+-])[\p{L}\p{N}._%+-]+@[\p{L}\p{N}-]+(?:\.[\p{L}\p{N}-]+)*\.\p{L}{2,}/gu;
const IBAN = /\b[A-Z]{2}\d{2}(?: ?[A-Z0-9]{4}){2,7}(?: ?[A-Z0-9]{1,3})?\b/g;
/** International (+39 333 123 4567, +393331234567) or North American ((555) 123-4567, 555.123.4567): 8–15 digits. */
const PHONE = /(?:\+\d+(?:[ .-]?\(\d{1,4}\))?(?:[ .-]\d+){1,5}|\+\d{8,15}|\(\d{3}\) ?\d{3}[ .-]\d{4}|\b\d{3}[.-]\d{3}[.-]\d{4})\b/g;

/** The text with secrets and personal data replaced: the known values (longest first), then every shape. */
export function maskSecrets(text: string, known: Iterable<string> = []): string {
  let out = text;
  for (const v of [...known].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length)) out = out.split(v).join("[SECRET]");
  for (const [re, by] of PATTERNS) out = out.replace(re, by);
  out = out.replace(CARD, (m) => (luhn(m.replace(/\D/g, "")) ? "[CARD]" : m));
  out = out.replace(EMAIL, "[EMAIL]").replace(IBAN, "[IBAN]");
  return out.replace(PHONE, (m) => (/^\d{8,15}$/.test(m.replace(/\D/g, "")) ? "[PHONE]" : m));
}

/**
 * OTLP's own fields that are never user data: IDs (hex) and times (nanoseconds as a string of up to 19 digits, which
 * the card check would sometimes take for a card number). Left exactly as they are.
 */
const ID_KEYS = new Set(["traceId", "spanId", "parentSpanId", "startTimeUnixNano", "endTimeUnixNano", "timeUnixNano"]);

/** Every string in a JSON value (an OTLP request) masked in place; IDs and times are left alone. Returns the value. */
export function maskJson<T>(value: T, known: Iterable<string> = []): T {
  const knownList = [...known];
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return maskSecrets(v, knownList);
    if (Array.isArray(v)) {
      for (let i = 0; i < v.length; i++) v[i] = walk(v[i]);
      return v;
    }
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      for (const k of Object.keys(o)) if (!ID_KEYS.has(k)) o[k] = walk(o[k]);
      return o;
    }
    return v;
  };
  return walk(value) as T;
}
