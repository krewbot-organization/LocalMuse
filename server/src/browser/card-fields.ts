// Card details are the person's to enter, never the assistant's (browser D40: it never types card details). Until now
// only the instructions said so, and a model that took a shop for a test typed a made-up card number and placed the
// order. Typing literal text into a card's field is refused; a card number elsewhere only on a checkout, and only
// where nothing says it's another kind of number. {{vault:name}} goes through as before.
import { luhn } from "../telemetry/mask.ts";
import { PAYMENT_FRAMES } from "./actions.ts";
import type { Tab } from "./tab.ts";

/** What the page says about a field: read there by CARD_FACTS. */
export interface CardFacts {
  /** Its autocomplete attribute, lowercased. */
  auto: string;
  /** What names it: its labels, aria label, placeholder, title, name and id, as words. */
  words: string;
  /** Of those, what a person reads (labels, aria label, placeholder, title): a shop's attribute names ("order[card]") aren't. */
  label: string;
  /** A phone or email field (by type or inputmode). */
  contact: boolean;
  /** A password field: browser_login's, never a card's. */
  password?: boolean;
  /** Empty: a click that leaves the focus there gets the hint. */
  empty: boolean;
  /** The other fields of its form (or page) a person types in: what names each, and its autocomplete. */
  others: Array<{ auto: string; words: string; label: string }>;
  /** In a frame (not the page itself), and that frame's host: a payment company's frame holds a card's fields. */
  framed: boolean;
  host: string;
}

/**
 * Runs on a field in the page (a function of the element): CardFacts. Plain JavaScript, so the harness gate can run it
 * in every frame too.
 */
export const CARD_FACTS = `function (el) {
  const plain = (t) => t.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_\\-.\\[\\]]+/g, " ").replace(/\\s+/g, " ").toLowerCase().trim().slice(0, 300);
  const label = (e) => {
    const bits = [];
    for (const l of Array.from(e.labels || [])) bits.push(l.innerText || l.textContent || "");
    const by = e.getAttribute("aria-labelledby");
    const root = e.getRootNode && e.getRootNode().getElementById ? e.getRootNode() : document;
    if (by) for (const id of by.split(/\\s+/)) bits.push((root.getElementById(id) || document.getElementById(id) || {}).textContent || "");
    for (const a of ["aria-label", "placeholder", "title", "data-placeholder"]) bits.push(e.getAttribute(a) || "");
    // No label of its own: a short text just before it ("<div>Card number</div><input>").
    if (!bits.some((b) => b.trim())) {
      const prev = e.previousElementSibling;
      const control = prev && (/^(INPUT|TEXTAREA|SELECT|BUTTON|OPTION)$/.test(prev.tagName) || prev.querySelector("input, textarea, select, button"));
      const text = prev && !control ? prev.textContent || "" : "";
      if (text.trim().length <= 60) bits.push(text);
    }
    return plain(bits.filter(Boolean).join(" | "));
  };
  const words = (e) => [label(e), plain([e.getAttribute("name") || "", e.getAttribute("id") || ""].join(" | "))].join(" | ");
  const auto = (e) => (e.getAttribute("autocomplete") || "").toLowerCase();
  const type = String(el.type || "").toLowerCase();
  const mode = (el.getAttribute("inputmode") || "").toLowerCase();
  const scope = el.form || el.closest("form") || document;
  const others = Array.from(scope.querySelectorAll("input, textarea, [contenteditable]"))
    .filter((e) => e !== el && !/^(radio|checkbox|hidden|submit|button|reset|image|file)$/i.test(e.type || ""))
    .slice(0, 60)
    .map((e) => ({ auto: auto(e), words: words(e), label: label(e) }));
  const value = "value" in el ? String(el.value || "") : String(el.textContent || "");
  return {
    auto: auto(el),
    words: words(el),
    label: label(el),
    contact: type === "tel" || type === "email" || mode === "tel" || mode === "email",
    password: type === "password",
    empty: value.trim() === "",
    others,
    framed: window !== window.top,
    host: location.hostname,
  };
}`;

