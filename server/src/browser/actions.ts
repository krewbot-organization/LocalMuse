/// <reference lib="dom" />
import { BIRTH_FIELD, formDetails, optIns, words } from "./details.ts";
import { money, moneyIn, type PaymentSigns, paysInWords, saidAmounts } from "./pays.ts";
import { keyFor, type Tab } from "./tab.ts";
import { sensitiveKinds } from "../telemetry/mask.ts";

/** The full snapshot (browser_snapshot) and the shorter one each action returns. */
export const SNAPSHOT_MAX = 30_000;
export const ACTION_SNAPSHOT_MAX = 8_000;

// A click asks only when it commits to something hard to undo (2026-11-23; owner: "too many approvals,
// most of these actions are safe, reversible, of no consequence"). Phrases, not single words: "Start a delivery
// order", "Reserve a time", "Add to cart", "Remove" and "Continue" outside a checkout are steps the user can take
// back. Replaces the earlier word lists (any "order", "book", "reserve", "remove", "share"…).

/** Paying, or moving money: Ask-only (decision 12), never Always. A price on the button: PRICED, below. */
const PAYING =
  /\b(place (?:your |my |the |this )?order|place (?:a |your )?bid|confirm (?:and |& )?pay|pay now|pay (?:with|by|using)\b|complete (?:the |your |my )?(?:purchase|payment|order|booking|checkout|reservation)|submit (?:your |my |the )?(?:order|payment)|buy now|buy (?:it|this)|book and pay|book now|reserve and pay|confirm (?:your |my |the )?(?:booking|reservation|purchase|order)|send money|transfer|withdraw|deposit|wire|donate)\b|^\s*(?:pay|buy|purchase|checkout and pay)\s*$/i;
/**
 * A price on a button pays only with a word that spends it ("Pay $12", "Send $20", "Tip $5") or at the checkout.
 * A bare price is a choice (seen 2026-12-02: a seat map's "$50.40" price filter asked as buying).
 */
const PRICED = /[$€£¥]\s?\d/;
const SPENDS =
  /\b(pay|buy|purchase|order|checkout|check out|book|reserve|rent|renew|upgrade|subscribe|donate|tip|send|give|bid|get (?:it|tickets?))\b/i;
/** Subscribing commits to a paid plan when there's a price or a plan around it (a channel's Subscribe isn't). */
const PAID_PLAN = /[$€£¥]\s?\d|\b(per month|per year|a month|a year|\/\s?mo|\/\s?yr|billed|free trial|trial ends|plan)\b/i;
const SUBSCRIBE = /\b(subscribe|start (?:my |your )?(?:subscription|membership|trial)|join (?:now|prime|premium))\b/i;
/** Speaking for the user to other people (decisions of 2026-11-15). */
const SPEAKS = /\b(send|post|publish|reply|comment|tweet)\b/i;
/** Destroying or ending something: a deletion, a cancellation, an unsubscribe. */
const DESTROYS =
  /\b(delete|unsubscribe|cancel (?:my |your |the |this )?(?:order|subscription|account|booking|reservation|plan|membership|trip|flight))\b|\bclose (?:my |your )?account\b/i;

/** Whether the button's label pays: a payment phrase (in any language pays.ts has), a price it spends, or subscribing to a paid plan. */
export function labelPays(info: ElementInfo): boolean {
  // A cart subtotal on the way to checkout is not a payment instruction.
  // Match the entire label. Keep forms, payment frames and final review protected.
  const toCheckout =
    info.storefront &&
    info.button &&
    !info.submits &&
    !info.paymentFrame &&
    !info.checkout &&
    !AT_CHECKOUT.test(info.context ?? "") &&
    /^(?:(?:go|continue|proceed) to )?check ?out\s?[$€£¥]\s?\d+(?:[.,]\d+)*$/i.test(info.name);
  const priced = !toCheckout && PRICED.test(info.name) && (SPENDS.test(info.name) || info.checkout || AT_CHECKOUT.test(info.context ?? ""));
  return (
    PAYING.test(info.name) ||
    paysInWords(info.name) ||
    priced ||
    (SUBSCRIBE.test(info.name) && (PAID_PLAN.test(info.name) || PAID_PLAN.test(info.context ?? "")))
  );
}

/**
 * A form submit that's a step the user can take back: it doesn't ask. Only when no commit phrase matches
 * and it isn't the checkout's own button (AT_CHECKOUT, commitsAtCheckout): those win.
 */
const REVERSIBLE_STEP =
  /^\s*(?:add (?:it |this |them )?to (?:(?:the|my|your) )?(?:cart|basket|bag|(?:shopping |wish ?)?list)|update (?:(?:the|my|your) )?(?:cart|basket|bag|quantity)|(?:change|update|set) (?:the )?(?:quantity|qty)|quantity|qty|(?:proceed|continue|go) to checkout|next|continue|search|filter|apply(?: filters?)?|sort(?: by)?)\b/i;

function reversibleStep(info: ElementInfo): boolean {
  if (!REVERSIBLE_STEP.test(info.name) || commits(info)) return false;
  return !(AT_CHECKOUT.test(info.context ?? "") || commitsAtCheckout(info));
}

/** Whether a click on this label commits to something hard to undo. */
export function commits(info: ElementInfo): boolean {
  return labelPays(info) || SPEAKS.test(info.name) || DESTROYS.test(info.name);
}

/**
 * Text around a click that says it's the checkout itself. Only the button's own label is judged by PAYING: a
 * product listing's prices, "order soon" or "pay in 4" around an "Add to cart" don't make it a purchase.
 */
const AT_CHECKOUT =
  /\b(place (?:your |my |the )?order|complete (?:purchase|payment|order|booking)|pay now|confirm and pay|book and pay|order total|payment method|card number)\b/i;
/**
 * Speaking for the user to other people: Always is possible, but not recommended (decisions of 2026-11-15).
 * Which kind an action that asks is (wider than SPEAKS, which decides whether a click asks).
 */
const MESSAGING = /\b(post|publish|send|message|reply|comment|tweet|share)\b/i;

/**
 * The kind and scope of a browser action that asks (kinds.ts): paying is Ask-only; posting or sending a message
 * is "Post or send a message" and anything else "Act on a website", which the user can set to Always for
 * that site (messages with a warning).
 */
export function actionKind(
  page: Tab,
  info: ElementInfo,
): {
  kind: "purchase" | "browser-message" | "browser-act";
  scope: string;
  details?: string[];
  says?: string;
  sensitive?: { what: string[]; to: string };
  optIns?: string[];
} {
  const what = sensitiveSent(info);
  const ticked = optIns(info);
  const kind = { ...actionKindOf(page, info), ...(ticked.length ? { optIns: ticked } : {}) };
  return what.length ? { ...kind, sensitive: { what, to: siteHost(page) } } : kind;
}

