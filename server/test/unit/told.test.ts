// What the person was told of an item: kept by its source, and what counts as a new amount.
import { expect, test } from "bun:test";
import { amounts, newAmount, Told } from "../../src/checkin/told.ts";
import { openDatabase } from "../../src/db/database.ts";

test("the same source is the same item, also closed and added again; another source is another one", () => {
  const told = new Told(openDatabase(":memory:"), () => 1000);
  const rent = { title: "Pay the October rent for Harbour Street", status: "€900 due", dueDate: "2026-10-09" };
  told.said({ ...rent, id: "a", sourceRef: "gmail:t1" }, "2026-10-08");
  expect(told.get({ id: "b", sourceRef: "gmail:t1" })).toMatchObject({ title: rent.title, due: "2026-10-09", day: "2026-10-08" });
  expect(told.get({ id: "a", sourceRef: "gmail:t2" })).toBeUndefined();
  told.said({ ...rent, id: "c" }, "2026-10-08");
  expect(told.get({ id: "c" })?.title).toBe(rent.title);
});

test("news is kept until the item is said again; old ones are dropped", () => {
  let now = 1000;
  const told = new Told(openDatabase(":memory:"), () => now);
  const item = { id: "a", sourceRef: "cal:e1", title: "Dentist", status: "Tuesday" };
  told.news("cal:e1");
  expect(told.get(item)).toBeUndefined();
  told.said(item, "2026-10-08");
  told.news("cal:e1");
  told.notToday(item, "2026-10-09");
  expect(told.get(item)).toMatchObject({ news: true, day: "2026-10-09" });
  told.said(item, "2026-10-10");
  expect(told.get(item)!.news).toBeUndefined();
  now += 181 * 86_400_000;
  told.prune();
  expect(told.get(item)).toBeUndefined();
});

test("amounts are compared as numbers, in the usual currencies", () => {
  expect([...amounts("€1.200,50, 1,200.50 EUR, $340/wk, 1500 kr, 120 euros, USD 95, 65.00 €, €1,200")]).toEqual([
    1200.5, 340, 1500, 120, 95, 65, 1200,
  ]);
  expect([...amounts("Room 12 at 9:30, 3 spots, 2 kroketten")]).toEqual([]);
  expect(newAmount({ title: "Rent", status: "1500 kr" }, { title: "Rent", status: "1200 kr" })).toBe(true);
  expect(newAmount({ title: "Bill", status: "€65 by Friday" }, { title: "Pay €65.00", status: "" })).toBe(false);
  const t = performance.now();
  amounts("9".repeat(100_000));
  expect(performance.now() - t).toBeLessThan(1000);
});
