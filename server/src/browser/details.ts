// "Always allow sending these details to any site" (owner 2026-12-05, on contest entries: "always use
// this email to sign me up for free contests"; "make sure it's not false positives"). A form submit that would ask
// as "Act on a website" goes without a card, on any site, when every value the agent put in the form is a detail the
// user saved from a card, and nothing else in it is the agent's choice. Anything the check can't place asks.
import { sensitiveKinds } from "../telemetry/mask.ts";
import { commits, isPurchase, type ElementInfo } from "./actions.ts";

/** The Always kind (kinds.ts): one row per saved detail, its scope the detail as saved (normalized). */
export const DETAILS_KIND = "browser-details";

/** Fields a detail can be typed into: one line of text. A text area is an answer in the agent's words. */
const ONE_LINE = new Set(["text", "email", "tel"]);
/** Longest detail that's saved: a name, an email, a phone, a street line. */
const MAX_DETAIL = 100;

/** Agreeing to the entry's own terms: ticking it signs the user up for nothing. */
const AGREES =
  /\b(i (have )?(read|agree|accept|consent|confirm|certify|understand)|agree to|accept the|official rules|terms( and conditions| of (use|service))?|privacy policy|eligib|(i am|i'm) (at least |over )?\d{2}|\d{2} (years|yrs)|years of age|legal age|legal resident)\b/i;
/** Opting in to mail, texts or partners: never sent under this rule, whatever else the label says. */
const OPTS_IN =
  /\b(newsletters?|offers?|partners?|marketing|promo(tion(al|s)?)?|sms|texts?|text messages?|subscri(be|ption)|updates?|news|sponsors?|third[- ]part(y|ies)|deals|special|receive|send me|email me|contact me|emails? (from|about)|mailing list|alerts?)\b/i;

/** A field's name as words: "date_of_birth_month", "birthYear", "dobDay" read "date of birth month", "birth Year", "dob Day". */
export const words = (name: string): string =>
  name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/[\W_]+/g, " ")
    .trim();

/** A field that holds the date of birth, or part of it, by its name in words (words()): a sensitive detail. */
export const BIRTH_FIELD = /\b(dob|b ?day|birth(day|date)?|date of birth|geburt\w*|nacimiento|naissance|nascita|nascimento|geboorte\w*)\b/i;
/** A field for an identity number by its name in words: a sensitive detail, never one of the details. */
const ID_FIELD =
  /\b(id (no|num|number|card|doc)|identity|identification|passport|document|doc|licen[cs]e|ssn|sin|tin|tax|national|social|insurance|nif|nie|cpf|dni)\b/i;

/** A choice that answers a question rather than being a detail, in any of the usual languages: never saved as one. */
const ANSWER = /^(yes|no|y|n|true|false|on|off|none|other|select|choose|sí|si|oui|non|ja|nein|nee|sim|não|nao|да|нет|-+)(\b|$)/i;
/** A list that asks how the person heard of something, or how often to be contacted: an answer, not a detail. */
const ASKS = /\b(hear(d)? (about|of|from)|contact you|how often|frequency|referr\w*|source|found us)\b/i;

/**
 * The boxes the agent ticked that opt the person in to mail, texts or partners, by their label or, unlabelled, their name
 * ("optin1"). A scan never sends them (owner 2026-12-21: "never tick them").
 */
export function optIns(info: ElementInfo): string[] {
  if (!info.submits) return [];
  return info.fields
    .filter((f) => f.type === "checkbox" && f.changed)
    .filter((f) => {
      const said = `${f.label ?? ""} ${words(f.name)}`;
      return OPTS_IN.test(said) || /\bopt\s?-?in/i.test(said);
    })
    .map((f) => f.label?.trim() || f.name);
}

/** A detail as it's saved and compared: trimmed, spaces folded, any case. */
export function normalizeDetail(value: string): string {
  return value.trim().replace(/\s+/g, " ").toLowerCase();
}

/** A ticked box that only agrees to the entry's own rules (age, terms, official rules), and opts in to nothing. */
export function agreesOnly(label: string | undefined): boolean {
  return !!label && AGREES.test(label) && !OPTS_IN.test(label);
}

/**
 * The details the agent typed into this form, when it's a form the rule can cover: a plain submit (not paying,
 * speaking or destroying), no password field, no unnamed field the agent filled, every ticked box an agreement,
 * no choice the agent picked from a set of options, and every value the agent typed one line of text. A choice picked
 * from a list counts as a detail when it reads as one ("NY", "United States"): it has letters, isn't a yes/no answer, and
 * isn't an opt-in by its label or name (owner 2026-12-21, a contest entry's state).
 * Values the page put there itself (hidden fields, defaults left alone) don't count. Undefined: the card asks
 * with no details choice.
 */
export function formDetails(info: ElementInfo): string[] | undefined {
  if (!info.submits || info.password || info.unnamed || isPurchase(info) || commits(info)) return undefined;
  const typed: string[] = [];
  for (const f of info.fields) {
    if (f.hidden) continue;
    // The date of birth asks on its own (a sensitive detail, with its own Always): not one of the details.
    if (BIRTH_FIELD.test(words(f.name))) continue;
    // Nor is any other sensitive detail (a passport or tax number): it's never saved as one.
    if (ID_FIELD.test(words(f.name)) || sensitiveKinds(`${f.name.replace(/^.*\[(\w+)\]$/, "$1")}: ${f.value}`).length) return undefined;
    // A field read before the details rule (no type): nothing is known about it.
    if (!f.type) return undefined;
    if (f.type === "checkbox") {
      if (!agreesOnly(f.label)) return undefined;
      continue;
    }
    if (!f.changed) continue;
    if (f.type === "select-one") {
      // The option as the person reads it ("New York" for "33"): that's what's saved and compared.
      const v = (f.text || f.value).trim();
      const said = `${f.label ?? ""} ${words(f.name)}`;
      if (!/\p{L}/u.test(v) || ANSWER.test(v) || v.length > MAX_DETAIL || OPTS_IN.test(said) || ASKS.test(said)) return undefined;
      typed.push(v);
      continue;
    }
    if (!ONE_LINE.has(f.type)) return undefined;
    const v = f.value.trim();
    if (!v || v.length > MAX_DETAIL) return undefined;
    typed.push(v);
  }
  const seen = new Set<string>();
  const out = typed.filter((v) => !seen.has(normalizeDetail(v)) && seen.add(normalizeDetail(v)));
  return out.length ? out : undefined;
}
