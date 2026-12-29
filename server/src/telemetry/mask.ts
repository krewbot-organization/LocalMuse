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

/**
 * A payment card: 13–19 digits that pass the Luhn check, whole or in groups of 3–10 digits (spaces or dashes, mixed;
 * a short last group too). Dates and counts side by side ("2027-01-22 2027-01-24 2") aren't one: their 2-digit groups
 * aren't a card's.
 */
const CARD = /\b\d{3,19}(?:[ -]\d{3,10}){0,5}(?:[ -]\d{1,3})?\b/g;
const isCard = (m: string) => {
  const d = m.replace(/\D/g, "");
  return d.length >= 13 && d.length <= 19 && luhn(d);
};

export function luhn(digits: string): boolean {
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

/** Street addresses: "221 Baker Street", "1600 Pennsylvania Ave", "Via Roma 12", "Piazza San Marco, 1". */
const ADDRESS =
  /(?:\b\d{1,5} (?:[A-Z][\p{L}']* ){1,3}(?:Street|St|Avenue|Ave|Road|Rd|Boulevard|Blvd|Lane|Ln|Drive|Dr|Court|Ct|Place|Pl|Way|Terrace)\b\.?|\b(?:Via|Viale|Piazza|Corso|Vicolo|Largo|Rue|Calle|Avenida|Straße|Strasse) (?:[\p{Lu}\d][\p{L}'.]* ){0,3}[\p{Lu}][\p{L}']*,? \d{1,4}[A-Za-z]?\b)/gu;
/** A US Social Security number or ITIN: secret, kept in the vault. */
const ID_NUMBER = /\b\d{3}-\d{2}-\d{4}\b/g;

/**
 * Sensitive details, known only by what's written next to them: an ID document's number (passport, ID card, driving
 * licence, Known Traveler) and a date of birth. Their shapes alone look like order or flight numbers and ordinary
 * dates, so the label comes first ("passport number YA0000153", "dob: 1988-04-17", a form's `passport` field). A year
 * or a date after the label ("passport 2025 rules") isn't a number.
 */
const LINK = String.raw`(?:[\s"':=#,._(\-]|(?<![\p{L}\p{N}])(?:number|num|no|nr|n[º°]|is|id)(?![\p{L}\p{N}])\.?)*`;
const ON = String.raw`(?:[\s"':=,._(\-]|(?<![\p{L}\p{N}])(?:is|on|am|il|le|el|the)(?![\p{L}\p{N}]))*`;
const DOCUMENT_KEYS: Array<[string, string]> = [
  ["passport number", String.raw`passport|passeport|pasaporte|passaporto|reisepass`],
  ["ID card number", String.raw`id[ _-]?card|identity card|identity document|national id|carta d'identit[àa]|personalausweis|dni`],
  [
    "driving licence number",
    String.raw`driv(?:ing|er'?s)[ _-]licen[cs]e|licen[cs]e[ _-](?:no|nr|number)|patente(?: di guida)?|f[üu]hrerschein|permis de conduire`,
  ],
  ["Known Traveler number", String.raw`known[ _-]travell?er|ktn`],
  [
    "tax or social number",
    String.raw`tax[ _-]?(?:id|number|code|file(?: number)?)|tfn|employer identification(?: number)?|fein|steuer-?(?:id|identifikationsnummer|nummer)|nif|nie(?= ?[:#])|nino|national insurance|social insurance|sin(?= ?[:#])|codice fiscale|num[ée]ro fiscal|s[ée]curit[ée] sociale`,
  ],
];
const SENSITIVE_IDS = DOCUMENT_KEYS.map(
  ([label, keys]) =>
    [
      label,
      new RegExp(
        String.raw`(\b(?:${keys})(?![\p{L}])${LINK})(?=[A-Z0-9-]*\d)(?!\d{4}(?:-\d{1,4}){0,2}(?![A-Z0-9]))(?:\d{2,4}(?: \d{2,4}){2,4}(?![ \p{L}\p{N}])|[A-Z0-9][A-Z0-9-]{4,19}(?![\p{L}\p{N}]))`,
        "giu",
      ),
    ] as const,
);
const MONTH = String.raw`(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec|gen|mag|giu|lug|ago|set|ott|dic|mär|mai|okt|dez)[\p{L}]*\.?`;
const DATE = String.raw`(?:\d{4}[-/.]\d{1,2}[-/.]\d{1,2}|\d{1,2}[-/.]\d{1,2}[-/.]\d{2,4}|\d{1,2}(?:st|nd|rd|th)?\s+(?:of\s+)?${MONTH},?\s+\d{4}|${MONTH}\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4})`;
const BIRTH = new RegExp(
  String.raw`(\b(?:born|date[ _]of[ _]birth|birth[ _-]?date|birthday|d\.?o\.?b|geburtsdatum|geboren|data di nascita|nat[oa] il|née?|fecha de nacimiento|date de naissance)(?![\p{L}])${ON})${DATE}(?![\p{N}])`,
  "giu",
);

/**
 * Tax and social numbers outside the US known by their shape, with the format's own check where it has one, so order,
 * booking and phone numbers rarely pass. Not right after another number or a "+" ("+49 30 …" is a phone).
 */
const NOT_AFTER = String.raw`(?<![\p{N}+][ -]?)`;
const digits = (s: string) => s.replace(/\D/g, "");
/** Germany's Steuer-ID: 11 digits, ISO 7064 MOD 11,10, and one digit twice or three times in the first ten. */
function steuerId(d: string): boolean {
  if (d.length !== 11 || d[0] === "0") return false;
  const counts = [...d.slice(0, 10)].reduce((m, c) => m.set(c, (m.get(c) ?? 0) + 1), new Map<string, number>());
  const repeated = [...counts.values()].filter((n) => n > 1);
  if (repeated.length !== 1 || repeated[0]! > 3) return false;
  let p = 10;
  for (const c of d.slice(0, 10)) {
    let s = (Number(c) + p) % 10;
    if (s === 0) s = 10;
    p = (s * 2) % 11;
  }
  return (11 - p) % 10 === Number(d[10]);
}
/** France's NIR: 13 characters (2A/2B for Corsica) and a two-digit key, 97 minus the number mod 97. */
function nir(m: string): boolean {
  const v = m.replace(/\s/g, "").toUpperCase();
  const body = v.slice(0, 13).replace("2A", "19").replace("2B", "18");
  return /^\d{13}$/.test(body) && 97 - Number(BigInt(body) % 97n) === Number(v.slice(13));
}
/** Australia's TFN: nine digits, weighted sum divisible by 11. */
const tfn = (d: string) => d.length === 9 && [1, 4, 3, 7, 5, 8, 6, 9, 10].reduce((a, w, i) => a + w * Number(d[i]), 0) % 11 === 0;
/** Spain's NIF (DNI) or NIE: the control letter. */
function nif(m: string): boolean {
  const v = m.replace("-", "").toUpperCase();
  const n = v.slice(0, -1).replace(/^X/, "0").replace(/^Y/, "1").replace(/^Z/, "2");
  return /^\d{8}$/.test(n) && "TRWAGMYFPDXBNJZSQVHLCKE"[Number(n) % 23] === v.at(-1);
}
/** A US EIN: its first two digits are an IRS campus prefix. */
const EIN_PREFIX = /^(?:0[1-6]|1[0-6]|2[0-7]|3\d|4[0-8]|5\d|6[0-8]|7[1-7]|8[0-8]|9[0-58-9])/;
const TAX_SHAPES: Array<[RegExp, (m: string) => boolean]> = [
  // Italy's codice fiscale.
  [/\b[A-Z]{6}\d{2}[A-EHLMPR-T]\d{2}[A-Z]\d{3}[A-Z]\b/g, () => true],
  // The UK's National Insurance number.
  [/\b(?!BG|GB|NK|KN|TN|NT|ZZ)[A-CEGHJ-PR-TW-Z][A-CEGHJ-NPR-TW-Z] ?\d{2} ?\d{2} ?\d{2} ?[A-D]\b/g, () => true],
  [new RegExp(String.raw`${NOT_AFTER}\b[1-9]\d ?\d{3} ?\d{3} ?\d{3}\b(?![ -]?\d)`, "gu"), (m) => steuerId(digits(m))],
  [new RegExp(String.raw`${NOT_AFTER}\b[12] ?\d{2} ?\d{2} ?(?:\d{2}|2[AB]) ?\d{3} ?\d{3} ?\d{2}\b(?![ -]?\d)`, "gu"), nir],
  // Canada's SIN (Luhn) or Australia's TFN, written in threes.
  [
    new RegExp(String.raw`${NOT_AFTER}\b\d{3}[ -]\d{3}[ -]\d{3}\b(?![ -]?\d)`, "gu"),
    (m) => (/^[1-79]/.test(m) && luhn(digits(m))) || tfn(digits(m)),
  ],
  [/\b[XYZ]?\d{7,8}-?[A-Z]\b/g, nif],
  // A US EIN has no check of its own: only after its name.
  [/(\bEIN:? ?)\d{2}-?\d{7}\b/g, (m) => EIN_PREFIX.test(m)],
];

/** Each sensitive detail in the text, where it is: labelled ones first, then the shapes not already inside one. */
function sensitiveSpans(text: string): Array<{ kind: string; start: number; end: number; keep: number }> {
  const spans: Array<{ kind: string; start: number; end: number; keep: number }> = [];
  const add = (kind: string, re: RegExp, ok: (m: string) => boolean = () => true) => {
    for (const m of text.matchAll(new RegExp(re.source, re.flags))) {
      const keep = m[1]?.length ?? 0;
      const start = m.index!,
        end = start + m[0].length;
      if (!ok(m[0].slice(keep)) || spans.some((s) => start < s.end && end > s.start + s.keep)) continue;
      spans.push({ kind, start, end, keep });
    }
  };
  add("date of birth", BIRTH);
  for (const [kind, re] of SENSITIVE_IDS) add(kind, re);
  for (const [re, ok] of TAX_SHAPES) add("tax or social number", re, ok);
  return spans;
}

/** Which sensitive details the text holds ("passport number", "date of birth"): for the card that asks before they go. */
export function sensitiveKinds(text: string): string[] {
  return [...new Set(sensitiveSpans(text).map((s) => s.kind))];
}

function maskSensitive(text: string): string {
  let out = text;
  for (const s of sensitiveSpans(text).sort((a, b) => b.start - a.start))
    out = `${out.slice(0, s.start + s.keep)}${s.kind === "date of birth" ? "[DOB]" : "[ID]"}${out.slice(s.end)}`;
  return out;
}

/** Names as one pattern, longest first, whole words only (case kept: "Will" the name, not "will"); kept per list. */
const namePatterns = new Map<string, RegExp>();
function namePattern(names: Iterable<string>): RegExp | undefined {
  const list = [...new Set([...names].map((n) => n.trim()).filter((n) => n.length >= 3))].sort((a, b) => b.length - a.length);
  if (!list.length) return undefined;
  const key = list.join("\n");
  let re = namePatterns.get(key);
  if (!re) {
    re = new RegExp(
      `(?<![\\p{L}\\p{N}])(?:${list.map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})(?![\\p{L}\\p{N}])`,
      "gu",
    );
    if (namePatterns.size >= 8) namePatterns.delete(namePatterns.keys().next().value!);
    namePatterns.set(key, re);
  }
  return re;
}

/**
 * The text with secrets and personal data replaced: the known secret values (longest first), every shape, then
 * the names (people the assistant knows, and those found in the text: design §21, "Redaction").
 */
export function maskSecrets(
  text: string,
  known: Iterable<string> = [],
  names: Iterable<string> = [],
  { cards = true }: { cards?: boolean } = {},
): string {
  let out = text;
  for (const v of [...known].filter((s) => s.length >= 4).sort((a, b) => b.length - a.length)) out = out.split(v).join("[SECRET]");
  for (const [re, by] of PATTERNS) out = out.replace(re, by);
  if (cards) out = out.replace(CARD, (m) => (isCard(m) ? "[CARD]" : m));
  out = maskSensitive(out.replace(EMAIL, "[EMAIL]").replace(IBAN, "[IBAN]"));
  out = out.replace(ID_NUMBER, "[ID]").replace(ADDRESS, "[ADDRESS]");
  out = out.replace(PHONE, (m) => (/^\d{8,15}$/.test(m.replace(/\D/g, "")) ? "[PHONE]" : m));
  const re = namePattern(names);
  return re ? out.replace(re, "[NAME]") : out;
}

/**
 * A link's part after "?" or "#": it may sign someone in. Without a scheme only where it holds a value (a.example/x?k=v).
 * Every repetition here has a limit, so a long text can't hold the server up.
 */
const LINK_REST =
  /(https?:\/\/[^\s?#"'<>`\\]{1,500}|(?<![\p{L}\p{N}@./-])(?:[\p{L}\p{N}-]{1,63}\.){1,6}\p{L}{2,20}(?:\/[^\s?#"'<>`\\]{0,500})?(?=[?#][^\s"'<>`\\=]{0,100}=))[?#][^\s"'<>`\\]+/gu;
/** What a code is called, in the languages people write in: "code", "Türcode", "codice", "PIN", "one-time password". */
const CODE_NAME = String.raw`(?:\p{L}{0,30}codes?|c[oó]dice|c[oó]digo|pins?|otp|tan|one[- ]time password|einmalpasswort)`;
/** Codes that open nothing: an error's, a place's, a shop's. */
const HARMLESS_CODE = /(?:^|[^\p{L}])(?:error|exit|status|response|http|source|zip|postal|post|country|area|qr|bar|line)[ -]?codes?$/iu;
const CODE_AFTER = new RegExp(
  String.raw`((?:(?<![\p{L}\p{N}])\p{L}{1,30}[ -])?(?<![\p{L}\p{N}])${CODE_NAME})((?:\s{1,3}(?:number|no\.?|for|to|of|the|your|my|new|is|was|ist|lautet|è|es|est|für|die|der|per|la|il|front|back|door|gate|garage|building|house|account)(?![\p{L}\p{N}])){0,8}\s{0,3}[:=#"'“*(-]{0,4}\s{0,3}[#*]?)((?=[A-Z-]{0,9}\d)[A-Z0-9]{2,10}(?:[ -]\d{2,6}(?![\p{L}\p{N}]|[-/.:]\d))?)(?![\p{L}\p{N}])`,
  "giu",
);
const CODE_BEFORE = new RegExp(
  String.raw`(?<![\p{L}\p{N}.,-])(?:[A-Z]{1,3}-)?\d{3,4}[ -]?\d{0,6}(?=["”*]{0,3}\s{1,3}(?:is|ist|è|es|est)\s{1,3}(?:\p{L}{1,30}\s{1,3}){0,4}?${CODE_NAME}(?![\p{L}\p{N}]))`,
  "giu",
);

/** One-time and door codes, and what a link carries after its address: for what's shared with the KrewBot team only. */
export function maskCodes(text: string): string {
  // JSON written as text (a trace's input): value by value, so it stays JSON.
  if (/^\s*[[{"]/.test(text))
    try {
      return JSON.stringify(JSON.parse(text), (_, v: unknown) => (typeof v === "string" ? maskCodes(v) : v));
    } catch {
      // Ordinary text.
    }
  return text
    .replace(LINK_REST, "$1?[…]")
    .replace(CODE_BEFORE, "[CODE]")
    .replace(CODE_AFTER, (m, name: string, between: string) => (HARMLESS_CODE.test(name) ? m : `${name}${between}[CODE]`));
}

/**
 * OTLP's own fields that are never user data: IDs (hex) and times (nanoseconds as a string of up to 19 digits, which
 * the card check would sometimes take for a card number). Left exactly as they are.
 */
const ID_KEYS = new Set(["traceId", "spanId", "parentSpanId", "startTimeUnixNano", "endTimeUnixNano", "timeUnixNano"]);

/** Every string in a JSON value (an OTLP request) masked in place; IDs and times are left alone. Returns the value. */
export function maskJson<T>(value: T, known: Iterable<string> = [], names: Iterable<string> = [], codes = false): T {
  const knownList = [...known];
  const nameList = [...names];
  const walk = (v: unknown): unknown => {
    if (typeof v === "string") return maskSecrets(codes ? maskCodes(v) : v, knownList, nameList);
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

/** Every string in a JSON value that `maskJson` would mask (IDs and times left out): what a name finder reads. */
export function jsonStrings(value: unknown): string[] {
  const out: string[] = [];
  const walk = (v: unknown) => {
    if (typeof v === "string") out.push(v);
    else if (Array.isArray(v)) v.forEach(walk);
    else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) if (!ID_KEYS.has(k)) walk(x);
  };
  walk(value);
  return out;
}

/** Email addresses and URL queries (codes, signatures) taken out: log lines on a bug report, a failed tool's error. */
export const scrub = (line: string) =>
  line.replace(/[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/gu, "[EMAIL]").replace(/(https?:\/\/[^\s?"]+)\?[^\s"]*/g, "$1?[…]");
