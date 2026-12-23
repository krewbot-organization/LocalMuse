// The approval card's text for a browser action (decisions of 2026-11-18): readable, not the form's machinery.
import { expect, test } from "bun:test";
import { describeAction, siteOf, type ElementInfo } from "../../src/browser/actions.ts";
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

test("the site is its host; on a loopback or IP address, the site's own name and where it runs", () => {
  expect(siteOf("https://www.opentable.com/r/luigis", "OpenTable")).toBe("opentable.com");
  expect(siteOf("http://127.0.0.1:8080/booking/B1001", "Luigi's")).toBe("“Luigi's” (this computer)");
  expect(siteOf("http://localhost:3000/", "")).toBe("a page on this computer");
  expect(siteOf("http://[::1]:3000/", undefined)).toBe("a page on this computer");
  expect(siteOf("http://192.168.1.20/admin", "Router")).toBe("“Router” (192.168.1.20)");
  expect(siteOf("http://192.168.1.20/admin")).toBe("192.168.1.20");
});

test("a button alone in its form: the card names what it acts on from the block around it", () => {
  const page = { url: () => "http://127.0.0.1:8797/s/luigis/bookings/B1001" } as unknown as Tab;
  const info = {
    name: "Cancel booking",
    tag: "button",
    context: "",
    about: "Booking B1001 Friday 19 December at 19:00, 4 guests, Elena Bassi. Cancel booking",
    siteName: "Luigi's",
    fields: [],
  } as unknown as ElementInfo;
  expect(describeAction(page, "Click", info)).toBe(
    "Click “Cancel booking” on “Luigi's” (this computer)\nBooking B1001 Friday 19 December at 19:00, 4 guests, Elena Bassi",
  );
});

// Typed values were cut at 60 characters and a hidden field the agent set was left out: the card hid what went.
test("what was filled in is shown whole, hidden or not; what the page gave the form is cut", () => {
  const page = { url: () => "https://example.com/contact" } as unknown as Tab;
  const info = {
    name: "Send",
    tag: "button",
    fields: [
      { name: "message", value: "y".repeat(100), changed: true },
      { name: "note", value: "z".repeat(40), hidden: true, changed: true },
      { name: "ref", value: "q".repeat(40), hidden: true },
    ],
  } as ElementInfo;
  expect(describeAction(page, "Click", info)).toBe(
    `Click “Send” on example.com\nSends: message = ${"y".repeat(100)}, note = ${"z".repeat(40)}`,
  );
});
