// Whether a hosted assistant's machine is being throttled (design §14, browser machine): CPU steal, read from its own
// /proc/stat every 10 s. Steal is the time the host gave the machine's virtual CPUs to others while they wanted to
// run: unthrottled under full load it stays at 0.2–1.2%, throttled at 77–93% (measured 2026-12-05; a fresh machine
// under busy loops went 0.5% → 42% → 91% in about 80 s). A window with steal ≥ 30% of its CPU time is throttled.
import { readFileSync } from "node:fs";
import { logger } from "./log.ts";

const log = logger("throttle");

export const THROTTLE_STEAL = 0.3;
export const THROTTLE_EVERY_MS = 10_000;

/** /proc/stat's `cpu` line: all CPU time and the stolen part (clock ticks since boot). */
export function cpuTimes(text: string): { total: number; steal: number } | undefined {
  const line = text.split("\n").find((l) => /^cpu\s/.test(l));
  if (!line) return undefined;
  const f = line.trim().split(/\s+/).slice(1).map(Number);
  if (f.length < 8 || f.some((n) => !Number.isFinite(n))) return undefined;
  // user nice system idle iowait irq softirq steal (guest time is already in user).
  const total = f.slice(0, 8).reduce((a, b) => a + b, 0);
  return { total, steal: f[7]! };
}

export interface ThrottleMeterOptions {
  /** Where to read the CPU times (default /proc/stat; a test mode may name a file it writes). */
  statFile?: () => string;
  /** A throttled window just ended, at this wall-clock time (ms). */
  onThrottled: (at: number) => void;
  now?: () => number;
  everyMs?: number;
}

export class ThrottleMeter {
  private severeAt?: number;
  private limitedUntil = 0;

  /** Two consecutive samples with most of the CPU stolen. Expire even if the meter stops reporting. */
  get severe(): boolean {
    return (this.o.now ?? Date.now)() < this.limitedUntil;
  }

  private last?: { total: number; steal: number };
  private timer?: ReturnType<typeof setInterval>;

  constructor(private readonly o: ThrottleMeterOptions) {}

  start(): void {
    this.sample();
    this.timer = setInterval(() => this.sample(), this.o.everyMs ?? THROTTLE_EVERY_MS);
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** One look: the share stolen since the last one, or undefined (the first look, or nothing to read). */
  sample(): number | undefined {
    const previousSevere = this.severeAt;
    this.severeAt = undefined;
    let now: { total: number; steal: number } | undefined;
    try {
      now = cpuTimes(readFileSync(this.o.statFile?.() ?? "/proc/stat", "utf8"));
    } catch {
      return undefined;
    }
    if (!now) return undefined;
    const before = this.last;
    this.last = now;
    if (!before) return undefined;
    const total = now.total - before.total;
    // A counter that went back (a test file rewritten, a reboot): this window says nothing.
    if (total <= 0 || now.steal < before.steal) return undefined;
    const share = (now.steal - before.steal) / total;
    const at = (this.o.now ?? Date.now)();
    if (share >= 0.6) {
      const interval = this.o.everyMs ?? THROTTLE_EVERY_MS;
      if (previousSevere !== undefined && at - previousSevere <= 2 * interval) this.limitedUntil = at + 3 * interval;
      this.severeAt = at;
    }
    if (share >= THROTTLE_STEAL) {
      log.info("throttled: CPU steal", { percent: Math.round(share * 1000) / 10 });
      this.o.onThrottled(at);
    }
    return share;
  }
}
