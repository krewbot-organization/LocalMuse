import { expect, test } from "bun:test";
import { actionKind, clickNeedsApproval, keyNeedsApproval, type ElementInfo } from "../../src/browser/actions.ts";
import type { Tab } from "../../src/browser/tab.ts";

// 2026-11-23 (owner: "too many approvals, most of these actions are safe, reversible, of no consequence"):
// a click asks only when it commits to something hard to undo. A Whole Foods order on amazon.com asked for
// "Start a delivery order" and "Reserve a time" as purchases (Ask-only), because "order" and "reserve" anywhere
// in a label counted.

const page = { url: () => "https://www.amazon.com/alm/storefront" } as unknown as Tab;
const button = (name: string, extra: Partial<ElementInfo> = {}) =>
  ({ name, tag: "button", button: true, submits: false, editable: false, checkout: false, fields: [], ...extra }) as ElementInfo;

/** The rule before 2026-11-23: any of these words in the label asked; the money ones Ask-only. */
const OLD_ASKS =
  /\b(buy|purchase|pay|payment|order|checkout|check out|post|publish|send|message|comment|submit|confirm|delete|remove|subscribe|unsubscribe|book|reserve|donate|transfer|tweet|reply|share|sign up|register|money|tip|withdraw|deposit|wire|bid|cancel (?:my |your )?(?:order|subscription|account|booking|plan))\b|[$€£¥]\s?\d/i;

type Row = [label: string, extra: Partial<ElementInfo>, asks: false | "purchase" | "browser-message" | "browser-act"];
const rows: Row[] = [
  // Navigation and steps the user can take back: no card.
  ["Start a delivery order", {}, false],
  ["Reserve a time", {}, false],
  ["Add to cart", {}, false],
  ["Remove", { context: "Shopping Cart King Arthur Flour 32 oz $5.29 Qty: 1" }, false],
  ["Continue", { context: "Choose a delivery time Tomorrow 6 PM - 8 PM" }, false],
  ["Select 6 PM - 8 PM", { checkout: true }, false],
  ["Proceed to checkout", {}, false],
  ["Sign in", {}, false],
  ["Subscribe", { context: "Mark Rober 25M subscribers" }, false],
  ["Share", {}, false],
  ["Message", {}, false],
  // A bare price is a choice: a seat map's price filter (seen 2026-12-02 on us.atgtickets.com, asked as buying).
  ["$50.40", { context: "Select seats Price $50.40 $89.00 incl. fees" }, false],
  ["£25 - £40", {}, false],
  // Paying: Ask-only, never Always.
  ["Place your order", {}, "purchase"],
  ["Pay $12.34", {}, "purchase"],
  ["Get tickets $50.40", {}, "purchase"],
  ["$50.40", { checkout: true }, "purchase"],
  ["$50.40", { context: "Order total: $50.40 Payment method: Visa" }, "purchase"],
  ["Pay", {}, "purchase"],
  ["Buy now", {}, "purchase"],
  ["Book now", {}, "purchase"],
  ["Confirm reservation", {}, "purchase"],
  ["Complete purchase", {}, "purchase"],
  ["Confirm and pay", {}, "purchase"],
  ["Subscribe", { context: "Premium $13.99 per month, cancel anytime" }, "purchase"],
  ["Continue", { checkout: true }, "purchase"],
  // Speaking for the user.
  ["Send", {}, "browser-message"],
  ["Post", {}, "browser-message"],
  ["Reply", {}, "browser-message"],
  ["Comment", {}, "browser-message"],
  // Destroying.
  ["Delete account", {}, "browser-act"],
  ["Cancel order", {}, "browser-act"],
  ["Unsubscribe", {}, "browser-act"],
];

test.each(rows)("%p %o: %p", (label, extra, asks) => {
  const info = button(label, extra);
  if (asks === false) expect(clickNeedsApproval(info)).toBeUndefined();
  else {
    expect(clickNeedsApproval(info)).toBeDefined();
    expect(actionKind(page, info).kind).toBe(asks);
  }
});

test("the old rule fails these expectations: it asked for most of the reversible steps above by their label", () => {
  const reversible = rows.filter(([, extra, asks]) => asks === false && !extra.checkout).map(([label]) => label);
  expect(reversible.filter((l) => OLD_ASKS.test(l))).toEqual([
    "Start a delivery order",
    "Reserve a time",
    "Remove",
    "Proceed to checkout",
    "Subscribe",
    "Share",
    "Message",
    "$50.40",
    "£25 - £40",
  ]);
});

// A form's submit asks unless its button is a step the user can take back (owner: "reversible steps don't
// ask"). Amazon's Add to cart and Proceed to checkout are form buttons: they asked as "submits a form".
const form = (name: string, extra: Partial<ElementInfo> = {}) => button(name, { submits: true, ...extra });
const submits: Array<[label: string, extra: Partial<ElementInfo>, asks: boolean]> = [
  ["Add to cart", {}, false],
  ["Add to Basket", {}, false],
  ["Add to list", {}, false],
  ["Update cart", {}, false],
  ["Proceed to checkout", {}, false],
  ["Continue", { context: "Choose a delivery time Tomorrow 6 PM - 8 PM" }, false],
  ["Next", {}, false],
  ["Apply filters", {}, false],
  ["Sort by", {}, false],
  ["Continue", { context: "Order total: $20.29 Payment method: Visa ending in 1234" }, true],
  ["Continue", { checkout: true }, true],
  ["Submit", { context: "Contact us Name Email Message" }, true],
  ["Send message", {}, true],
  ["Save", {}, true],
  // Adding to a cart is a step the user takes back, price or not.
  ["Add to cart $5.29", {}, false],
];