/** "Card number", in the languages KrewBot reads payment pages in (pays.ts). */
const CARD_NUMBER =
  /\bcard ?(?:number|no\b|num\b|#)|\b(?:credit|debit) ?card\b|\b\d{4} \d{4} \d{4} \d{4}\b|•{4} •{4}|\bcc ?(?:num|number|no)\b|n[úu]mero de (?:la )?tarjeta|n[úu]mero do cart[ãa]o|num[ée]ro de (?:la )?carte|numero (?:della )?carta|kartennummer|kreditkarte|kaartnummer|numer karty|номер карты|номер картки|kart numaras[ıi]|מספר (?:ה)?כרטיס|رقم البطاقة|カード番号|卡号|卡號|카드 ?번호/;
/** About a card, not its number: the holder's name, the billing address. */
const NOT_THE_NUMBER = /name on|holder|billing|\bzip\b|postal|post ?code|address|nickname|titular|inhaber/;
/** A card's security code. Some words ("security code") also name a sign-in code: those count only beside a card number. */
const CVC_STRONG = /\b(?:cvc2?|cvv2?|card verification)\b|cryptogramme|kartenpr[üu]fnummer|pr[üu]fnummer/;
const CVC_WEAK =
  /\b(?:cid|csc)\b|security code|c[óo]digo de seguridad|c[óo]digo de seguran[çc]a|code de s[ée]curit[ée]|codice di sicurezza|sicherheitscode|beveiligingscode|kod bezpiecze[ńn]stwa|код безопасности|g[üu]venlik kodu|קוד (?:ה)?אבטחה|رمز الأمان|セキュリティ ?コード|安全码|安全碼|보안 ?코드/;
/** An expiry date: a card's only beside a card number (a passport's isn't). */
const EXPIRY =
  /expir|\bexp\b|\bmm ?\/ ?(?:yy|aa|jj)\b|valid (?:thru|through|until)|fecha de (?:caducidad|vencimiento|expiraci[óo]n)|validade|vencimento|date d'expiration|scadenza|ablaufdatum|g[üu]ltig bis|vervaldatum|data wa[żz]no[śs]ci|срок действия|son kullanma|תוקף|تاريخ الانتهاء|有効期限|有效期|到期|유효 ?기간|만료/;
/** Numbers that pass the Luhn check and aren't a payment card: these fields keep them. */
const OTHER_NUMBER =
  /gift|geschenk|regalo|cadeau|presente|voucher|gutschein|\bbon\b|coupon|promo|loyal|fid[ée]l|fedelt|treue|reward|bonus|points?\b|member|mitglied|socio|membre|club|library|bibliot|biblioteca|\bid\b|identity|identit|ausweis|passport|pass number|boarding|document|licen[cs]e|driving|permit|student|transit|travel ?card|insurance|versicherung|health|imei|\bsim\b|serial|device|parcel|tracking|shipment|sendung|customer (?:number|no|id)|kundennummer|order (?:number|no|id)|bestellnummer|account (?:number|no)|reference|booking|phone|mobile|telefon|tel[ée]fono/;

export type CardField = "number" | "security code" | "expiry date";

/** Whether what names the field says it's another kind of number: its label, or its attributes when it has none. */
const other = (f: { words: string; label: string }) => OTHER_NUMBER.test(f.label || f.words);

/** Which of a card's details the field takes, if it takes one. */
export function cardField(f: CardFacts): CardField | undefined {
  // The autofill name is its last word ("billing cc-csc", "section-2 shipping postal-code").
  if (f.password) return undefined;
  const auto = autofill(f.auto);
  if (auto === "cc-number") return "number";
  if (auto === "cc-csc") return "security code";
  if (/^cc-exp/.test(auto)) return "expiry date";
  // Another kind the page names itself (a one-time code, a postcode, a name…): not a card's. Not any value: shops
  // turn autofill off with made-up ones ("nope", "new-password").
  if (NAMED_OTHER.test(auto)) return undefined;
  const number = (o: { words: string; label: string }) =>
    CARD_NUMBER.test(o.words) && !other(o) && !NOT_THE_NUMBER.test(o.label || o.words);
  if (number(f)) return "number";
  const besideCard = f.others.some((o) => autofill(o.auto) === "cc-number" || number(o));
  if (CVC_STRONG.test(f.words) || (besideCard && CVC_WEAK.test(f.words))) return "security code";
  if (besideCard && EXPIRY.test(f.words) && !other(f)) return "expiry date";
  // A payment company's frame in the page (Stripe's, Adyen's…) holds the card's fields; its others say what they are.
  if (paymentFrame(f) && !f.contact && !/mail|phone|zip|post|name|address|country|city|state|code|search|bank|link/.test(f.words))
    return "number";
  return undefined;
}

const autofill = (auto: string) => auto.trim().split(/\s+/).at(-1) ?? "";

/** Autofill names for what isn't a card's detail. */
const NAMED_OTHER =
  /^(?:one-time-code|name|honorific-\w+|given-name|additional-name|family-name|nickname|email|username|tel(?:-[\w-]+)?|postal-code|street-address|address-line\d|address-level\d|country|country-name|organization|organization-title|bday(?:-\w+)?|sex|url|language)$/;

/** A field in a payment company's frame within the page (not that company's own site). */
const paymentFrame = (f: CardFacts) => f.framed && PAYMENT_FRAMES.test(f.host);

/** {{vault:name}} placeholders: KrewBot types those (vault D3), never the model. */
const VAULT = /\{\{\s*vault:[^}]*\}\}/gi;