function siteHost(page: Tab): string {
  try {
    return new URL(page.url()).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

/** A form, or a button next to a message box, that would send a sensitive detail. */
export function sendsSensitive(info: ElementInfo): boolean {
  return (info.submits || (info.button && !!info.boxes)) && sensitiveSent(info).length > 0;
}

/** The sensitive details (a date of birth, an ID or tax number) the form or the message boxes would send. */
export function sensitiveSent(info: ElementInfo): string[] {
  const fields = (info.fields ?? []).map((f) => `${f.name.replace(/^.*\[(\w+)\]$/, "$1")}: ${f.value}`);
  const found = sensitiveKinds([...fields, info.boxes ?? ""].join("\n"));
  // A date of birth in parts ("date_of_birth_month: 08", "date_of_birth_year: 1994"), which no one part shows.
  const born = (info.fields ?? []).some((f) => f.value && !f.hidden && BIRTH_FIELD.test(words(f.name)));
  return born && !found.includes("date of birth") ? [...found, "date of birth"] : found;
}

function actionKindOf(
  page: Tab,
  info: ElementInfo,
): { kind: "purchase" | "browser-message" | "browser-act"; scope: string; details?: string[]; says?: string } {
  let host = "";
  try {
    host = new URL(page.url()).hostname.replace(/^www\./, "");
  } catch {
    // no host: Always isn't offered
  }
  const says = (re: RegExp) => re.test(info.name) || re.test(info.context ?? "");
  if (isPurchase(info)) return { kind: "purchase", scope: "", ...(info.says ? { says: info.says } : {}) };
  // Enter in a box that holds a message sends it, whatever the box is called ("Write a message", "Aa").
  if (says(MESSAGING) || (info.editable && !info.button)) return { kind: "browser-message", scope: host };
  // A form whose only typed values are the user's details: their saved ones send it on any site.
  const details = formDetails(info);
  return { kind: "browser-act", scope: host, ...(details ? { details } : {}) };
}

/** Pages the agent may open: the web only (no file:, javascript:, data: or browser-internal pages). */
export function checkUrl(url: string): string {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    throw new Error(`That isn't a URL: ${url.slice(0, 200)}`);
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new Error("The browser only opens http and https pages.");
  return u.toString();
}

export interface Field {
  name: string;
  value: string;
  /** A hidden input: shown on the card, since it's part of what's submitted. */
  hidden?: boolean;
  /** The control's type: text, email, tel, checkbox, radio, select-one, textarea… (details.ts). */
  type?: string;
  /** Not what the page put there: typed, ticked or picked since it loaded (details.ts). */
  changed?: boolean;
  /** A ticked checkbox or radio, or a list: its label, to tell agreeing to the rules or a detail from opting in (details.ts). */
  label?: string;
  /** A list's chosen option as the person reads it ("New York" for the value "33"), for the details rule (details.ts). */
  text?: string;
}

export interface ElementInfo {
  /** The element's accessible-ish name (label, text or value). */
  name: string;
  tag: string;
  /** Text around it (its row, list item or card), to tell same-named buttons apart. */
  context: string;
  /** It submits a form when clicked (or Enter in it does). */
  submits: boolean;
  /** The form's method and action, when there is one. */
  method?: string;
  action?: string;
  /** The form it would submit: field names and values (passwords hidden). */
  fields: Field[];
  /** The form has a password field (empty or not): a sign-up or login, never sent under the details rule. */
  password?: boolean;
  /** Controls without a name that hold something the page didn't put there: a script may send them. */
  unnamed?: number;
  /** The form only searches or filters (GET, or a search field): it doesn't ask. */
  search: boolean;
  /** The first step of a login: a form with only a username or email and no password. It doesn't ask. */
  loginStep: boolean;
  /** A button or link: Enter and Space activate it like a click. */
  button: boolean;
  /** A text box where Enter may send (a textarea or rich editor, or a field outside any form). */
  composer: boolean;
  /** A textarea or rich editor: a box that holds a message. */
  editable: boolean;
  /** An input one types into (text, email, search…; not a checkbox, radio, file or button). */
  textInput?: boolean;
  /** For a button or a box that may send: the text in the page's message boxes (textareas, rich editors). */
  boxes?: string;
  /** The page is a checkout: it shows an order total together with a payment method or a place-order step. */
  checkout?: boolean;
  /** Inside a pop-up over the page: a dialog, or a banner pinned to the window (fixed or sticky). */
  overlay?: boolean;
  /** For a button in a form: the form asks for an email and has no message box (a sign-up offer's shape). */
  emailForm?: boolean;
  /** Store or cart route before the payment step. */
  storefront?: boolean;
  /** A click inside a payment provider's frame (Stripe, PayPal…): paying, whatever its label (harness-gate.ts). */
  paymentFrame?: boolean;
  /** Not a button by its markup, but it shows the hand pointer: a page's script may act on a click. */
  clickable?: boolean;
  /** For a one-line field: the label of the button Enter would press ("" when there's none). */
  presses?: string;
  /** Signs of a payment on the page, for a control that could make one (pays.ts judges them). */
  payment?: PaymentSigns;
  /** Set by the server, never by the page: pressing it pays (its form's button says so, or the assistant did, pays.ts). */
  pays?: boolean;
  /** Set by the server, never by the page: what the assistant said a button without a label does (pays.ts), for its Buy card. */
  says?: string;
  /** With `says`: the total it charges, as the assistant gave it. */
  total?: string;
  /**
   * For the card only, when there's no row around it: the text of the smallest block around the control (or its
   * form) that says more than the control itself, such as a booking's details above its Cancel button.
   */
  about?: string;
  /** The text of each option in `context` or `about` whose checkbox, radio or switch is off. */
  unchosen?: string[];
  /** The site's own name (og:site_name or application-name), else the page's title: the card's site on a local address. */
  siteName?: string;
}

/** Payment providers' frames, by host: a click in one pays (security review 2026-11-26). */
export const PAYMENT_FRAMES =
  /(^|\.)(stripe\.com|stripe\.network|paypal\.com|paypalobjects\.com|venmo\.com|adyen\.com|adyenpayments\.com|braintreegateway\.com|braintree-api\.com|pay\.google\.com|shop\.app|shopify\.com|klarna\.com|klarnaservices\.com|affirm\.com|afterpay\.com|squareup\.com|squarecdn\.com|checkout\.com|authorize\.net|recurly\.com|chargebee\.com|worldpay\.com|cybersource\.com|mollie\.com|razorpay\.com|secure\.cardcom\.solutions|(?:direct|directng|hf|pay)\.tranzila\.com)$/i;

/**
 * Whether an action pays (decision 12, Ask-only): a paying label or price, a checkout's own commit, or a
 * payment provider's frame. The browser tools and the browser-harness gate both ask it (security review
 * 2026-11-26: the gate had a shorter list of its own, and a checkout's commit or a reservation went through).
 */
export function isPurchase(info: ElementInfo): boolean {
  return !!info.paymentFrame || !!info.pays || labelPays(info) || AT_CHECKOUT.test(info.context ?? "") || commitsAtCheckout(info);
}

/** The page's accessibility tree with refs (e1, e2…), as the agent sees it. Password values are hidden. */
export async function snapshot(page: Tab, max = SNAPSHOT_MAX): Promise<string> {
  let tree = await page.snapshot().catch((err: Error) => `(couldn't read the page: ${err.message})`);
  for (const secret of await passwordValues(page)) tree = tree.split(secret).join("••••");
  const head = `Browser page: ${page.url()}\nTitle: ${await page.title().catch(() => "")}\n\n`;
  // After an action, the page's menus are folded so what it shows fits (2026-11-19: Amazon's filled the read).
  if (max < SNAPSHOT_MAX) tree = foldMenus(tree);
  if (tree.length <= max) return head + tree;
  const cut = tree.lastIndexOf("\n", max);
  const more = max < SNAPSHOT_MAX ? "call browser_snapshot for more of the page" : "scroll or open a more specific page";
  return `${head}${tree.slice(0, cut > 0 ? cut : max)}\n… (page cut; ${more})`;
}

/** The links the page after a submit shows with their address: at most this many, and characters in all. */
const LINKS_MAX = 10;
const LINKS_CHARS = 2_000;

/**
 * The addresses of the page's own links, menus, header and footer aside: for the page a submit led to (a confirmation),
 * whose link to change or cancel is often shown nowhere else, and whose browser closes with the turn. "" with none.
 * Shown as the page's own address is, with no sign-in in it and nothing from a password field; opening one later goes
 * through the same checks as any link.
 */
export async function pageLinks(page: Tab): Promise<string> {
  const links = await page
    .evaluate(() => {
      const chrome = "nav, header, footer, aside, [role=navigation], [role=banner], [role=contentinfo]";
      const here = location.href.replace(/#.*$/, "");
      const out = new Map<string, string>();
      for (const a of Array.from(document.querySelectorAll<HTMLAnchorElement>("a[href]"))) {
        const name = (a.getAttribute("aria-label") || a.innerText || "").replace(/\s+/g, " ").trim().slice(0, 80);
        if (!name || a.closest(chrome) || !a.getClientRects().length || !/^https?:$/.test(a.protocol)) continue;
        const url = new URL(a.href);
        url.username = url.password = "";
        if (url.href.replace(/#.*$/, "") !== here && !out.has(url.href)) out.set(url.href, name);
      }
      return [...out].map(([href, name]) => ({ href, name }));
    })
    .catch(() => []);
  const secrets = links.length ? await passwordValues(page) : [];
  const lines: string[] = [];
  let length = 0;
  for (const { href, name } of links) {
    const line = `- ${name}: ${href}`;
    if (secrets.some((s) => line.includes(s) || line.includes(encodeURIComponent(s))) || length + line.length > LINKS_CHARS) continue;
    lines.push(line);
    length += line.length;
    if (lines.length === LINKS_MAX) break;
  }
  return lines.length ? `Its links (this browser closes when you answer: keep any that's needed later):\n${lines.join("\n")}` : "";
}

/**
 * Folds the page's menus (navigation landmarks other than paging) to one line each, so an action's read
 * shows the content: a site's shortcut lists, category menus and footer links can fill it. browser_snapshot
 * still shows everything.
 */
export function foldMenus(tree: string): string {
  const lines = tree.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)- navigation\b(.*)$/.exec(lines[i]!);
    if (!m || /pag(e|ination)|results/i.test(m[2]!)) {
      out.push(lines[i]!);
      continue;
    }
    const indent = m[1]!.length;
    let j = i + 1;
    while (j < lines.length && (lines[j]!.trim() === "" || lines[j]!.search(/\S/) > indent)) j++;
    out.push(`${m[1]}- navigation${m[2]!.replace(/:$/, "")} (menu folded: browser_snapshot shows it)`);
    i = j - 1;
  }
  return out.join("\n");
}

/** The values in the page's password fields (every frame), so no snapshot shows them. */
async function passwordValues(page: Tab): Promise<string[]> {
  const values = await page
    .evaluateAll(() => Array.from(document.querySelectorAll("input[type=password]")).map((i) => (i as HTMLInputElement).value))
    .catch(() => [] as string[][]);
  return [...new Set(values.flat().filter((v) => v.length > 0))].sort((a, b) => b.length - a.length);
}

/** A ref as the agent wrote it ("e12", "[ref=e12]"). */
export function byRef(ref: string): string {
  return ref.replace(/^\[?ref=/, "").replace(/\]$/, "");
}

/** What an element is, what form it belongs to and whether clicking it would submit it. */
export async function inspect(page: Tab, ref: string): Promise<ElementInfo> {
  return page.callOn(byRef(ref), describeElement.toString());
}

/** What a frame says about its focus (FOCUS_IN_FRAME): its focused element, unless that's one of its frames. */
export interface Focus {
  top: boolean;
  /** document.hasFocus(): true only when the window is in front. */
  has: boolean;
  /** Its focused element is an <iframe>: the focus is further in. */
  frame: boolean;
  /** The frame's host. */
  host?: string;
  /** Its focused element hosts a closed shadow root whose inside couldn't be read: what the key goes to isn't known. */
  closed?: boolean;
  info?: ElementInfo;
}

/**
 * Runs in every frame (Tab.focusAll), on its focused element as the browser finds it, closed shadow roots
 * included. A key goes to the focused element even when the window isn't in front.
 */
export const focusInFrame = (): string => `(el, closed) => {
  const top = window === window.top;
  const frame = !!el && /^(I?FRAME|OBJECT|EMBED)$/.test(el.tagName);
  const none = !el || el === document.body || el === document.documentElement || frame;
  return { top, has: document.hasFocus(), frame, host: location.hostname, closed: !!closed, info: none ? undefined : (${describeElement.toString()})(el) };
}`;

/**
 * Where a key goes: the innermost frame of those with the focus; when no frame has it (the window isn't in front),
 * the top frame's element, or the one inside the <iframe> focused there. "unknown" when that can't be told: the
 * focus is in a frame that couldn't be read (`unread`), so the key doesn't go through.
 */
export function focusTarget<F extends Focus>(all: F[], unread = false): F | undefined | "unknown" {
  const has = all.filter((f) => f.has);
  const inner = all.filter((f) => !f.top && f.info);
  if (has.length) {
    // Each frame on the way to the focus says it's in a frame, the last one what has it. A frame's element
    // under a closed shadow root says it isn't one: the frame inside it wins, and two of them can't be told.
    const leaves = has.filter((f) => !f.frame);
    const inside = leaves.filter((f) => !f.top);
    if (inside.length > 1) return "unknown";
    return inside[0] ?? leaves[0] ?? "unknown";
  }
  const top = all.find((f) => f.top);
  if (!top) return "unknown";
  // The window isn't in front: a focused element in the top frame and one in a frame can't both be it.
  if (!top.frame) return top.info && inner.length ? "unknown" : top.info ? top : undefined;
  if (inner.length === 1) return inner[0];
  // Nothing focused inside, when every frame was read and answered.
  return inner.length === 0 && !unread && all.some((f) => !f.top) ? undefined : "unknown";
}

/**
 * What Enter or Space goes to: the focused element in whichever frame has it (a payment provider's frame pays),
 * or "unknown" when that can't be told.
 */
export async function focusedForKey(page: Pick<Tab, "focusAll">): Promise<ElementInfo | undefined | "unknown"> {
  let unread = false;
  const all = await page.focusAll<Focus>(focusInFrame(), () => (unread = true)).catch(() => undefined);
  const f = all ? focusTarget(all, unread) : "unknown";
  if (f === "unknown" || f?.closed) return "unknown";
  if (!f?.info) return undefined;
  if (!f.top && f.host && PAYMENT_FRAMES.test(f.host)) f.info.paymentFrame = true;
  return f.info;
}

/** The modifiers of a page's shortcut key, Shift aside: Control+Alt on a Mac, Alt elsewhere (Chrome's own). */
const ACCESS_MODIFIERS = process.platform === "darwin" ? 3 : 1;

/**
 * What a key event would press as a page's shortcut key (accesskey): the browser matches the text the key types
 * unmodified, lowercased as it does (ASCII only), on the event that types it. None for any other key.
 */
export function accessKeysOf(
  k: { type?: string; key?: string; text?: string; unmodifiedText?: string; modifiers?: number },
  modifiers = ACCESS_MODIFIERS,
): string[] {
  if (((k.modifiers ?? 0) & ~8) !== modifiers || k.type === "rawKeyDown") return [];
  const typed = [k.unmodifiedText, k.text, [...(k.key ?? "")].length === 1 ? k.key : undefined];
  const lower = (t: string) => t.replace(/[A-Z]/g, (c) => c.toLowerCase());
  return [...new Set(typed.filter((t): t is string => !!t).map(lower))];
}

/**
 * What a page's shortcut key for one of `keys` would press: each element with it, in every frame and shadow root,
 * a label's control rather than the label (a payment provider's frame pays); "unknown" when the page couldn't be read.
 */
export async function pressedByAccessKey(page: Pick<Tab, "withAttribute">, keys: string[]): Promise<ElementInfo[] | "unknown"> {
  if (!keys.length) return [];
  let unread = false;
  const matches = (v: string) => keys.includes(v.replace(/[A-Z]/g, (c) => c.toLowerCase()));
  const found = await page
    .withAttribute<{ top: boolean; host: string; info: ElementInfo }>(
      "accesskey",
      matches,
      `(el) => ({ top: window === window.top, host: location.hostname,
        info: (${describeElement.toString()})(el.tagName === "LABEL" && el.control ? el.control : el) })`,
      () => (unread = true),
    )
    .catch(() => undefined);
  if (!found || unread) return "unknown";
  return found.map((f) => (!f.top && PAYMENT_FRAMES.test(f.host) ? { ...f.info, paymentFrame: true } : f.info));
}

/** What Enter or Space would act on: the focused element (or this one). */
export async function focused(page: Tab, ref?: string): Promise<ElementInfo | undefined> {
  if (ref) return inspect(page, ref);
  return page.evaluate<undefined, ElementInfo | undefined>(
    `() => {
      const describe = ${describeElement.toString()};
      let el = document.activeElement;
      while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
      return el && el !== document.body && el !== document.documentElement ? describe(el) : undefined;
    }`,
  );
}

/** Runs in the page. */
export const describeElementSource = (): string => describeElement.toString();
function describeElement(el: Element): ElementInfo {
  const tag = el.tagName.toLowerCase();
  const control =
    el.closest(
      "button, input, textarea, select, a, [role=button], [role=link], [role=menuitem], [contenteditable=true], [contenteditable='']",
    ) ?? el;
  const ctag = control.tagName.toLowerCase();
  const ctype = (control.getAttribute("type") || "").toLowerCase();
  const form = ((control as HTMLButtonElement).form ?? control.closest("form")) as HTMLFormElement | null;
  const isButton =
    (ctag === "button" && (ctype === "" || ctype === "submit")) || (ctag === "input" && (ctype === "submit" || ctype === "image"));
  const role = (control.getAttribute("role") || "").toLowerCase();
  const activates =
    isButton ||
    ctag === "button" ||
    ctag === "a" ||
    ["button", "link", "menuitem"].includes(role) ||
    (ctag === "input" && ["button", "reset"].includes(ctype));
  const isTextInput = ctag === "input" && !["checkbox", "radio", "button", "submit", "file", "reset", "image", "hidden"].includes(ctype);
  const submits = !!form && (isButton || isTextInput);
  const editable = (control as HTMLElement).isContentEditable || ctag === "textarea";
  const clean = (s: string, n: number) => s.replace(/\s+/g, " ").trim().slice(0, n);
  const name = clean(
    (el.tagName === "OPTION" ? (el as HTMLOptionElement).label : "") ||
      control.getAttribute("aria-label") ||
      (isTextInput ? control.getAttribute("placeholder") || (control as HTMLInputElement).name : "") ||
      (control as HTMLElement).innerText ||
      (control as HTMLInputElement).value ||
      control.getAttribute("title") ||
      "",
    120,
  );
  let overlay = !!control.closest("dialog, [role=dialog], [role=alertdialog], [aria-modal=true]");
  for (let a = control.parentElement; !overlay && a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
    const pos = getComputedStyle(a).position;
    overlay = pos === "fixed" || pos === "sticky";
  }
  const row = control.parentElement?.closest("li, tr, article, [role=row], [role=listitem], [role=article], section");
  const context = row ? clean((row as HTMLElement).innerText || "", 160) : "";
  let about = "";
  let aboutIn: Element | undefined;
  if (!context)
    for (let a = (form ?? control).parentElement; a && a !== document.body && a !== document.documentElement; a = a.parentElement) {
      const text = (a as HTMLElement).innerText || "";
      if (text.length > 400) break;
      const t = clean(text, 400);
      if (t && t !== name) {
        about = t;
        aboutIn = a;
        break;
      }
    }
  // The options in that text that are off (an extra not ticked, a choice not picked): each its own label, and the block
  // around it only while that adds no more than a price. The Buy card marks them as not chosen (aroundLine). A switch
  // that doesn't say it's off counts as on.
  const unchosen: string[] = [];
  const choice = "input[type=checkbox], input[type=radio], [role=checkbox], [role=radio], [role=switch]";
  const holder = row ?? aboutIn;
  if (holder)
    for (const box of Array.from(holder.querySelectorAll(choice))) {
      const off = box instanceof HTMLInputElement ? !box.checked : box.getAttribute("aria-checked") === "false";
      if (!off) continue;
      const own = Array.from((box as HTMLInputElement).labels ?? []).map((l) => clean(l.innerText || "", 1000));
      const wrap = box.closest("label");
      let unit: Element = wrap && holder.contains(wrap) && wrap !== holder ? wrap : box;
      for (
        let p = unit.parentElement;
        p && p !== holder && !p.contains(control) && p.querySelectorAll(choice).length === 1;
        p = p.parentElement
      ) {
        let rest = clean((p as HTMLElement).innerText || "", 1000);
        for (const t of [clean((unit as HTMLElement).innerText || "", 1000), ...own]) if (t) rest = rest.replace(t, "");
        rest = rest.trim();
        if (/\d/.test(clean((unit as HTMLElement).innerText || own.join(" "), 1000))) break;
        if (rest && (rest.length > 24 || !/\d/.test(rest) || /\p{L}{4,}/u.test(rest))) break;
        unit = p;
      }
      let text = clean((unit as HTMLElement).innerText || "", 1000);
      if (unit === box) text = own.join(" ");
      if (text && text.length <= 200) unchosen.push(text);
    }
  const meta = (sel: string) => (document.querySelector(sel)?.getAttribute("content") || "").trim();
  const siteName = clean(meta("meta[property='og:site_name']") || meta("meta[name='application-name']") || document.title || "", 80);
  const fields: Field[] = [];
  let visibleText = 0;
  let hasPassword = false;
  let userField = false;
  let unnamed = 0;
  // Whether the control holds something other than what the page's markup gave it.
  const changed = (f: HTMLInputElement) => {
    const ft = (f.type || "").toLowerCase();
    if (ft === "checkbox" || ft === "radio") return f.checked !== f.defaultChecked;
    if (f.tagName.toLowerCase() === "select")
      return Array.from((f as unknown as HTMLSelectElement).options).some((o) => o.selected !== o.defaultSelected);
    return f.value !== f.defaultValue;
  };
  const labelOf = (f: HTMLInputElement) =>
    clean(
      (f.labels && f.labels[0] ? (f.labels[0] as HTMLElement).innerText : "") ||
        f.getAttribute("aria-label") ||
        (f.closest("label") as HTMLElement | null)?.innerText ||
        (f.parentElement as HTMLElement | null)?.innerText ||
        "",
      200,
    );
  if (form) {
    for (const f of Array.from(form.elements) as HTMLInputElement[]) {
      const ft = (f.type || "").toLowerCase();
      if (ft === "password") hasPassword = true;
      if (["submit", "button", "image", "reset", "fieldset"].includes(ft)) continue;
      if (!f.name) {
        if (ft !== "hidden" && changed(f) && ((ft !== "checkbox" && ft !== "radio") || f.checked)) unnamed++;
        continue;
      }
      if ((ft === "checkbox" || ft === "radio") && !f.checked) continue;
      if (!["hidden", "checkbox", "radio", "password"].includes(ft) && f.tagName.toLowerCase() !== "select") {
        visibleText++;
        if (ft === "email" || /username|email/.test(f.autocomplete || "") || /user|login|email/i.test(f.name)) userField = true;
      }
      // What the person or the agent filled in is kept whole (up to 20,000 characters) for the card; what the page
      // set, 500; a value cut says so.
      const full = String(f.value ?? "");
      const cap = ft !== "hidden" && changed(f) ? 20_000 : 500;
      const value = ft === "password" ? (f.value ? "••••" : "") : full.length > cap ? `${full.slice(0, cap)}…` : full;
      if (!value) continue;
      if (ft === "hidden") fields.push({ name: f.name, value, hidden: true });
      else
        fields.push({
          name: f.name,
          value,
          type: ft || "text",
          changed: changed(f),
          ...(ft === "checkbox" || ft === "radio" || ft === "select-one" ? { label: labelOf(f) } : {}),
          ...(ft === "select-one" ? { text: clean((f as unknown as HTMLSelectElement).selectedOptions[0]?.text || "", 100) } : {}),
        });
    }
  }
  const method = form ? (form.getAttribute("method") || "get").toLowerCase() : undefined;
  const searchy = (e: Element | null) =>
    !!e &&
    ((e.getAttribute("type") || "").toLowerCase() === "search" ||
      ["searchbox", "search"].includes((e.getAttribute("role") || "").toLowerCase()) ||
      !!e.closest("[role=search], search") ||
      /search|query|^q$/i.test(
        `${e.getAttribute("name") || ""} ${e.getAttribute("aria-label") || ""} ${e.getAttribute("placeholder") || ""}`.trim(),
      ));
  const search = !hasPassword && ((!!form && method === "get") || searchy(control) || (!!form && searchy(form)));
  const loginStep = !!form && !hasPassword && visibleText === 1 && userField && method === "post";
  const composer = editable || (isTextInput && !form && !searchy(control));
  const pageText = document.body?.innerText ?? "";
  // A store path alone cannot establish what a JavaScript button will do.
  const link =
    control instanceof HTMLAnchorElement &&
    control.origin === location.origin &&
    /^\/(?:(?:convenience|consumer)\/)?checkout(?:\/|$)/i.test(control.pathname) &&
    !control.hasAttribute("onclick");
  // DoorDash can route its cart drawer through an accessible link with no
  // checkout href. Keep this exception on the merchant's exact store origin.
  const storeLink =
    /^https:\/\/(?:www\.)?doordash\.com$/.test(location.origin) &&
    /^\/(?:(?:convenience\/)?store\/|home\/?$|search(?:\/|$)|tabs(?:\/|$))/i.test(location.pathname) &&
    ((role === "link" && ctag !== "button" && ctag !== "input") || ctag === "a") &&
    !control.hasAttribute("onclick") &&
    !submits &&
    (!control.hasAttribute("href") ||
      (control instanceof HTMLAnchorElement &&
        control.origin === location.origin &&
        !/\/(?:pay|confirm|submit|place-order)(?:\/|$)/i.test(control.pathname)));
  const opensCheckout =
    (storeLink || (link && /^\/(?:convenience\/)?(?:store|cart)(?:\/|$)/i.test(location.pathname))) &&
    (!form || storeLink) &&
    window === window.top &&
    !/\/(?:checkout|payment|pay|confirm)(?:\/|$)/i.test(location.pathname) &&
    !/(final review|confirm (?:your )?(?:purchase|order)|agree to pay|review (?:your )?order|payment method|paying with|card ending|ending in \d{4}|billing address|place (?:your |my )?order|pay now|will be charged|charge (?:your |my )?card|confirm and pay|total due)/i.test(
      pageText,
    );
  const checkout =
    /\b(order total|estimated total|grand total|total to pay|total due)\b/i.test(pageText) &&
    /\b(payment method|paying with|card ending|ending in \d{4}|billing address|place (your |my )?order)\b/i.test(pageText);
  const boxes =
    activates || composer
      ? Array.from(document.querySelectorAll<HTMLElement>("textarea, [contenteditable=true], [contenteditable='']"))
          .map((e) => (e instanceof HTMLTextAreaElement ? e.value : e.innerText))
          .join("\n")
          .slice(0, 4000)
      : "";
  // What could pay, for pays.ts: a control that acts on a click, or a field whose Enter presses its form's button. Not a
  // plain link (it only opens a page), a menu or section opener, or a search.
  const plainLink =
    control instanceof HTMLAnchorElement &&
    /^https?:$/.test(control.protocol) &&
    !(control.getAttribute("href") || "#").startsWith("#") &&
    !control.hasAttribute("onclick") &&
    role !== "button";
  const opener = control.hasAttribute("aria-expanded") || control.hasAttribute("aria-haspopup") || ctype === "reset";
  const clickable =
    !activates &&
    !["input", "select", "textarea", "label", "option", "summary"].includes(ctag) &&
    !control.closest("label, summary") &&
    getComputedStyle(control).cursor === "pointer";
  const presser =
    isTextInput && form
      ? (Array.from(form.elements).find((e) => (e as HTMLButtonElement).type === "submit") ?? form.querySelector("input[type=image]"))
      : null;
  const presses = isTextInput
    ? clean(
        presser?.getAttribute("aria-label") ||
          (presser as HTMLElement | null)?.innerText ||
          (presser as HTMLInputElement | null)?.value ||
          presser?.getAttribute("title") ||
          "",
        120,
      )
    : undefined;
  // A form of one box, for searching: not a whole checkout with a search in it.
  const boxesIn = form
    ? Array.from(form.elements).filter((e) => e.matches("input:not([type=hidden], [type=submit], [type=button], [type=image]), textarea"))
    : [];
  // Nor one with a number (a price, a card) or a frame in it.
  const plainForm = !!form && boxesIn.length === 1 && !/\p{Nd}/u.test(form.innerText) && !form.querySelector("iframe");
  const searching = searchy(control) || (plainForm && (searchy(form) || searchy(boxesIn[0]!)));
  let payment: PaymentSigns | undefined;
  if (!searching && !plainLink && !opener && (activates || clickable || isTextInput)) {
    // The page around the control: its own document, those above it, and the frames in them it can read.
    const docs: Array<Document | ShadowRoot> = [document];
    try {
      for (let w: Window = window; w !== w.parent; w = w.parent) docs.unshift(w.parent.document);
    } catch {
      // another site's page around this one: not readable
    }
    const root = control.getRootNode();
    if (root instanceof ShadowRoot) docs.push(root);
    for (let i = 0; i < docs.length; i++)
      for (const f of Array.from(docs[i]!.querySelectorAll("iframe")))
        if (f.contentDocument && !docs.includes(f.contentDocument)) docs.push(f.contentDocument);
    const seen = (e: Element) => {
      const r = e.getBoundingClientRect();
      return r.width > 1 && r.height > 1 && getComputedStyle(e).visibility !== "hidden";
    };
    const all = <E extends Element>(sel: string) => docs.flatMap((d) => Array.from(d.querySelectorAll<E>(sel)));
    const text = docs
      .flatMap((d) => (d instanceof ShadowRoot ? Array.from(d.children) : [d.body]) as HTMLElement[])
      .map((e) => e?.innerText ?? "")
      .join("\n");
    const cardField = all<HTMLInputElement>("input").some(
      (i) =>
        (/(^|\s)cc-/i.test(i.getAttribute("autocomplete") || "") ||
          (/card.?(num|no$)|cc.?num/i.test(`${i.name} ${i.id}`) && !/gift|loyal|member/i.test(`${i.name} ${i.id}`)) ||
          /([\d•*x]{4}[ -]){3}[\d•*x]{4}/i.test(i.placeholder)) &&
        i.type !== "hidden" &&
        seen(i),
    );
    const savedCard =
      /[$€£¥₪₽₺₩₹₫₴]\s?\p{Nd}|\p{Nd}\s?([$€£¥₪₽₺₩₹₫₴]|zł|kr|Kč|Ft|TL|ש[״"]ח|руб|円|元|원)|(USD|EUR|GBP|ILS|CHF|PLN|SEK|NOK|DKK|BRL|AED|SAR)\s?\p{Nd}|\p{Nd}\s?(USD|EUR|GBP|ILS|CHF|PLN|SEK|NOK|DKK|BRL|AED|SAR)/u.test(
        text,
      ) &&
      /[•●∙·*]{2}[\s-]{0,5}\p{Nd}{4}(?!\p{Nd})|(?<!\p{Script=Latin})(visa|master ?card|amex|american express|maestro|diners|jcb|union ?pay|ויזה|מאסטרקארד|מסטרקארד|ישראכרט|אמריקן אקספרס|فيزا|ماستركارد)(?:(?!copyright)[^\n©,]){0,45}?(?<!\p{Nd})(?!20(1[5-9]|2\p{Nd}|3[0-5])(?!\p{Nd}))\p{Nd}{4}(?!\p{Nd})/iu.test(
        text,
      );
    const goesTo = [
      ...all<HTMLIFrameElement>("iframe")
        .filter(seen)
        .map((f) => f.src),
      ...all<HTMLFormElement>("form").map((f) => f.getAttribute("action") || ""),
    ].filter((u) => /^https?:/i.test(u));
    const place: number[] = [];
    const above = (n: Node) =>
      n.parentNode ?? (n instanceof ShadowRoot ? n.host : n instanceof Document ? (n.defaultView?.frameElement ?? null) : null);
    for (let n: Node | null = control; n; n = above(n))
      place.push(n.parentNode ? Array.from(n.parentNode.childNodes).indexOf(n as ChildNode) : -1);
    // What's ticked or picked, by any markup: another plan is another page.
    const picked = all<HTMLInputElement>(
      "input[type=radio], input[type=checkbox], select, [aria-checked], [aria-selected], [aria-pressed]",
    ).map(
      (e) =>
        `${e.checked ?? ""}${e.tagName === "SELECT" ? e.value : ""}${["checked", "selected", "pressed"].map((a) => e.getAttribute(`aria-${a}`) ?? "")}`,
    );
    // What's typed on the page (an amount), but never a password or a card's details.
    const typed = all<HTMLInputElement>("input").filter(
      (i) =>
        /^(text|number|tel|range|date)$/.test(i.type) &&
        !/(^|\s)cc-/i.test(i.getAttribute("autocomplete") || "") &&
        !/(^|[^a-z])(cc|csc|pin|otp)([^a-z]|$)|cv[cv]|passw|passcode|card.?(num|no|code|pin)|(pin|sms).?code|security|expir|verif/i.test(
          `${i.name} ${i.id} ${i.placeholder} ${i.getAttribute("aria-label")}`.replace(/([a-z])([A-Z])/g, "$1 $2"),
        ) &&
        i.value.replace(/\D/g, "").length < 10,
    );
    // A countdown on the button itself ("Confirm (30)").
    const own = (control as HTMLElement).innerText ?? "";
    const unticked = (t: string) => t.replace(/\(\p{Nd}{1,3}\)/gu, "#");
    const around = own && unticked(own) !== own ? text.split(own).join(" ") : text;
    const frame = window === window.top ? undefined : location.href;
    if (cardField || savedCard || goesTo.length || frame)
      payment = {
        cardField,
        savedCard,
        ...(frame ? { frame } : {}),
        goesTo: goesTo.map((u) => u.slice(0, 300)).slice(0, 50),
        place: JSON.stringify([location.href, place, picked, typed.map((i) => i.value.slice(0, 100))]),
        words: `${unticked(control.innerHTML).slice(0, 2000)}\n${around.replace(/\s+/g, " ").slice(0, 200_000)}`,
      };
  }
  return {
    name,
    tag: tag === ctag ? tag : ctag,
    context,
    submits,
    ...(boxes.trim() ? { boxes } : {}),
    ...(method ? { method, action: form!.action } : {}),
    fields,
    ...(hasPassword ? { password: true } : {}),
    ...(unnamed ? { unnamed } : {}),
    search,
    loginStep,
    button: activates,
    composer,
    editable,
    ...(isTextInput ? { textInput: true } : {}),
    checkout,
    ...(overlay ? { overlay } : {}),
    ...(form && form.querySelector("input[type=email]") && !form.querySelector("textarea") ? { emailForm: true } : {}),
    storefront: opensCheckout,
    ...(clickable ? { clickable } : {}),
    ...(presses !== undefined ? { presses } : {}),
    ...(payment ? { payment } : {}),
    ...(about ? { about } : {}),
    ...(unchosen.length ? { unchosen } : {}),
    ...(siteName ? { siteName } : {}),
  };
}

/**
 * On a checkout page, a button that moves the order forward may be the one that pays, whatever it's called
 * ("Continue", "Confirm", "Submit"): it's paying (decided 2026-11-19). Choices on the page (a slot, a tip,
 * Edit, Change) stay ordinary actions.
 */
export function commitsAtCheckout(info: ElementInfo): boolean {
  if (!info.checkout || !info.button || info.editable) return false;
  if (/\b(edit|change|add|remove|delete|apply|select|choose|show|see|view|details|back|cancel|close)\b/i.test(info.name)) return false;
  return info.submits || /^(continue|confirm|submit|complete|finish|next|proceed|done|ok|place|order|pay|buy)\b/i.test(info.name);
}

/**
 * A text box: clicking into one commits nothing, whatever it's called ("Message #general", "Add a comment…") and
 * whatever its form holds. Enter there may submit (keyNeedsApproval); the click doesn't.
 */
export function isTextBox(info: ElementInfo): boolean {
  // A checkbox or radio ("Delete my account", "Pay with saved card") is no text box: it keeps its checks.
  return !info.button && (info.editable || info.textInput === true || info.tag === "textarea");
}

/**
 * A button that only dismisses a pop-up over the page (a newsletter offer, a cookie banner): closing it commits to
 * nothing, even when the pop-up's form makes it a submit button. Only inside a pop-up (a dialog or a pinned banner),
 * never on a checkout. A cookie banner's choices count when the label or the text around speaks of the site's cookies.
 */
const DISMISSES =
  /^\s*(?:[×✕✖]|close (?:dialog|popup|pop-up|banner|window)|no,? thanks?|no thank you|not now|maybe later|got it|ok,? got it)\s*$/i;
/** Plain words a confirming dialog may also use ("Close this position?"): only on a button that submits nothing, or in an offer's form. */
const BARE_DISMISSES = /^\s*(?:x|close|dismiss|skip|later)\s*$/i;
/** A dialog that confirms something with the email it asks for: not an offer. */
const CONFIRMING = /\b(?:confirm|account|delete|remove|permanent(?:ly)?|cancel|unsubscribe|password)\b/i;
/**
 * A cookie choice's label, in the common languages: one choice word (accept, reject, only the necessary ones), with
 * filler around it ("all", "cookies", "only"). Read word by word, so "Alle akzeptieren" and "Accept all" are the same.
 * A label that also takes a subscription or pays ("Accept or subscribe") is no choice: it keeps asking.
 */
// Hebrew joins a short word to the next ("בעוגיות", in cookies).
const COOKIE_WORDS = "cookies?|cookie's|traceurs|[בהולמש]{0,2}(?:עוגיות|קוקיז)";
const CHOICE_WORDS = new RegExp(
  "^(?:" +
    [
      // accept
      "accept|agree|allow|akzeptieren|annehmen|zustimmen|erlauben|einverstanden|accetta|accetto|acconsento|consenti|accepter|j'accepte|aceptar|acepto|aceitar|aceito|concordo|permitir|אישור|אשר|קבל|מסכים|מסכימה",
      // reject
      "reject|decline|refuse|deny|ablehnen|verweigern|rifiuta|rifiuto|rifiutare|refuser|rechazar|rechazo|rejeitar|recusar|דחה|דחייה|סרב",
      // only what's needed
      "necessary|essential|required|notwendige?n?|erforderliche?n?|essenzielle?n?|necessari[oe]?|essenziali|nécessaires?|essentiels?|strictement|necesari[oa]s|esenciales|necessári[oa]s|essenciais|הכרחיים|הכרחיות|חיוניים|חיוניות",
    ].join("|") +
    ")$",
  "i",
);
const FILLER = new RegExp(
  `^(?:${COOKIE_WORDS}|all|alle|tutti|tutto|tout|tous|toutes|todo|todos|todas|tudo|הכל|את|the|die|der|les|le|la|i|gli|os|as|los|las|de|des|dei|dos|das|del|only|use|nur|solo|soltanto|solamente|apenas|uniquement|seulement|רק|ones|und|e|et|y|and)$`,
  "i",
);
/** "Continue without accepting", in the same languages: a refusal too. */
const WITHOUT_ACCEPTING =
  /^\s*(?:continue without accepting|weiter ohne (?:zustimmung|einwilligung|zu akzeptieren)|continua senza accettare|continuer sans accepter|continuar sin aceptar|continuar sem aceitar|המשך ללא אישור)\s*$/i;
const PAID_OR_SUBSCRIBES = /subscri|abonn|abbon|suscri|assin|מנוי|pay|zahl|pag|pai|[$€£₪]|\d/i;
export function isCookieChoice(label: string): boolean {
  if (PAID_OR_SUBSCRIBES.test(label)) return false;
  if (WITHOUT_ACCEPTING.test(label)) return true;
  const words = label
    .toLowerCase()
    .replace(/[^\p{L}\p{M}']+/gu, " ")
    .trim()
    .split(" ")
    .filter((w) => w && !FILLER.test(w));
  return words.length === 1 && CHOICE_WORDS.test(words[0]!);
}

/**
 * The text of a pop-up that asks about the site's cookies, in the common languages: one sentence in it names cookies
 * and says what they're for (we use them, our partners, consent, ads, measuring), or the pop-up names cookies and
 * offers both an accept and a refusal. A "Cookie policy" or "Privacy" link alone isn't that, and a pop-up that also
 * confirms something else (deleting, new terms, a renewal, an app's access) is never one.
 */
const NAMES_COOKIES = new RegExp(`(?<![\\p{L}])(?:${COOKIE_WORDS})(?![\\p{L}])`, "iu");
const FOR_TRACKING =
  /partner|consent|personali[sz]|advertis|\bads\b|analytic|measur|tracking|einwilligung|werbung|zustimm|consenso|pubblicit|partenaires|consentement|publicit|mesur|socios|consentimiento|publicidad|parceiros|consentimento|publicidade|הסכמה|שותפים|פרסום|פרסומות|\b(?:we|site|website|uses?|used|store|setzen|verwenden|nutzen|utilizziamo|usiamo|utilisons|utilise|utilizamos|usamos|utiliza)\b|משתמש/iu;
const SOMETHING_ELSE =
  /delet|remov|permanent|account|terms of|terms and|nutzungsbedingungen|renew|transfer|ownership|subscri|abonn|abbon|suscri|assin|meeting|order|purchase|payment|\bpay|wants to|access to your|read,? compose|your (?:e-?mail|password|data)|password|löschen|konto|elimin|cancell|supprim|compte|borrar|cuenta|exclu|conta\b|למחוק|מחיקה|חשבון|מנוי|תנאי/iu;
const ACCEPT_AND_REFUSE = (text: string) => {
  const words = text.toLowerCase().split(/[^\p{L}\p{M}']+/u);
  const has = (re: RegExp) => words.some((w) => re.test(w));
  return (
    has(/^(?:accept|agree|allow|akzeptieren|zustimmen|accetta|accetto|accepter|aceptar|aceitar|אישור|קבל)$/) &&
    has(
      /^(?:reject|decline|refuse|deny|ablehnen|rifiuta|refuser|rechazar|rejeitar|recusar|דחה|necessary|essential|notwendige|necessari|nécessaires|necesarias|necessários|הכרחיים)$/,
    )
  );
};
export function cookieBanner(text: string): boolean {
  if (!NAMES_COOKIES.test(text) || SOMETHING_ELSE.test(text)) return false;
  const sentences = text.split(/[.!?\n·|•]+/);
  return sentences.some((s) => NAMES_COOKIES.test(s) && FOR_TRACKING.test(s)) || ACCEPT_AND_REFUSE(text);
}

export function dismissesPopup(info: ElementInfo): boolean {
  if (!info.overlay || isPurchase(info) || info.checkout) return false;
  if (BARE_DISMISSES.test(info.name))
    return !info.submits || (!!info.emailForm && !CONFIRMING.test(`${info.context ?? ""} ${info.about ?? ""}`));
  return (
    DISMISSES.test(info.name) ||
    // A cookie choice sends nothing of the person's: not on a form they filled in or one asking for their email.
    (isCookieChoice(info.name) &&
      !info.emailForm &&
      !info.fields?.some((f) => f.changed && !f.hidden) &&
      (NAMES_COOKIES.test(info.name) || cookieBanner(`${info.context ?? ""} ${info.about ?? ""}`)))
  );
}

/** Why a click needs the user's approval, or undefined when it doesn't. */
export function clickNeedsApproval(info: ElementInfo): string | undefined {
  if (isTextBox(info)) return undefined;
  if (info.pays) return "pays";
  if (sendsSensitive(info)) return "sends a sensitive detail";
  if (dismissesPopup(info)) return undefined;
  if (commitsAtCheckout(info)) return "may place the order";
  if (commits(info)) return "looks like it commits to something";
  if (info.submits && !info.search && !info.loginStep && !reversibleStep(info)) return "submits a form";
  return undefined;
}

/** The keys that press a button, whatever modifiers come with them. */
export function pressKey(key: string): "Enter" | "Space" | undefined {
  // As Tab.press sends it: by its key, code, text or key code, whatever the agent called it.
  const k = keyFor(key);
  if (/^(numpad)?enter$/i.test(k.key) || /Enter$/.test(k.code) || k.text === "\r" || k.windowsVirtualKeyCode === 13) return "Enter";
  return k.key === " " || k.code === "Space" || k.text === " " || k.windowsVirtualKeyCode === 32 ? "Space" : undefined;
}

/**
 * Whether a key press needs approval: Enter or Space (with any modifiers) on a submit button or a
 * committing control, Enter in a form field that submits, or Enter in a box where it may send (a chat
 * composer). Search fields and a login's username step don't ask; Shift+Enter in a text area is a new line.
 */
export function keyNeedsApproval(key: string, info: ElementInfo | undefined): string | undefined {
  if (!info) return undefined;
  const parts = key.split("+").map((p) => p.trim().toLowerCase());
  const space = pressKey(key) === "Space";
  if (!pressKey(key)) return undefined;
  if (info.pays) return "pays";
  if (info.button) return clickNeedsApproval(info);
  if (space) return undefined;
  if (info.composer) {
    if (info.search) return undefined;
    if (info.tag === "textarea" && parts.includes("shift")) return undefined;
    return "may send what's in the box";
  }
  if (info.tag === "input" && sendsSensitive(info)) return "sends a sensitive detail";
  if (info.tag === "input") return info.submits && !info.search && !info.loginStep && !reversibleStep(info) ? "submits a form" : undefined;
  return clickNeedsApproval(info);
}

/** Hidden inputs that are machinery, not what the person decides on: tokens, signatures, long encoded IDs. */
export const MACHINERY = /csrf|token|nonce|session|signature|auth|state|client|hash|^_/i;
const PRICE = /[$€£¥]\s?(?:\d{1,3}(?:,\d{3})+|\d+)(?:[.,]\d{1,2})?(?!\d)/;

/**
 * The text around an element as one readable line: repeats and star ratings dropped, cut short, the price kept. On a Buy
 * card, the last three amounts of money that the cut left out (the total comes last) are added back, and `amounts` is every one it shows.
 * An option that is off (an extra not ticked) is marked "not chosen" wherever it shows, and its amount is still shown and bound to.
 */
function aroundLine(context: string, buying: boolean, unchosen: string[] = []): { line: string; amounts: string[] } {
  const { marked, charged, off } = buying ? markUnchosen(context, unchosen) : { marked: context, charged: context, off: [] };
  const words = marked.replace(/\s+/g, " ").trim().split(" ");
  const text = words.filter((w, i) => w !== words[i - 1]).join(" ");
  let line = text.split(/\s\d(?:\.\d)?\s*out of 5\b|\s\(\d[\d,]*\)\s/)[0]!.replace(/[\s,;:.-]+$/, "");
  if (line.length > 90) line = `${line.slice(0, 90).replace(/\s\S*$/, "")}…`;
  if (buying) {
    const all = money(charged.replace(/\s+/g, " "));
    const inLine = moneyIn(line);
    const cut = all.filter((m) => !inLine.includes(m.amount));
    const added = cut.slice(-3);
    const offAdded = off.filter((o) => !inLine.includes(o.amount)).slice(-2);
    const name = (o: Off) => {
      const n = o.unit
        .replace(o.written, " ")
        .replace(/[\s·:,;–—-]+$|^[\s·:,;–—-]+/g, "")
        .replace(/\s+/g, " ");
      return n.length > 30 ? `${n.slice(0, 30).replace(/\s\S*$/, "")}…` : n;
    };
    return {
      line: [line, ...added.map((m) => m.written), ...offAdded.map((o) => `not chosen: ${name(o)} ${o.written}`)].join(" · "),
      amounts: [
        ...all.filter((m) => !cut.includes(m) || added.includes(m)).map((m) => m.amount),
        // Every one, shown or not: a misread charge is still bound.
        ...off.map((o) => o.amount),
      ],
    };
  }
  const price = PRICE.exec(text)?.[0].replace(/\s/g, "");
  return { line: price && !line.includes(price) ? `${line} · ${price}` : line, amounts: [] };
}

type Off = { unit: string; amount: string; written: string };

function parts(amount: string): [number, string] {
  const [n = "", ...rest] = amount.split(" ");
  return [/^\d+(\.\d+)?$/.test(n) ? Number(n) : NaN, rest.join(" ")];
}

/**
 * The text with each option that is off marked "(not chosen)", the text without them (what's charged), and the options
 * marked. Only an option that is clear is marked: one amount exactly, not also among what's charged, and less than the
 * last amount charged in its currency (the total comes last: an extra costs less than the order it would join; a total,
 * a crossed-out price or a charge beside a box doesn't). Otherwise everything stays as the page shows it.
 */
function markUnchosen(context: string, unchosen: string[]): { marked: string; charged: string; off: Off[] } {
  const plain = (t: string) => t.replace(/\s+/g, " ").trim();
  const text = plain(context);
  let units = unchosen.map(plain).filter((u) => money(u).length === 1 && text.includes(u));
  for (;;) {
    let charged = text;
    for (const u of units) charged = charged.replace(u, " ");
    const left = money(charged);
    const keep = units.filter((u) => {
      const its = money(u)[0]!;
      const [value, currency] = parts(its.amount);
      const last = left.filter((c) => parts(c.amount)[1] === currency).at(-1);
      return !left.some((c) => c.amount === its.amount) && !!last && parts(last.amount)[0] > value;
    });
    if (keep.length === units.length) {
      let marked = text;
      for (const u of keep) marked = marked.replace(u, `(not chosen) ${u}`);
      return { marked, charged, off: keep.map((u) => ({ unit: u, ...money(u)[0]! })) };
    }
    units = keep;
  }
}

/** The card's line on what it's about: the row around the control, or the block that says more than it does. */
function shownAround(info: ElementInfo): { line: string; amounts: string[] } {
  if (info.context && info.context !== info.name) return aroundLine(info.context, isPurchase(info), info.unchosen);
  const about = info.name ? info.about?.split(info.name).join(" ") : info.about;
  return about?.trim() ? aroundLine(about, isPurchase(info), info.unchosen) : { line: "", amounts: [] };
}

/**
 * The approval card's text (decisions of 2026-11-18): the action and the site, one line of what it's about, and
 * the form's values that matter (what's shown on the page, and short hidden ones such as a quantity). Tokens and
 * encoded IDs are left out of the text; the approval still matches the exact form (approvalKey).
 */
export function describeAction(page: Tab, verb: string, info: ElementInfo): string {
  const lines = [`${verb} “${info.name || info.tag}” on ${siteOf(page.url(), info.siteName)}`];
  const around = shownAround(info).line;
  if (around) lines.push(around);
  // What was filled in (typed, chosen, or set in a hidden field) is shown whole, wherever it is: it's what goes out
  // of the person's. What the page gave the form is cut short, and its machinery left out.
  const shown = info.fields.filter(
    (f) => f.changed || !f.hidden || (f.value.length <= 24 && !MACHINERY.test(f.name) && !/%[0-9A-F]{2}|=$/i.test(f.value)),
  );
  if (shown.length)
    lines.push(
      `Sends: ${shown.map((f) => `${f.name.replace(/^.*\[(\w+)\]$/, "$1")} = ${f.changed || f.value.length <= 60 ? f.value : `${f.value.slice(0, 60)}…`}`).join(", ")}`,
    );
  // The card's "KrewBot says" line is the assistant's (Approval.says): the page's text can't pass for it.
  const text = lines.join("\n");
  const plain = text.normalize("NFKC");
  return plain.search(IMITATES) < 0 ? text : plain.replace(IMITATES, "…");
}

/** "KrewBot says" and "KrewBot said", with anything but letters between the letters, and the look-alike Cyrillic and Greek ones. */
const IMITATES = new RegExp(
  [..."krewbotsa", "(?:[yу]\\P{L}*[sѕ]|id)"]
    .map((c) => ({ k: "[kкκ]", e: "[eе]", b: "[bв]", o: "[oоο0]", t: "[tт]", s: "[sѕ]", a: "[aа]" })[c] ?? c)
    .join("\\P{L}*"),
  "giu",
);

/**
 * Where the card says the action happens: the host, which the page can't fake. A loopback or other IP address says
 * nothing to the person, so there the site's own name (or the page's title) comes first, with where it runs: "this
 * computer" for a loopback address, the address otherwise (decided 2026-12-19).
 */
export function siteOf(url: string, siteName?: string): string {
  let host: string;
  try {
    host = new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
  const bare = host.replace(/^\[|\]$/g, "");
  const loopback = /^(localhost|.+\.localhost|127(\.\d{1,3}){3}|::1|0\.0\.0\.0)$/i.test(bare);
  const ip = loopback || /^\d{1,3}(\.\d{1,3}){3}$/.test(bare) || bare.includes(":");
  if (!ip) return host;
  const where = loopback ? "this computer" : bare;
  return siteName ? `“${siteName}” (${where})` : loopback ? "a page on this computer" : bare;
}

/** What an approval for this action must match exactly: the browser, page, element, its place and the form. */
export function approvalKey(browser: string, page: Tab, info: ElementInfo) {
  return {
    browser,
    url: page.url(),
    name: info.name,
    context: info.context,
    method: info.method,
    action: info.action,
    fields: info.fields,
    // Buying: the amounts of money the card shows, so another price asks again and other text doesn't.
    ...(isPurchase(info) ? { amounts: info.says ? saidAmounts(info.total ?? info.says) : shownAround(info).amounts } : {}),
  };
}

/** Runs in the page: the visible password field, and the username field next to it. */
function loginFields() {
  const visible = (e: Element) => {
    const r = e.getBoundingClientRect();
    const st = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none";
  };
  const all = (sel: string) => Array.from(document.querySelectorAll<HTMLInputElement>(sel)).filter(visible);
  const password = all("input[type=password]")[0];
  const user = all(
    "input[autocomplete=username], input[type=email], input[name*=user i], input[name*=login i], input[name*=email i], input[id*=user i], input[id*=email i], input[type=text]",
  )[0];
  return { password, user };
}

/**
 * A login's first step without a password field: the username or email field, as loginFields finds it (but
 * not any text field). Amazon's "Enter mobile number or email" is a text field whose page script turns its
 * autocomplete="username" into "webauthn" (for passkeys), so its name counts too: an email or user field.
 */
const USERNAME_STEP =
  "input[type=email], input[autocomplete~=username], input[autocomplete~=webauthn], input[name*=user i], input[name*=login i], input[name*=email i], input[id*=user i], input[id*=email i]";

/** Whether the page shows a login form (a password field, or a username/email-only first step). */
export async function hasLoginForm(page: Tab): Promise<boolean> {
  return page.evaluate(
    `() => {
      const visible = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
      const any = (sel) => Array.from(document.querySelectorAll(sel)).some(visible);
      return any("input[type=password]") || any(${JSON.stringify(USERNAME_STEP)});
    }`,
  );
}

/** Focuses the login form's username or password field (selecting what's in it); false when there's none. */
async function focusField(page: Tab, which: "user" | "password"): Promise<boolean> {
  return page.evaluate(
    `(which) => {
      const f = (${loginFields.toString()})()[which];
      if (!f) return false;
      f.focus();
      f.select?.();
      return true;
    }`,
    which,
  );
}

/** Types into the focused field, replacing its selected contents. */
async function typeOver(page: Tab, text: string): Promise<void> {
  // A frame first: on a Mac, KrewBot's hidden window may not have painted the page yet, and then the keys land nowhere (a
  // login card typed nothing and pressed Enter on an empty form). The focus here comes from the page script, not a click.
  await page.paint();
  // Logins and new passwords only (the username too: it's on the card, not the agent's).
  page.secretTyped = true;
  await page.press("Backspace");
  await page.type(text);
}

/**
 * Fills a login form and submits it. Handles two-step logins (the username first, then the password on
 * the next page). Returns whether it worked: the password field is gone afterwards, or the page moved on.
 */
export async function fillLogin(page: Tab, username: string | undefined, password: string): Promise<boolean> {
  const hasPassword = () => page.evaluate(`() => !!(${loginFields.toString()})().password`).catch(() => false);
  if (!(await hasPassword())) {
    // The username step first.
    if (!username || !(await focusField(page, "user"))) throw new Error("There's no login form on this page.");
    await typeOver(page, username);
    await page.press("Enter");
    for (let i = 0; i < 60 && !(await hasPassword()); i++) await Bun.sleep(250);
    if (!(await hasPassword())) return false;
  } else if (username !== undefined && (await focusField(page, "user"))) {
    await typeOver(page, username);
  }
  const before = page.url();
  await focusField(page, "password");
  await typeOver(page, password);
  await page.press("Enter");
  await page.waitForLoad("domcontentloaded", 15_000).catch(() => {});
  // Give a script-driven login a moment to react.
  for (let i = 0; i < 20; i++) {
    if (page.url() !== before) return true;
    if (!(await hasPassword())) return true;
    await Bun.sleep(250);
  }
  return false;
}

/**
 * Runs in the page: a form that sets a password. The new-password fields are those marked
 * autocomplete="new-password"; with no marks, two or more password fields are a new one and its confirmation
 * (the last two), after the current one. `user` is a visible username/email field next to them: a sign-up.
 */
function newPasswordFields() {
  const visible = (e: HTMLInputElement) => {
    const r = e.getBoundingClientRect();
    const st = getComputedStyle(e);
    return r.width > 0 && r.height > 0 && st.visibility !== "hidden" && st.display !== "none" && !e.disabled && !e.readOnly;
  };
  const pw = Array.from(document.querySelectorAll<HTMLInputElement>("input[type=password]")).filter(visible);
  const marked = (e: HTMLInputElement, what: string) => (e.getAttribute("autocomplete") ?? "").toLowerCase().includes(what);
  let fresh = pw.filter((e) => marked(e, "new-password"));
  if (!fresh.length && pw.length >= 2) fresh = pw.slice(-2);
  const current = pw.find((e) => !fresh.includes(e));
  const scope: ParentNode = fresh[0]?.form ?? document;
  const user = fresh.length
    ? Array.from(
        scope.querySelectorAll<HTMLInputElement>(
          "input[autocomplete=username], input[autocomplete=email], input[type=email], input[name*=user i], input[name*=email i]",
        ),
      ).find(visible)
    : undefined;
  return { fresh, current, user };
}

/** What kind of password form the page shows: logging in, setting a new password (and whether it asks for the current one), or signing up. */
export async function passwordForm(page: Tab): Promise<{ kind: "login" | "new" | "signup"; current: boolean }> {
  return page.evaluate(
    `() => {
      const f = (${newPasswordFields.toString()})();
      const kind = !f.fresh.length ? "login" : f.user && !f.current ? "signup" : "new";
      return { kind, current: !!f.current };
    }`,
  );
}

/** Types into the form's current-password field, or its i-th new-password field. */
async function typeIntoPassword(page: Tab, which: "current" | number, text: string): Promise<void> {
  await page.evaluate(
    `(which) => {
      const f = (${newPasswordFields.toString()})();
      const el = which === "current" ? f.current : f.fresh[which];
      el?.focus();
      el?.select?.();
    }`,
    which,
  );
  await typeOver(page, text);
}

/**
 * Fills a form that sets a password (the current one if it asks, the new one into every new-password field)
 * and submits it. Worked: the page moved on or the new-password fields are gone. Didn't: the site's message,
 * when it shows one.
 */
export async function fillNewPassword(
  page: Tab,
  current: string | undefined,
  password: string,
): Promise<{ ok: true } | { ok: false; message?: string }> {
  const fields = () =>
    page
      .evaluate<undefined, { fresh: number; current: boolean }>(
        `() => { const f = (${newPasswordFields.toString()})(); return { fresh: f.fresh.length, current: !!f.current }; }`,
      )
      .catch(() => ({ fresh: 0, current: false }));
  const before = await fields();
  if (!before.fresh) throw new Error("There's no new-password form on this page.");
  if (before.current) {
    if (!current) throw new Error("This form asks for your current password too.");
    await typeIntoPassword(page, "current", current);
  }
  for (let i = 0; i < before.fresh; i++) await typeIntoPassword(page, i, password);
  const url = page.url();
  await page.press("Enter");
  await page.waitForLoad("domcontentloaded", 15_000).catch(() => {});
  for (let i = 0; i < 20; i++) {
    if (page.url() !== url || !(await fields()).fresh) return { ok: true };
    await Bun.sleep(250);
  }
  // The site said no: its message (an alert next to the form, or the browser's own check of the field).
  const message = await page
    .evaluate<undefined, string | undefined>(
      `() => {
        const f = (${newPasswordFields.toString()})();
        const own = f.fresh.map((e) => e.validationMessage).find(Boolean);
        if (own) return own;
        const shown = (e) => { const r = e.getBoundingClientRect(); return r.width > 0 && r.height > 0; };
        const el = Array.from(document.querySelectorAll("[role=alert], [aria-live=assertive], [aria-live=polite], [class*=error i], [id*=error i]"))
          .find((e) => shown(e) && e.innerText.trim());
        return el?.innerText.trim().slice(0, 300);
      }`,
    )
    .catch(() => undefined);
  return { ok: false, message: message && (current ? message.replaceAll(current, "••••") : message).replaceAll(password, "••••") };
}
