// A scheduled run's working time (turns/stuck.ts RunClock): waiting for the person and sleep don't count.
import { expect, test } from "bun:test";
import { RUN_CAP_GAP_MS, RunClock, cappedNote } from "../../src/turns/stuck.ts";

const CAP = 10_000;
const GRACE = 3_000;

test("counts the time between looks, not while it waits for the person, nor across a gap", () => {
  const c = new RunClock(0, CAP, GRACE);
  let now = 0;
  const look = (ms: number, paused = false, running = 0) => c.look((now += ms), paused, running);
  for (let i = 0; i < 4; i++) expect(look(1000)).toBe(false); // 4 s
  for (let i = 0; i < 100; i++) expect(look(1000, true)).toBe(false); // waiting on a card: 100 s, not counted
  expect(look(RUN_CAP_GAP_MS + 1)).toBe(false); // the machine slept: not counted
  for (let i = 0; i < 5; i++) expect(look(1000)).toBe(false); // 9 s
  expect(look(1000)).toBe(true); // 10 s, nothing under way: stop
});

test("at the cap a step under way has the grace, counted as working time", () => {
  const c = new RunClock(0, CAP, GRACE);
  let now = 0;
  const look = (ms: number, running: number, paused = false) => c.look((now += ms), paused, running);
  expect(look(CAP, 1)).toBe(false); // at the cap, a step running
  expect(c.over).toBe(true); // no new step starts
  expect(look(50_000, 1, true)).toBe(false); // a checkout waiting on its card: not counted
  expect(look(2000, 1)).toBe(false);
  expect(look(1000, 1)).toBe(true); // the grace is over: stopped anyway
  const d = new RunClock(0, CAP, GRACE);
  expect(d.look(CAP, false, 1)).toBe(false);
  expect(d.look(CAP + 1000, false, 0)).toBe(true); // the step ended: stop
});

test("the note", () => {
  expect(cappedNote(2 * 3_600_000)).toBe("Stopped after 2 hours of work, before it finished.");
  expect(cappedNote(2 * 3_600_000, "Send email")).toBe(
    "Stopped after 2 hours of work, before it finished. It was stopped during a step (Send email), so whether that step went through is unknown.",
  );
});
