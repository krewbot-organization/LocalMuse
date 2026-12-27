import { expect, test } from "bun:test";
import { cardField, cardLike, cardTypingRefused, emptyCardHint, focusedCard, type CardFacts } from "../../src/browser/card-fields.ts";

const field = (label: string, more: Partial<CardFacts> = {}): CardFacts => ({
  auto: "",
  words: label.toLowerCase(),
  label: label.toLowerCase(),
  contact: false,
  empty: true,
  others: [],
  framed: false,
  host: "shop.example",
  ...more,
});
const cardBeside = [{ auto: "", words: "card number", label: "card number" }];
const checkout = (yes: boolean) => async () => yes;

test("card fields: by autocomplete, by label in the languages read, by attribute names, by a digit-group placeholder", () => {
  expect(cardField(field("", { auto: "cc-number" }))).toBe("number");
  expect(cardField(field("", { auto: "billing cc-csc" }))).toBe("security code");
  expect(cardField(field("", { auto: "cc-exp-month" }))).toBe("expiry date");
  for (const label of [
    "Card number",
    "Credit card",
    "Número de tarjeta",
    "Numéro de carte",
    "Kartennummer",
    "numer karty",
    "カード番号",
    "카드 번호",
  ])
    expect([label, cardField(field(label))]).toEqual([label, "number"]);
  expect(cardField(field("", { words: "| card number", label: "" }))).toBe("number");
  expect(cardField(field("1234 1234 1234 1234"))).toBe("number");
  expect(cardField(field("CVC"))).toBe("security code");
  // Autofill switched off with a made-up value: the label still counts.
  expect(cardField(field("Card number", { auto: "nope" }))).toBe("number");
});

test("not a card's number: the holder's name, the billing postcode, a field the page names otherwise", () => {
  expect(cardField(field("Name on credit card"))).toBeUndefined();
  expect(cardField(field("Credit card billing ZIP"))).toBeUndefined();
  expect(cardField(field("Card number", { auto: "one-time-code" }))).toBeUndefined();
  expect(cardField(field("Card number", { auto: "shipping postal-code" }))).toBeUndefined();
});

test("words that name other things count only beside a card number", () => {
  expect(cardField(field("Security code"))).toBeUndefined();
  expect(cardField(field("Security code", { others: cardBeside }))).toBe("security code");
  // A sign-in code the page names, beside a card number.
  expect(cardField(field("Enter the security code we sent", { others: cardBeside, auto: "one-time-code" }))).toBeUndefined();
  expect(cardField(field("Expiry date (MM/YY)"))).toBeUndefined();
  expect(cardField(field("Expiry date (MM/YY)", { others: cardBeside }))).toBe("expiry date");
  // A passport's or a document's expiry, even on a page that also takes a card.
  expect(cardField(field("Enter passport expiry date", { others: cardBeside }))).toBeUndefined();
  expect(cardField(field("Document expiry date", { others: cardBeside }))).toBeUndefined();
});

test("gift, loyalty and other cards' numbers aren't a payment card's", () => {
  for (const label of ["Gift card number", "Loyalty card number", "Library card number", "Membership card no", "Customer number", "IMEI"])
    expect([label, cardField(field(label))]).toEqual([label, undefined]);
  // A shop's attribute names don't exempt a card field its label names, nor do words like "order" in the label.
  expect(cardField(field("Card number", { words: "card number | order card number" }))).toBe("number");
  expect(cardField(field("Card number for this order"))).toBe("number");
});

test("a payment company's frame in a page holds card fields; its own site and its other fields don't count", () => {
  const stripe = { framed: true, host: "js.stripe.com" };
  expect(cardField(field("", stripe))).toBe("number");
  for (const label of ["Email", "City", "Search for your bank", "Postal code"]) expect(cardField(field(label, stripe))).toBeUndefined();
  // The company's own site, top level: its fields are ordinary ones.
  expect(cardField(field("Title", { host: "dashboard.stripe.com" }))).toBeUndefined();
});

