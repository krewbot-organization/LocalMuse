import { expect, test } from "bun:test";
import { namesDay } from "../../src/checkin/named-day.ts";
import { namesTime, TIME_WORDS } from "../../src/checkin/time-words.ts";
import shared from "../../../protocol/fixtures/texts/time-words.json";

test.each(shared.sentences.map((s) => [s.language, s.sentence, s.hit] as const))("%s: %s → %p", (_, sentence, hit) => {
  expect(namesTime(sentence)).toBe(hit);
});

test("the Mac is tested with this very pattern", () => {
  // Changed it? Write TIME_WORDS into the file, and run the Mac's tests (TextsSinceTests).
  expect(shared.pattern).toBe(TIME_WORDS);
});

test("every lookbehind is one character: the Mac's patterns need them bounded", () => {
  expect(TIME_WORDS.match(/\(\?<!/g)).toHaveLength(1);
  expect(TIME_WORDS).not.toContain("\\b");
});

test("a long text takes no time", () => {
  const started = performance.now();
  for (const s of ["a ", "1", "in ", "12 ", "by "]) namesTime(s.repeat(100_000 / s.length));
  expect(performance.now() - started).toBeLessThan(500);
});

test("a day and its part as one word name that day", () => {
  // Written on a Tuesday.
  for (const [s, day] of [
    ["Ik zet ze vrijdagmiddag bij jullie", "2027-01-08"],
    ["Ich bring es Freitagabend vorbei", "2027-01-08"],
    ["Ich rufe Mittwochnachmittag an", "2027-01-06"],
    ["Jag kommer fredagskväll", "2027-01-08"],
    ["Ik ga er morgenochtend heen", "2027-01-06"],
    ["Ik bel je vanmiddag", "2027-01-05"],
  ] as const) {
    expect(namesDay(s, day, "2027-01-05"), s).toBe(true);
    expect(namesDay(s, "2027-01-09", "2027-01-05"), s).toBe(false);
  }
});

test("a weekday that changes inside when bent", () => {
  expect(namesDay("Będzie do piątku", "2027-01-08", "2027-01-05")).toBe(true);
  expect(namesDay("Do wtorku", "2027-01-12", "2027-01-05")).toBe(true);
});

test("days as they're written in texts", () => {
  for (const [s, day] of [
    ["ill drop the keys off tmrw", "2027-01-06"],
    ["you'll have it 2moro", "2027-01-06"],
    ["will call u tonite", "2027-01-05"],
    ["bringing it thurs", "2027-01-07"],
    ["bringing it thu", "2027-01-07"],
    ["back to you by tues", "2027-01-12"],
  ] as const) {
    expect(namesDay(s, day, "2027-01-05"), s).toBe(true);
    expect(namesDay(s, "2027-01-09", "2027-01-05"), s).toBe(false);
  }
});
