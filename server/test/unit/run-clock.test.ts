// A scheduled run's working time (turns/stuck.ts RunClock): waiting for the person and sleep don't count.
import { expect, test } from "bun:test";
import { RUN_CAP_GAP_MS, RunClock, cappedNote, cappedResult } from "../../src/turns/stuck.ts";

const CAP = 30_000;
const GRACE = 3_000;

test("counts the time between looks, not while it waits for the person, and only a little across a gap", () => {
  const c = new RunClock(0, CAP, GRACE);
  let now = 0;
  const look = (ms: number, paused = false, running = 0) => c.look((now += ms), paused, running);
  for (let i = 0; i < 4; i++) expect(look(1000)).toBe(false); // 4 s
  for (let i = 0; i < 100; i++) expect(look(1000, true)).toBe(false); // waiting on a card: 100 s, not counted
  expect(look(3_600_000)).toBe(false); // the machine slept an hour: counts as RUN_CAP_GAP_MS only
  for (let i = 0; i < 30 - 4 - RUN_CAP_GAP_MS / 1000 - 1; i++) expect(look(1000)).toBe(false);
  expect(look(1000)).toBe(true); // 30 s, nothing under way: stop
});

test("at the cap a step under way has the grace, counted as working time", () => {
  const c = new RunClock(0, CAP, GRACE);
  let now = 0;
  const look = (ms: number, running: number, paused = false) => c.look((now += ms), paused, running);
  for (let i = 0; i < 3; i++) expect(look(RUN_CAP_GAP_MS, 1)).toBe(false); // at the cap, a step running
  expect(c.over).toBe(true); // no new step starts
  expect(look(50_000, 1, true)).toBe(false); // a checkout waiting on its card: not counted
  expect(look(2000, 1)).toBe(false);
  expect(look(1000, 1)).toBe(true); // the grace is over: stopped anyway
  const d = new RunClock(0, CAP, GRACE);
  for (let i = 0; i < 3; i++) expect(d.look((i + 1) * RUN_CAP_GAP_MS, false, 1)).toBe(false);
  expect(d.look(3 * RUN_CAP_GAP_MS + 1000, false, 0)).toBe(true); // the step ended: stop
});

test("the note", () => {
  expect(cappedNote(2 * 3_600_000)).toBe("Stopped after 2 hours of work, before it finished.");
  expect(cappedNote(2 * 3_600_000, "Send email")).toBe(
    "Stopped after 2 hours of work, before it finished. It was stopped during a step (Send email), so whether that step went through is unknown.",
  );
  expect(cappedResult(2 * 3_600_000)).toBe("failed: stopped after 2 hours of work");
  expect(cappedResult(2 * 3_600_000, "x")).toBe("failed: stopped after 2 hours of work; a step's outcome is unknown");
});
