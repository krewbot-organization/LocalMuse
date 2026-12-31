// What counts as already told: a message of the assistant's own that speaks of the item. In doubt it doesn't.
import { expect, test } from "bun:test";
import { newAmount, tellings } from "../../src/checkin/told.ts";

const told = (title: string, status: string, message: string) => tellings({ title, status }, [message]).length > 0;

test("a message that has most of the title", () => {
  const m = "Heads-up: Robin's training sign-up for the new booking system is due Tuesday.";
  expect(told("Sign up for the booking-system training (Robin)", "Due 15 Dec", m)).toBe(true);
  expect(told("Pay the water bill for the summer house", "Due 15 Dec", m)).toBe(false);
});

test("one word of the title and most of the status: told in other words", () => {
  const m = "All three answered. Sunny Trails is $340 early-bird until Monday, then $380, with 3 spots left; Riverside costs $395 a week.";
  const status = "Sunny Trails $340 early-bird until Monday (then $380), 3 spots left; Riverside $395";
  expect(told("Decide on a spring break week at Sunny Trails", status, m)).toBe(true);
  expect(told("Decide on a holiday for Robin", status, m)).toBe(false);
});

test("alike isn't the same", () => {
  expect(told("Reply to Anna", "She asked on Monday", "Mark is waiting for a reply about the lease.")).toBe(false);
  expect(told("Pay the phone bill", "Due today", "The water bill is due today: pay it online.")).toBe(false);
});

test("an amount nobody mentioned", () => {
  const item = { title: "Pay the garage", status: "€181.50 due Friday, was 165 EUR" };
  expect(newAmount(item, ["The garage wants €181.50 by Friday, up from €165."])).toBe(false);
  expect(newAmount(item, ["The garage wants €165 by Friday."])).toBe(true);
  expect(newAmount({ title: "Call at 9", status: "Room 12" }, [""])).toBe(false);
});
