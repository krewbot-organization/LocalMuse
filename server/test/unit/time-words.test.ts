import { expect, test } from "bun:test";
import { namesDay } from "../../src/checkin/named-day.ts";
import { namesTime, TIME_WORDS } from "../../src/checkin/time-words.ts";
import sentences from "../fixtures/time-words.json";

test.each(sentences.map((s) => [s.language, s.sentence, s.hit] as const))("%s: %s → %p", (_, sentence, hit) => {
  expect(namesTime(sentence)).toBe(hit);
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

test("a weekday that changes inside when bent", () => {
  expect(namesDay("Będzie do piątku", "2027-01-08", "2027-01-05")).toBe(true);
  expect(namesDay("Do wtorku", "2027-01-12", "2027-01-05")).toBe(true);
});
