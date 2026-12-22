// A date field's value is set whole from what the agent typed (browser/date-fields.ts): ISO or a local form that can
// only be read one way; a day/month that could be either asks for YYYY-MM-DD rather than guess.
import { expect, test } from "bun:test";
import { dateFieldValue } from "../../src/browser/date-fields.ts";

test.each([
  ["date", "1974-08-03", "1974-08-03"],
  ["date", "1974/8/3", "1974-08-03"],
  ["date", "21/05/2027", "2027-05-21"],
  ["date", "05/21/2027", "2027-05-21"],
  ["date", "21.05.2027", "2027-05-21"],
  ["date", "05/05/2026", "2026-05-05"],
  ["datetime-local", "2027-05-21T16:45", "2027-05-21T16:45"],
  ["datetime-local", "2027-05-21 4:45 pm", "2027-05-21T16:45"],
  ["time", "9:05", "09:05"],
  ["time", "8 pm", "20:00"],
  ["month", "2027-05", "2027-05"],
  ["month", "05/2027", "2027-05"],
  ["week", "2027-W20", "2027-W20"],
] as const)("%s %p → %p", (type, text, value) => {
  expect(dateFieldValue(type, text)).toEqual({ value });
});

test("a date that reads two ways, or isn't a date, is refused with the form to use", () => {
  expect(dateFieldValue("date", "03/08/1974")).toEqual({
    error: "“03/08/1974” could be day/month or month/day: type the date as YYYY-MM-DD (e.g. 1974-08-03).",
  });
  expect("error" in dateFieldValue("date", "2026-02-30")).toBe(true);
  expect("error" in dateFieldValue("date", "next Friday")).toBe(true);
  expect("error" in dateFieldValue("time", "25:00")).toBe(true);
  expect("error" in dateFieldValue("datetime-local", "2027-05-21")).toBe(true);
  expect(dateFieldValue("date", " ")).toEqual({ value: "" });
});