test.each(submits)("a form submit %p %o asks: %p", (label, extra, asks) => {
  const reason = clickNeedsApproval(form(label, extra));
  if (asks) expect(reason).toBeDefined();
  else expect(reason).toBeUndefined();
});

test("a search form still doesn't ask; Enter in a quantity field that submits the cart doesn't either", () => {
  expect(clickNeedsApproval(form("Search", { search: true }))).toBeUndefined();
  const qty = { name: "Quantity", tag: "input", button: false, submits: true, editable: true } as ElementInfo;
  expect(keyNeedsApproval("Enter", qty)).toBeUndefined();
  expect(keyNeedsApproval("Enter", { ...qty, name: "Message" })).toBeDefined();
});

// A click into a field of a form asked as "submits a form" (or "sends a sensitive detail" when the form held a passport
// number): the text-box exception was skipped on those paths. A click there sends nothing; Enter still asks.
test("a click into a text field of a form never asks, whatever the form holds; Enter in it still does", () => {
  const field = {
    name: "Surname",
    tag: "input",
    textInput: true,
    button: false,
    submits: true,
    editable: false,
    fields: [{ name: "passport", value: "XK5501234" }],
  } as unknown as ElementInfo;
  expect(clickNeedsApproval(field)).toBeUndefined();
  expect(clickNeedsApproval({ ...field, checkout: true })).toBeUndefined();
  expect(keyNeedsApproval("Enter", field)).toBeDefined();
  expect(clickNeedsApproval({ ...field, name: "Apply", tag: "button", button: true })).toBeDefined();
});

// Any input counted as a text box, so a checkbox that pays or deletes was clicked without its card.
test("a checkbox or radio is no text box: one that pays or deletes still asks", () => {
  const box = { tag: "input", button: false, submits: false, editable: false, fields: [] } as unknown as ElementInfo;
  expect(clickNeedsApproval({ ...box, name: "Pay with my saved card", pays: true })).toBe("pays");
  expect(clickNeedsApproval({ ...box, name: "Delete my account" })).toBeDefined();
  expect(clickNeedsApproval({ ...box, name: "Delete my account", textInput: true })).toBeUndefined(); // typing in a box
});

test("closing a pop-up never asks, though its form makes the button a submit; its own sign-up still does", () => {
  // A sign-up offer over the page, its form holding an email field: every button in it submits by default.
  const offer = {
    submits: true,
    overlay: true,
    fields: [],
    emailForm: true,
    context: "Get our weekly updates. Your email Sign up Close",
  };
  for (const label of ["Close", "×", "No thanks", "No, thanks", "Not now", "Maybe later", "Dismiss", "Skip", "Got it"]) {
    expect(clickNeedsApproval(button(label, offer))).toBeUndefined();
    expect(keyNeedsApproval("Enter", button(label, offer))).toBeUndefined();
  }
  expect(clickNeedsApproval(button("Sign up", offer))).toBe("submits a form");
  // A cookie banner's choices; the same words elsewhere still ask.
  const banner = { submits: true, overlay: true, context: "We use cookies to improve the site. Accept all Reject all" };
  for (const label of ["Accept all", "Reject all", "Accept cookies", "Only necessary", "Necessary cookies only"])
    expect(clickNeedsApproval(button(label, banner))).toBeUndefined();
  // A permission dialog that speaks of consent, not cookies.
  const consent = {
    submits: true,
    overlay: true,
    context: "Consent on behalf of your organization. This app wants to read your mail. Accept",
  };
  expect(clickNeedsApproval(button("Accept", consent))).toBeDefined();
  // A confirming dialog whose button says Close: it submits and has nothing to fill (only its token).
  const confirm = { submits: true, overlay: true, fields: [{ name: "token", value: "x", hidden: true }], context: "Close this ticket?" };
  expect(clickNeedsApproval(button("Close", confirm))).toBeDefined();
  // A confirming dialog with a reason box: its Dismiss commits.
  const reason = { submits: true, overlay: true, fields: [], context: "Dismiss alert. Reason: won't fix. Comment" };
  expect(clickNeedsApproval(button("Dismiss", reason))).toBeDefined();
  // Confirming an account's closing with its email.
  const closing = {
    submits: true,
    overlay: true,
    emailForm: true,
    fields: [],
    about: "Close your account? Enter your email address to confirm",
  };
  expect(clickNeedsApproval(button("Close", closing))).toBeDefined();
  // An order that speaks of cookies, in a dialog.
  expect(
    clickNeedsApproval(button("Accept", { submits: true, overlay: true, context: "Accept this order for 12 cookies?" })),
  ).toBeDefined();
  // Not in a pop-up, or at a checkout: as before.
  expect(clickNeedsApproval(button("Skip", { ...offer, overlay: false }))).toBeDefined();
  expect(clickNeedsApproval(button("Got it", { ...offer, checkout: true, context: "Order total $42.00 Place order" }))).toBeDefined();
  // A dismiss-looking button that pays still asks.
  expect(clickNeedsApproval(button("Close", { ...offer, pays: true }))).toBe("pays");
});

