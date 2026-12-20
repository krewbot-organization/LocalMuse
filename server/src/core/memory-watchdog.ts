// The memory watchdog (Linux): when the whole machine thrashes for memory despite the browser's cap (browser-cgroup.sh),
// whatever the cause, the least recently used browser closes, so the server keeps answering. A 2 GB hosted assistant,
// 2026-12-20: Chrome at 1.68 GB, memory pressure "full" at 50-56% for over 20 minutes, the server stalled up to 217 s
// at a time, the relay dropped it as unresponsive and the apps showed no chats. A healthy machine sits near 0%.
import { readFileSync } from "node:fs";
import { logger } from "./log.ts";

const log = logger("memory");

/** Memory pressure "full" (avg10, percent) at or above this counts as thrashing. */
export const PRESSURE_FULL = 20;
/** Thrashing this long (in a row of readings) before acting; and the wait after acting before acting again. */
export const SUSTAINED_MS = 30_000;
/** How often the pressure is read. */
export const READ_EVERY_MS = 10_000;

/** "full avg10" from /proc/pressure/memory, or undefined where it can't be read (no PSI, not Linux). */
export function fullAvg10(text: string): number | undefined {
  const m = /^full avg10=([\d.]+)/m.exec(text);
  return m ? Number(m[1]) : undefined;
}

export interface MemoryWatchdogOptions {
  /** Frees memory: closes a browser. True when something was closed. */
  relieve: () => Promise<boolean>;
  /** The pressure file's text; default /proc/pressure/memory. */
  read?: () => string;
  now?: () => number;
}

export class MemoryWatchdog {
  private since: number | undefined;
  private timer: ReturnType<typeof setInterval> | undefined;
  private acting = false;
  /** Something was closed since the last heartbeat took it (the gateway files a memory-pressure alert). */
  private relieved = false;

  constructor(private readonly o: MemoryWatchdogOptions) {}

  /** Starts reading every READ_EVERY_MS, where the pressure can be read at all. */
  start(): void {
    if (this.timer || this.read() === undefined) return;
    this.timer = setInterval(() => void this.check(), READ_EVERY_MS);
    this.timer.unref?.();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** One reading: thrashing for SUSTAINED_MS closes a browser; then it waits SUSTAINED_MS again before the next. */
  async check(): Promise<void> {
    if (this.acting) return;
    const now = this.o.now?.() ?? Date.now();
    const full = this.read();
    if (full === undefined || full < PRESSURE_FULL) {
      this.since = undefined;
      return;
    }
    this.since ??= now;
    if (now - this.since < SUSTAINED_MS) return;
    this.acting = true;
    try {
      const closed = await this.o.relieve();
      log.info("memory pressure", { full, closed });
      if (closed) this.relieved = true;
    } catch (err) {
      log.warn("couldn't relieve memory pressure", { error: String(err) });
    } finally {
      this.acting = false;
      // The next act needs another SUSTAINED_MS of thrashing, counted from now.
      this.since = this.o.now?.() ?? Date.now();
    }
  }

  /** The heartbeat's claim: a browser was closed for memory since the last one. */
  heartbeatClaims(): Record<string, unknown> {
    if (!this.relieved) return {};
    this.relieved = false;
    return { memoryPressure: true };
  }

  private read(): number | undefined {
    try {
      return fullAvg10(this.o.read ? this.o.read() : readFileSync("/proc/pressure/memory", "utf8"));
    } catch {
      return undefined;
    }
  }
}
