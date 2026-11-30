// The contract every WakeClock passes (AGENTS.md, "Platforms and extension points").
import { expect, test } from "bun:test";
import type { WakeClock } from "../../src/core/wake-clock.ts";

export interface WakeClockFixture {
  clock: WakeClock;
  /** What the machine's keeper knows now: when to wake it, and whether it may sleep. */
  observed(): { nextDue: number | undefined; busy: boolean };
}

export function wakeClockContract(name: string, setup: () => Promise<WakeClockFixture>): void {
  test(`${name}: the next due time is the earliest any owner has, and follows the owners as they change`, async () => {
    const f = await setup();
    expect(f.observed().nextDue).toBeUndefined();
    let a: number | undefined = 5_000;
    let b: number | undefined = 3_000;
    f.clock.register("a", () => a);
    f.clock.register("b", () => b);
    expect(f.observed().nextDue).toBe(3_000);
    b = undefined; // b has nothing planned any more
    expect(f.observed().nextDue).toBe(5_000);
    a = 1_000;
    expect(f.observed().nextDue).toBe(1_000);
    f.clock.register("a", () => 9_000); // registering again replaces
    expect(f.observed().nextDue).toBe(9_000);
  });

  test(`${name}: one owner failing doesn't hide the others`, async () => {
    const f = await setup();
    f.clock.register("broken", () => {
      throw new Error("no");
    });
    f.clock.register("fine", () => 7_000);
    expect(f.observed().nextDue).toBe(7_000);
  });

  test(`${name}: busy while anything holds it, idle once every hold is released`, async () => {
    const f = await setup();
    expect(f.observed().busy).toBe(false);
    const one = f.clock.hold("turn");
    const two = f.clock.hold("check-in");
    expect(f.observed().busy).toBe(true);
    one();
    one(); // releasing twice doesn't release the other hold
    expect(f.observed().busy).toBe(true);
    two();
    expect(f.observed().busy).toBe(false);
  });
}