// A cookie wall worded another way, or in another language, still asked for its "only necessary" choice.
test("a cookie wall's choice doesn't ask, however it's worded and in the common languages; other dialogs still do", () => {
  const wall = (context: string) => ({ submits: true, overlay: true, fields: [], context });
  const walls = [
    "We value your privacy We and our 214 partners use cookies. Choose an option to continue.",
    "We and our 214 partners use cookies to personalise ads and measure traffic.",
    "Wir und unsere Partner verwenden Cookies. Alle akzeptieren Nur notwendige",
    "Noi e i nostri partner utilizziamo cookie per migliorare il sito. Accetta tutti Rifiuta",
    "Nous et nos partenaires utilisons des cookies. Tout accepter Continuer sans accepter",
    "Utilizamos cookies propias y de terceros. Aceptar todo Rechazar todo",
    "Nós e os nossos parceiros utilizamos cookies. Aceitar tudo Rejeitar",
    "אנחנו משתמשים בעוגיות כדי לשפר את האתר. אישור דחה",
    "Cookies Accept all Reject all",
  ];
  const labels = [
    "Only necessary",
    "Accept all",
    "Reject all",
    "Alle akzeptieren",
    "Nur notwendige Cookies",
    "Alle ablehnen",
    "Accetta tutti",
    "Rifiuta",
    "Solo necessari",
    "Tout accepter",
    "Continuer sans accepter",
    "Uniquement les cookies nécessaires",
    "Aceptar todo",
    "Rechazar todo",
    "Solo necesarias",
    "Aceitar tudo",
    "Apenas necessários",
    "אישור",
    "דחה",
    "רק הכרחיים",
  ];
  for (const text of walls) for (const label of labels) expect(clickNeedsApproval(button(label, wall(text)))).toBeUndefined();
  // In the text further out (no row around the button), too.
  expect(clickNeedsApproval(button("Only necessary", { submits: true, overlay: true, fields: [], about: walls[0] }))).toBeUndefined();
  // Not over the page: a settings page's form still asks.
  expect(clickNeedsApproval(button("Only necessary", { ...wall(walls[0]!), overlay: false }))).toBe("submits a form");
  // A choice that also takes a paid subscription keeps asking.
  for (const label of ["Accept or subscribe", "Accept and subscribe", "Abonnieren und akzeptieren", "Subscribe for €2.99 a month"])
    expect(clickNeedsApproval(button(label, wall("Use the site with cookies, or subscribe. Accept or subscribe")))).toBeDefined();
  // Dialogs that aren't about the site's cookies.
  for (const text of [
    "Accept this order for 12 cookies?",
    "Consent on behalf of your organization. This app wants to read your mail. Accept Decline",
    "Delete this item? Accept Reject",
    "Wollen Sie die Bestellung von 12 Cookies annehmen?",
  ])
    expect(clickNeedsApproval(button("Accept", wall(text)))).toBeDefined();
  // A button that isn't one choice, in a cookie wall: as before.
  expect(clickNeedsApproval(button("Accept and pay", wall(walls[0]!)))).toBeDefined();
  expect(clickNeedsApproval(button("Accept and delete my account", wall(walls[0]!)))).toBeDefined();
});

// Recognising cookie walls more broadly let committing dialogs that only mention cookies go without a card.
test("a dialog that confirms something else, or a filled-in form, still asks though it mentions cookies", () => {
  const pop = (extra: Partial<ElementInfo>) => ({ submits: true, overlay: true, fields: [], context: "", ...extra });
  const cases: Array<[string, Partial<ElementInfo>]> = [
    ["Agree", { about: "We've updated our Terms of Service. Terms · Privacy · Cookie Policy" }],
    [
      "Agree",
      {
        about: "Join our newsletter. By signing up you consent to marketing emails and cookies.",
        emailForm: true,
        fields: [{ name: "email", value: "me@example.invalid", changed: true }],
      },
    ],
    ["Allow", { about: "Mail Helper wants to read, compose and send your email. Privacy policy. This dialog uses cookies." }],
    ["אישור", { about: "למחוק את החשבון לצמיתות? מדיניות פרטיות ועוגיות" }],
    ["Accept", { about: "Renew your plan for another year? Cookies and privacy settings" }],
    ["Decline", { about: "Decline the meeting? Privacy · Cookies" }],
    ["Accept", { context: "Accept the offer… Consent to share data. cookies" }],
    ["Accept", { context: "Transfer ownership of the workspace? Cookie policy" }],
  ];
  for (const [label, extra] of cases) expect(clickNeedsApproval(button(label, pop(extra)))).toBeDefined();
});
