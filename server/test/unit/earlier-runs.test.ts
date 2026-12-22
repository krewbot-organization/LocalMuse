// A repeating task's brief lists its earlier runs, short and bounded.
import { expect, test } from "bun:test";
import { EARLIER_RUNS, earlierRunsText } from "../../src/schedules/earlier-runs.ts";

const at = Date.UTC(2027, 1, 17, 19); // 14:00 in New York

test("oldest first, in the task's time zone, with what was approved; nothing without runs", () => {
  expect(earlierRunsText([], "UTC")).toBe("");
  const text = earlierRunsText(
    [
      { startedAt: at + 4 * 3600_000, result: "no change", approved: [] },
      { startedAt: at, result: "opened 2 vents", approved: [{ action: "Click Open\non the vents page", ran: true }] },
    ],
    "America/New_York",
  ).replace(/\u202f/g, " ");
  expect(text).toBe(
    "\n\nEarlier runs of this task (don't do again what they did):\n- Feb 17, 2027, 2:00 PM: opened 2 vents\n  The user approved, and it then ran: Click Open on the vents page\n- Feb 17, 2027, 6:00 PM: no change",
  );
});

test("at most the last few runs; long ones cut, the oldest left out first", () => {
  const run = (i: number, action: string) => ({
    startedAt: at - i * 3600_000,
    result: `r${i}`,
    approved: Array(9).fill({ action, ran: false }),
  });
  const short = earlierRunsText(
    Array.from({ length: 20 }, (_, i) => ({ ...run(i, "x"), approved: [] })),
    "UTC",
  );
  expect(short.match(/: r\d+/g)).toHaveLength(EARLIER_RUNS);
  const long = earlierRunsText(
    Array.from({ length: 20 }, (_, i) => run(i, "word ".repeat(500))),
    "UTC",
  );
  expect(long.length).toBeLessThan(1_700);
  expect(long).toContain(": r0");
  expect(long).not.toContain(": r4");
});
