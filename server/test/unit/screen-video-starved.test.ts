// The live video steps down when ffmpeg is starved of CPU. Work runs below the server, so the server's own timers
// stay on time while ffmpeg falls behind: its own rate (the frames it writes) says so. A still page (mpdecimate sends
// nothing) or one that changes now and then is no sign of it.
import { expect, test } from "bun:test";
import { Adapter, TIERS } from "../../src/browser/screen-video.ts";

/** Steps the adapter every 500 ms for `seconds`, ffmpeg writing `perSecond(second)` frames each second. */
function run(a: Adapter, seconds: number, perSecond: (s: number) => number, start = { t: 10_000, frames: 0, packets: 0 }) {
  let stepped = 0;
  for (let i = 0; i < seconds * 2; i++) {
    start.t += 500;
    start.frames += perSecond(Math.floor(i / 2)) / 2;
    start.packets += 100;
    if (a.step(start.t, start.packets, 0, Math.floor(start.frames))) stepped++;
  }
  return stepped;
}

test("ffmpeg writing a moving page at under 60% of its rate for 5 s steps the rate down", () => {
  const a = new Adapter();
  const fps = TIERS[0].fps;
  expect(run(a, 6, () => fps * 0.4)).toBe(1);
  expect(a.tier).toBe(1);
});

test("at its rate, or on a page that's still or changes now and then, it stays", () => {
  for (const perSecond of [() => TIERS[0].fps, () => 0, (s: number) => (s % 3 ? 0 : 3)]) {
    const a = new Adapter();
    expect(run(a, 20, perSecond)).toBe(0);
    expect(a.tier).toBe(0);
  }
});

test("a severely throttled host caps the local stream even when the encoder keeps up, then recovers", () => {
  const a = new Adapter();
  for (let t = 500; t <= 30_000; t += 500) {
    a.step(t, t, 0, 0, true);
    expect(TIERS[a.tier]!.fps).toBe(6);
  }
  expect(run(a, 40, () => 0, { t: 30_000, packets: 30_000, frames: 0 })).toBe(3);
  expect(a.tier).toBe(0);
});
