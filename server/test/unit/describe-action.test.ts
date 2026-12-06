// The approval card's text for a browser action (decisions of 2026-11-18): readable, not the form's machinery.
import { expect, test } from "bun:test";
import { describeAction, type ElementInfo } from "../../src/browser/actions.ts";
import type { Tab } from "../../src/browser/tab.ts";

const amazon = { url: () => "https://www.amazon.com/s?k=potatoes&ref=nb_sb_noss" } as unknown as Tab;

test("Add to cart: the site, the product with its price, and only the quantity", () => {
  const info = {
    name: "Add to cart",
    tag: "button",
    context:
      "Purchased Oct 2026 Produce, Organic Yellow Potatoes, 48 Ounce 4.5 4.5 out of 5 stars (867) 20K+ bought in past month Price, product page $5.99 $5 . 99 ( $2.00",
    fields: [
      { name: "anti-csrftoken-a2z", value: "hAloS4wa4HXm17iEUJXg01gS+kwn3PlAWWqQ/sgXEDTQAAAAAGr+eKwwNjlhNzZiMC1i", hidden: true },
      { name: "clientName", value: "EUIC_AddToCartFreshOGS_Search", hidden: true },
      { name: "items[0.base][asin]", value: "B07ZL4VGDR", hidden: true },
      { name: "items[0.base][offerListingId]", value: "8oH8F%2FEdW6L9j%2FJ1I9poIhikYYoHN%2BjEFi4XVnGAXydFlajYJ7ThSUlV", hidden: true },
      { name: "items[0.base][quantity]", value: "1", hidden: true },
    ],
  } as ElementInfo;
  const text = describeAction(amazon, "Click", info);
  expect(text.split("\n")[0]).toBe("Click “Add to cart” on amazon.com");
  expect(text).toContain("Organic Yellow Potatoes, 48 Ounce");
  expect(text).toContain("$5.99");
  expect(text).not.toContain("out of 5");
  expect(text).toContain("quantity = 1");
  for (const noise of ["csrf", "%2F", "EUIC_", "offerListingId"]) expect(text).not.toContain(noise);
  expect(text.split("\n").length).toBeLessThanOrEqual(3);
});

test("what the person typed into a form is shown, cut when long", () => {
  const page = { url: () => "https://example.com/contact" } as unknown as Tab;
  const info = { name: "Send", tag: "button", fields: [{ name: "message", value: "x".repeat(100) }] } as ElementInfo;
  expect(describeAction(page, "Click", info)).toBe(`Click “Send” on example.com\nSends: message = ${"x".repeat(60)}…`);
});