test("typing: literal text into a card field is refused; clearing it and a vault placeholder go through", async () => {
  const card = field("Card number");
  expect(await cardTypingRefused("4242424242424242", card)).toContain("card details are the user's");
  expect(await cardTypingRefused("anything", card)).toContain("card details are the user's");
  expect(await cardTypingRefused("", card)).toBeUndefined();
  expect(await cardTypingRefused("{{vault:visa}}", card)).toBeUndefined();
  expect(await cardTypingRefused("  {{ vault:visa }} ", card)).toBeUndefined();
  expect(await cardTypingRefused("12/29", field("Expiry", { others: cardBeside }))).toBeDefined();
  // The visa form's case: a passport expiry date goes in.
  expect(
    await cardTypingRefused("2031-05-19", field("Enter passport expiry date", { others: cardBeside }), checkout(true)),
  ).toBeUndefined();
});

test("a card-like number elsewhere: refused only on a checkout, in a field that names nothing else", async () => {
  expect(cardLike("4242 4242 4242 4242")).toBe(true);
  expect(cardLike("4242-4242-4242-4241")).toBe(false);
  expect(cardLike("+1 212 555 0101")).toBe(false);
  let asked = 0;
  const counted = (yes: boolean) => async () => (asked++, yes);
  expect(await cardTypingRefused("4242424242424242", field("Notes"), counted(false))).toBeUndefined();
  expect(await cardTypingRefused("4242 4242 4242 4242", field("Notes"), counted(true))).toBeDefined();
  // Not card-like: the page isn't even looked at.
  expect(await cardTypingRefused("Leave at the door", field("Notes"), counted(true))).toBeUndefined();
  expect(asked).toBe(2);
  // A field that names another number: through (an IMEI, a gift card, a reference), and so is a phone field.
  expect(await cardTypingRefused("490154203237518", field("IMEI"), checkout(true))).toBeUndefined();
  expect(await cardTypingRefused("6035710000000000", field("Gift card"), checkout(true))).toBeUndefined();
  expect(await cardTypingRefused("4242424242424242", field("Reference"), checkout(true))).toBeUndefined();
  expect(await cardTypingRefused("4242424242424242", field("Phone", { contact: true }), checkout(true))).toBeUndefined();
});

test("the hint after a click: only an empty card field", () => {
  expect(emptyCardHint(field("Card number"))).toContain("browser_show_user");
  expect(emptyCardHint(field("Card number", { empty: false }))).toBeUndefined();
  expect(emptyCardHint(field("Full name"))).toBeUndefined();
  expect(emptyCardHint(undefined)).toBeUndefined();
});

test("the focused field: the page's own; in a frame, the frame the page has focused", async () => {
  const page = (...found: unknown[]) => ({ evaluateAll: async () => found }) as never;
  const number = field("", { framed: true, host: "pay.example-psp.com", label: "number" });
  const expiry = field("", { framed: true, host: "pay.example-psp.com", label: "expiry" });
  const frame = (href: string, facts: CardFacts, focus = false) => ({ top: false, href, focus, facts });
  const top = (more: object) => ({ top: true, href: "https://shop.example/", focus: false, ...more });
  expect(await focusedCard(page(top({ facts: field("Email") }), frame("f1", number)))).toMatchObject({ label: "email" });
  expect(await focusedCard(page(top({ inFrame: "f1" }), frame("f1", number)))).toBe(number);
  // Each card field in its own frame, each keeping its last focused field: the one the page has focused.
  expect(await focusedCard(page(top({ inFrame: "f2" }), frame("f1", number), frame("f2", expiry)))).toBe(expiry);
  // Its address unknown: the one with the focus, if the window is in front.
  expect(await focusedCard(page(top({ inFrame: "?" }), frame("f1", number), frame("f2", expiry, true)))).toBe(expiry);
  // Unclear: none.
  expect(await focusedCard(page(top({ inFrame: "?" }), frame("f1", number), frame("f2", expiry)))).toBeUndefined();
  // The page's focus is on nothing to type in: a frame's old focus doesn't count.
  expect(await focusedCard(page(top({}), frame("f1", number)))).toBeUndefined();
});

test("a password field with a dotted placeholder, and a drop-down's options, aren't card fields", () => {
  expect(cardField(field("••••••••", { password: true }))).toBeUndefined();
  expect(cardField(field("••••••••"))).toBeUndefined();
  expect(cardField(field("•••• •••• •••• ••••"))).toBe("number");
});
