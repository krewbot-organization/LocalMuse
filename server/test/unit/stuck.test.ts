// Stuck tasks on a hosted assistant (turns/stuck.ts): a task is stopped only after 30 minutes with no engine
// event, no tool call starting or ending and almost no CPU; never when the CPU can't be read.
import { describe, expect, test } from "bun:test";
import { IDLE_CPU_SHARE, procCpuSeconds, STUCK_AFTER_MS, TaskWatch } from "../../src/turns/stuck.ts";

const MIN = 60_000;

describe("stuck tasks", () => {
  test("30 quiet minutes with idle processes: stuck on the running tool, or waiting for the model", () => {
    let cpu = 10;
    const read = () => cpu;
    const w = new TaskWatch(0);
    w.process(123);
    expect(w.check(0, read)).toBeUndefined();
    w.toolStarted("t1", "Terminal: sleep 9999", 1 * MIN);
    cpu += 0.001; // a whisper of CPU isn't a sign of life
    expect(w.check(30 * MIN, read)).toBeUndefined(); // 29 minutes since the tool started
    expect(w.check(31 * MIN, read)).toBe("Terminal: sleep 9999");

    const v = new TaskWatch(0);
    expect(v.check(STUCK_AFTER_MS, () => 0)).toBe("waiting for the model to answer");
  });

  test("CPU use, an engine event or a tool ending keeps it alive", () => {
    let cpu = 0;
    const read = () => cpu;
    const w = new TaskWatch(0);
    w.process(1);
    expect(w.check(0, read)).toBeUndefined();
    // Busy: more than 1% of a CPU over 20 minutes.
    cpu += 20 * 60 * IDLE_CPU_SHARE * 2;
    expect(w.check(20 * MIN, read)).toBeUndefined();
    expect(w.check(49 * MIN, read)).toBeUndefined(); // 29 quiet minutes since the busy look
    w.sign(49 * MIN);
    expect(w.check(78 * MIN, read)).toBeUndefined();
    w.toolStarted("a", "Search: x", 78 * MIN);
    w.toolFinished("a", 100 * MIN);
    expect(w.check(129 * MIN, read)).toBeUndefined();
    expect(w.check(130 * MIN, read)).toBe("waiting for the model to answer"); // the finished tool isn't named
  });

  test("never stuck when the CPU can't be read", () => {
    const w = new TaskWatch(0);
    expect(w.check(10 * STUCK_AFTER_MS, () => undefined)).toBeUndefined();
  });

  test("the CPU of a process tree comes from /proc on Linux; elsewhere there's no reading", () => {
    if (process.platform !== "linux") {
      expect(procCpuSeconds([process.pid])).toBeUndefined();
      return;
    }
    // Linux counts in ticks of 10 ms: use more than one first, or a fresh test process can read 0.
    const end = performance.now() + 50;
    while (performance.now() < end);
    const s = procCpuSeconds([process.pid]);
    expect(s).toBeGreaterThan(0);
    expect(procCpuSeconds([2 ** 30])).toBeUndefined(); // no such process
    expect(procCpuSeconds([])).toBeUndefined();
  });
});

test("silence: nothing from the engine and no tool running; a tool, waiting, compacting or a retry's wait isn't", () => {
  const w = new TaskWatch(0);
  expect(w.silentFor(30_000)).toBe(30_000);
  w.toolStarted("t1", "Bash: sleep", 1000);
  expect(w.silentFor(60_000)).toBe(0);
  w.toolFinished("t1", 60_000);
  expect(w.silentFor(70_000)).toBe(10_000);
  w.waiting = true;
  expect(w.silentFor(200_000)).toBe(0);
  w.waiting = false;
  // A retry at 250 s: quiet until then, then silence counts from it.
  w.quietUntil = 250_000;
  expect(w.silentFor(240_000)).toBe(0);
  expect(w.silentFor(260_000)).toBe(10_000);
  w.quietUntil = Infinity; // compacting
  expect(w.silentFor(1e9)).toBe(0);
});
