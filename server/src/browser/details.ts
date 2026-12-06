// "Always allow sending these details to any site" (owner 2026-12-05, on contest entries: "always use
// this email to sign me up for free contests"; "make sure it's not false positives"). A form submit that would ask
// as "Act on a website" goes without a card, on any site, when every value the agent put in the form is a detail the
// user saved from a card, and nothing else in it is the agent's choice. Anything the check can't place asks.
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
 * no choice the agent picked from a list or a set of options, and every value the agent typed one line of text.
 * Values the page put there itself (hidden fields, defaults left alone) don't count. Undefined: the card asks
 * with no details choice.
 */
export function formDetails(info: ElementInfo): string[] | undefined {
  if (!info.submits || info.password || info.unnamed || isPurchase(info) || commits(info)) return undefined;
  const typed: string[] = [];
  for (const f of info.fields) {
    if (f.hidden) continue;
    // A field read before the details rule (no type): nothing is known about it.
    if (!f.type) return undefined;
    if (f.type === "checkbox") {
      if (!agreesOnly(f.label)) return undefined;
      continue;
    }
    if (!f.changed) continue;
    if (!ONE_LINE.has(f.type)) return undefined;
    const v = f.value.trim();
    if (!v || v.length > MAX_DETAIL) return undefined;
    typed.push(v);
  }
  const seen = new Set<string>();
  const out = typed.filter((v) => !seen.has(normalizeDetail(v)) && seen.add(normalizeDetail(v)));
  return out.length ? out : undefined;
}
