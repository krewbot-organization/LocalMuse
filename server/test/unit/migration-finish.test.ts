// B9: when the answer to a migration's final copy is lost, the old server asks the new one whether it took the
// copy before taking its relay link back (migration.ts tookFinalCopy).
import { expect, test } from "bun:test";
import { tookFinalCopy } from "../../src/migration/migration.ts";
import type { ReceiverState } from "../../src/migration/receiver.ts";

const run = (states: Array<ReceiverState | undefined>, marker = false, waitMs = 1000) => {
  let i = 0;
  let markerAsked = 0;
  return tookFinalCopy({
    status: async () => states[Math.min(i++, states.length - 1)],
    marker: async () => (markerAsked++, marker),
    waitMs,
    everyMs: 1,
  }).then((took) => ({ took, asked: i, markerAsked }));
};

test("done: it took it; still finishing: ask again", async () => {
  expect(await run(["done"])).toEqual({ took: true, asked: 1, markerAsked: 0 });
  expect(await run(["finishing", "finishing", "done"])).toMatchObject({ took: true, asked: 3 });
});

test("it answers that it didn't (checked again, or failed): not taken", async () => {
  expect((await run(["finishing", "checked"])).took).toBe(false);
  expect((await run(["failed"])).took).toBe(false);
});

test("no answer: the done marker on the machine decides; with neither, not taken once the wait is over", async () => {
  expect(await run([undefined], true)).toEqual({ took: true, asked: 1, markerAsked: 1 });
  expect(await run([undefined, "done"])).toMatchObject({ took: true, asked: 2 });
  const gaveUp = await run([undefined], false, 30);
  expect(gaveUp.took).toBe(false);
  expect(gaveUp.markerAsked).toBeGreaterThan(1);
});

test("S3: finishing keeps it waiting past the no-answer wait; only silence for the whole wait gives up", async () => {
  const started = Date.now();
  const took = await tookFinalCopy({
    // Finishing for 3 waits' worth, then silent for a quarter of a wait, then done (waits long enough that a slow
    // machine's scheduling never stretches the silence into a whole one).
    status: async () => (Date.now() - started < 900 ? "finishing" : Date.now() - started < 975 ? undefined : "done"),
    marker: async () => false,
    waitMs: 300,
    everyMs: 5,
  });
  expect(took).toBe(true);
});

test("still finishing after the cap (2 h; shorter here): not taken, unless the done marker is there", async () => {
  const opts = { status: async () => "finishing" as const, waitMs: 1000, maxMs: 40, everyMs: 1 };
  expect(await tookFinalCopy({ ...opts, marker: async () => false })).toBe(false);
  expect(await tookFinalCopy({ ...opts, marker: async () => true })).toBe(true);
});
