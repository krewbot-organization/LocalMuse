// What the person was told of an item: kept by its source, and what counts as a new amount.
import { expect, test } from "bun:test";
import { amounts, facts, Told } from "../../src/checkin/told.ts";
import { sentences } from "../../src/checkin/check-in.ts";
import { openDatabase } from "../../src/db/database.ts";

const ITEM = { title: "Pay the October rent for Harbour Street", status: "€900, by 5pm" };

test("the same source is the same item, also closed and added again; another source is another one", () => {
  let now = 1000;
  const told = new Told(openDatabase(":memory:"), () => now);
  told.said({ ...ITEM, id: "a", sourceRef: "gmail:t1" }, "2026-10-08", "Pay €900 today.");
  expect(told.get({ id: "b", sourceRef: "gmail:t1" })).toEqual({ id: "a", day: "2026-10-08", at: 1000, facts: ["900", "17:00"] });
  expect(told.get({ id: "a", sourceRef: "gmail:t2" })).toBeUndefined();
  told.said({ ...ITEM, id: "c" }, "2026-10-08");
  expect(told.get({ id: "c" })?.id).toBe("c");
  now += 181 * 86_400_000;
  told.prune();
  expect(told.get({ id: "c" })).toBeUndefined();
});

test("amounts are compared as numbers in the usual currencies, times of day as 24 hours", () => {
  expect([...amounts("€1.200,50, 1,200.50 EUR, $340/wk, 1500 kr, 120 euros, USD 95, 65.00 €, €1,200")]).toEqual([
    1200.5, 340, 1500, 120, 95, 65, 1200,
  ]);
  expect([...amounts("Room 12 at 9:30, 3 spots, 2 kroketten")]).toEqual([]);
  expect([...amounts("CHF 1'500, 2 200 kr, Rs 900, ₪80, in 2026 900 kr")]).toEqual([1500, 2200, 900, 80]);
  expect([...facts("€65, 5pm, 17:00, 9:30 a.m., 12 am, 1:0, 3 spots")]).toEqual(["65", "17:00", "9:30", "0:00"]);
  const t = performance.now();
  amounts("9".repeat(100_000));
  expect(performance.now() - t).toBeLessThan(1000);
});

test("a sentence goes to the id on its own line", () => {
  const [a, b] = ["0a".repeat(11), "0b".repeat(11)];
  expect([...sentences(`${a}:\n- **${b}**: Call Lee: he waits.  \nDone.`)]).toEqual([[b, "Call Lee: he waits."]]);
});
