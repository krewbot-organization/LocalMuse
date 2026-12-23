import { expect, test } from "bun:test";
import { FilledCarts, clickNeedsApproval, type ElementInfo } from "../../src/browser/actions.ts";

const button = (name: string, context: string, extra: Partial<ElementInfo> = {}) =>
  ({ name, tag: "button", button: true, context, submits: true, fields: [{ name: "line", value: "7" }], ...extra }) as ElementInfo;
const shop = "main shop.example";

// What KrewBot put in a cart it takes out again without a card (owner, 2026-12-22); the person's own items, the
// checkout and other sites keep theirs.
test("a cart item KrewBot added is removed without a card; anything else asks as before", () => {
  const carts = new FilledCarts();
  carts.ran(shop, button("Add to cart", "Blue ceramic mug, 350 ml $12.00 Add to cart"));
  carts.ran(shop, button("Add to basket", "Walnut cutting board $40.00 Add to basket"));

  const named = button("Remove Blue ceramic mug, 350 ml", "Blue ceramic mug, 350 ml × 1 $12.00 Remove");
  expect(clickNeedsApproval(named)).toBe("submits a form");
  expect(carts.removesOwn(shop, named)).toBe(true);
  expect(carts.removesOwn(shop, button("Remove", "Walnut cutting board × 2 $80.00 Remove"))).toBe(true);
  expect(carts.removesOwn(shop, button("Remove item", "walnut  cutting   board Qty 1"))).toBe(true);

  // The person's own item, another site, the checkout, a deletion or a sensitive detail: as before.
  expect(carts.removesOwn(shop, button("Remove Linen tea towel", "Linen tea towel × 1 Remove"))).toBe(false);
  expect(carts.removesOwn("main other.example", named)).toBe(false);
  expect(carts.removesOwn("other shop.example", named)).toBe(false);
  expect(carts.removesOwn(shop, button("Remove Blue ceramic mug, 350 ml", "Blue ceramic mug Order total $12.00 Place order"))).toBe(false);
  expect(carts.removesOwn(shop, button("Delete Blue ceramic mug", "Blue ceramic mug × 1"))).toBe(false);
  expect(carts.removesOwn(shop, button("Remove", "mug × 1"))).toBe(false);
  expect(
    carts.removesOwn(
      shop,
      button("Remove Blue ceramic mug, 350 ml", "Blue ceramic mug × 1", { fields: [{ name: "date_of_birth", value: "1990-04-02" }] }),
    ),
  ).toBe(false);
  // A click that didn't add (a "Remove" of something never added, a search) records nothing.
  carts.ran(shop, button("Remove Linen tea towel", "Linen tea towel × 1"));
  expect(carts.removesOwn(shop, button("Remove Linen tea towel", "Linen tea towel × 1 Remove"))).toBe(false);
});
