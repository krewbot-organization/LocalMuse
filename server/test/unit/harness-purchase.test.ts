// Security review 2026-11-26: the browser-harness gate asked about paying only by the button's wording, so a
// checkout's own commit ("Continue" on the payment step), "Complete reservation" and a click inside a payment
// provider's frame went through with no Buy card. It now uses the browser tools' check (isPurchase).
import { describe, expect, test } from "bun:test";
import { clickNeedsApproval, keyNeedsApproval, isPurchase, PAYMENT_FRAMES, type ElementInfo } from "../../src/browser/actions.ts";
import { harnessAsks } from "../../src/browser/harness-gate.ts";

const el = (name: string, extra: Partial<ElementInfo> = {}): ElementInfo => ({
  name,
  tag: "button",
  context: "",
  submits: false,
  fields: [],
  search: false,
  loginStep: false,
  button: true,
  composer: false,
  editable: false,
  ...extra,
});

describe("the harness asks before paying, as the browser tools do", () => {
  test.each([
    ["Complete reservation", el("Complete reservation")],
    ["a checkout's Continue", el("Continue", { checkout: true })],
    ["Confirm on the payment step", el("Confirm", { checkout: true, submits: true })],
    ["a button showing a price", el("Reserve · $40")],
    ["a click in Stripe's frame", el("something inside a frame from js.stripe.com", { tag: "iframe", button: false, paymentFrame: true })],
    ["Place order", el("Place order")],
  ])("%s", (_label, info) => {
    expect(isPurchase(info) || /place order/i.test(info.name)).toBe(true);
    expect(harnessAsks(info)).toBe(true);
  });

  test("a booking's in-between steps still don't ask (decisions of 2026-11-18)", () => {
    for (const info of [el("Continue"), el("Reserve a time"), el("Next"), el("Add to cart"), el("Edit address", { checkout: true })])
      expect(harnessAsks(info)).toBe(false);
  });

  test("payment providers' frames, by host", () => {
    for (const host of ["js.stripe.com", "checkout.stripe.com", "www.paypal.com", "pay.google.com", "web.squarecdn.com", "js.klarna.com"])
      expect(PAYMENT_FRAMES.test(host)).toBe(true);
    for (const host of ["www.google.com", "recaptcha.net", "stripe.com.evil.example", "notpaypal.com"])
      expect(PAYMENT_FRAMES.test(host)).toBe(false);
  });
});

test("only the priced cart navigation skips approval across clicks, keys and the harness", () => {
  const cart = el("Checkout $12.30", { storefront: true });
  for (const step of [cart, { ...cart, name: "Proceed to checkout $12.30" }]) {
    expect(clickNeedsApproval(step)).toBeUndefined();
    expect(keyNeedsApproval("Enter", step)).toBeUndefined();
    expect(harnessAsks(step)).toBe(false);
  }
  for (const commit of [
    { ...cart, storefront: false },
    { ...cart, submits: true },
    { ...cart, checkout: true },
    { ...cart, paymentFrame: true },
    { ...cart, context: "Payment method" },
    { ...cart, name: "Checkout $12.30 and pay" },
    { ...cart, name: "Place Order $12.30" },
    { ...cart, name: "Confirm and pay $12.30" },
  ]) {
    expect(clickNeedsApproval(commit)).toBeDefined();
    expect(keyNeedsApproval("Enter", commit)).toBeDefined();
    expect(harnessAsks(commit)).toBe(true);
    expect(isPurchase(commit)).toBe(true);
  }
});