/** 13–19 digits (spaces or dashes between) that pass the Luhn check. */
export function cardLike(text: string): boolean {
  const t = text.trim();
  if (!/^\d[\d -]{11,40}\d$/.test(t)) return false;
  const d = t.replace(/\D/g, "");
  return d.length >= 13 && d.length <= 19 && luhn(d);
}

export const CARD_REFUSAL =
  "KrewBot: card details are the user's to enter, never yours, not even a test card's. Leave the card fields empty: call browser_show_user with what's in the order and its total, and end your reply.";

/**
 * Why typing `text` into this field is refused, or undefined. Literal text into a card's field (clearing it is fine);
 * a card-like number elsewhere only on a checkout and where nothing names another kind of number. When in doubt it goes
 * through: the order still asks on the Buy something card.
 */
export function cardTypingRefused(text: string, f: CardFacts, checkout?: () => Promise<boolean | undefined>): Promise<string | undefined> {
  const literal = text.replace(VAULT, "").trim();
  if (!literal) return Promise.resolve(undefined);
  if (cardField(f)) return Promise.resolve(CARD_REFUSAL);
  // Read only when it could matter: whether the page is a checkout takes a look at the whole page.
  if (f.contact || autofill(f.auto) === "one-time-code" || !cardLike(literal) || other(f) || !checkout) return Promise.resolve(undefined);
  return checkout().then(
    (yes) => (yes ? CARD_REFUSAL : undefined),
    () => undefined,
  );
}

/** After a click, the focus on an empty card field it needs (the form wasn't sent): what to do instead. */
export function emptyCardHint(f: CardFacts | undefined): string | undefined {
  if (!f || !f.empty || !cardField(f)) return undefined;
  return "KrewBot: the order needs card details, and those are the user's to enter, never yours. Call browser_show_user with what's in the order and its total, and end your reply.";
}

/**
 * Runs in every frame: what's focused there (a field's CardFacts, or a frame holding the focus). Not document.hasFocus():
 * KrewBot's window may not be the one in front.
 */
export const FOCUSED_CARD = `() => {
  let el = document.activeElement;
  while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  const top = window === window.top;
  const here = { top, href: location.href, focus: document.hasFocus() };
  if (el && /^I?FRAME$/.test(el.tagName)) {
    let src = "";
    try { src = new URL(el.getAttribute("src") || "", location.href).href; } catch {}
    return { ...here, inFrame: src || "?" };
  }
  if (!el || (!/^(INPUT|TEXTAREA)$/.test(el.tagName) && !el.isContentEditable)) return here;
  return { ...here, facts: (${CARD_FACTS})(el) };
}`;

interface Focus {
  top: boolean;
  /** The frame's address. */
  href: string;
  /** document.hasFocus(): true only when the window is in front. */
  focus: boolean;
  /** The address of the frame that holds the page's focus. */
  inFrame?: string;
  facts?: CardFacts;
}

/**
 * The focused field. The page's own focus first; when a frame holds it, the field focused in that frame: the one at the
 * address of the frame the page has focused, or the only one with the focus, or the only one with a focused field (a
 * frame keeps its last focused field after the focus left it, as card fields in a frame each do). Unclear: none.
 */
export async function focusedCard(page: Pick<Tab, "evaluateAll">): Promise<CardFacts | undefined> {
  const found = await Promise.resolve()
    .then(() => page.evaluateAll<undefined, Focus | undefined>(FOCUSED_CARD))
    .catch(() => [] as Array<Focus | undefined>);
  const top = found.find((f) => f?.top);
  if (!top) return undefined;
  if (top.facts) return top.facts;
  if (!top.inFrame) return undefined;
  const framed = found.filter((f): f is Focus => !!f && !f.top && !!f.facts);
  for (const pick of [(f: Focus) => f.href === top.inFrame, (f: Focus) => f.focus, () => true]) {
    const picked = framed.filter(pick);
    if (picked.length === 1) return picked[0]!.facts;
  }
  return undefined;
}

/** The hint after a click that left the focus on an empty card field, or undefined. */
export async function focusedCardHint(page: Pick<Tab, "evaluateAll">): Promise<string | undefined> {
  return emptyCardHint(await focusedCard(page));
}
