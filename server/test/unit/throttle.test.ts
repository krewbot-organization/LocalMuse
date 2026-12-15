// The throttle signal for the browser machine (design §14): CPU steal from /proc/stat, ≥ 30% of a window's CPU time.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cpuTimes, ThrottleMeter } from "../../src/core/throttle.ts";

const dir = mkdtempSync(join(tmpdir(), "krewbot-throttle-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const stat = join(dir, "stat");
/** A /proc/stat whose cpu line has this much busy, idle and stolen time. */
const write = (busy: number, idle: number, steal: number) =>
  writeFileSync(stat, `cpu  ${busy} 0 0 ${idle} 0 0 0 ${steal} 0 0\ncpu0 1 2 3 4 5 6 7 8 0 0\nintr 1\n`);

test("reads the cpu line: all the time and the stolen part", () => {
  expect(cpuTimes("cpu  10 1 2 80 3 0 1 3 0 0\ncpu0 1\n")).toEqual({ total: 100, steal: 3 });
  expect(cpuTimes("nothing")).toBeUndefined();
});

test("a window with steal ≥ 30% is throttled; less, or a counter that went back, isn't", () => {
  const seen: number[] = [];
  let now = 1000;
  const m = new ThrottleMeter({ statFile: () => stat, onThrottled: (at) => seen.push(at), now: () => now });
  write(0, 0, 0);
  expect(m.sample()).toBeUndefined();
  write(990, 0, 10); // 1% stolen: busy but not throttled
  expect(m.sample()).toBeCloseTo(0.01);
  expect(seen).toEqual([]);
  now = 2000;
  write(1690, 0, 310); // the next 1000 ticks: 300 stolen
  expect(m.sample()).toBeCloseTo(0.3);
  expect(seen).toEqual([2000]);
  write(0, 0, 0);
  expect(m.sample()).toBeUndefined();
  expect(seen).toEqual([2000]);
});

test("severe throttling needs consecutive samples and expires even without another sample", () => {
  let now = 0;
  let stolen = 0;
  const m = new ThrottleMeter({ statFile: () => stat, onThrottled: () => {}, now: () => now });
  const sample = (percent: number) => {
    now += 10_000;
    stolen += percent;
    write(now / 100 - stolen, 0, stolen);
    m.sample();
    return m.severe;
  };
  sample(0);
  expect(sample(80)).toBe(false);
  expect(sample(59)).toBe(false);
  expect(sample(60)).toBe(false);
  expect(sample(90)).toBe(true);
  expect(sample(80)).toBe(true);
  expect(sample(0)).toBe(true);
  now += 20_000;
  expect(m.severe).toBe(false);
  expect(sample(80)).toBe(false);
});
