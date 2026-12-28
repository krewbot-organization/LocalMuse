// The memory watchdog (Linux): when the machine thrashes for memory, the server's own Chrome moves to the browser
// machine; if it can't, a browser closes only when the machine itself is short of memory, so the server keeps
// answering. A 2 GB hosted assistant, 2026-12-20: Chrome at 1.68 GB, memory pressure "full" at 50-56% for over 20
// minutes, the server stalled up to 217 s at a time, the relay dropped it as unresponsive and the apps showed no chats.
// A healthy machine sits near 0%.
//
// Amended (owner, 2026-12-27, "Move it, else keep it open"): /proc/pressure/memory counts Chrome reclaiming inside its
// cap (browser-cgroup.sh) as the whole machine's pressure, although the cap keeps it from the rest. Dough, 2026-12-27:
// Chrome at its 1,170 MB cap, "full" 53-66%, about 300 MB still available outside, no server stall; the watchdog closed
// its browser six times in eleven minutes as the agent reopened the same page.
import { readFileSync } from "node:fs";
import { logger } from "./log.ts";

const log = logger("memory");

/** Memory pressure "full" (avg10, percent) at or above this counts as thrashing. */
export const PRESSURE_FULL = 20;
/** Thrashing this long (in a row of readings) before acting; and the wait after acting before acting again. */
export const SUSTAINED_MS = 30_000;
/** How often the pressure is read. */
export const READ_EVERY_MS = 10_000;
/**
 * Memory available to the machine (MemAvailable) below which it is itself short, cap or no cap: a browser closes then.
 * Above it, a browser the cap is containing stays open. Measured: see the decision (D297, amended 2026-12-27).
 */
export const MACHINE_SHORT_KB = 200 * 1024;

/** MemAvailable (kB) from /proc/meminfo, or undefined. */
export function availableKb(text: string): number | undefined {
  const m = /^MemAvailable:\s+(\d+)\s+kB/m.exec(text);
  return m ? Number(m[1]) : undefined;
}

/** What the watchdog did about one stretch of thrashing. */
export type Relief = "moved" | "waiting" | "kept" | "closed" | "none";

/** "full avg10" from /proc/pressure/memory, or undefined where it can't be read (no PSI, not Linux). */
export function fullAvg10(text: string): number | undefined {
  const m = /^full avg10=([\d.]+)/m.exec(text);
  return m ? Number(m[1]) : undefined;
}

export interface MemoryWatchdogOptions {
  /** Frees memory: closes a browser. True when something was closed. */
  relieve: () => Promise<boolean>;
  /** Moves the server's own Chrome to the browser machine. True when it moved. */
  move?: () => Promise<boolean>;
  /** A move is under way or waits for a quiet moment (a started browser machine kept): nothing closes meanwhile. */
  moving?: () => boolean;
  /** Chrome runs under its memory cap here (browser-cgroup.sh): its own reclaim can't starve the rest. */
  capped?: () => boolean;
  /** The pressure file's text; default /proc/pressure/memory. */
  read?: () => string;
  /** /proc/meminfo's text. */
  meminfo?: () => string;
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
      const relief = await this.relieve();
      log.info("memory pressure", { full, relief, availableMb: this.availableMb() });
      if (relief === "closed") this.relieved = true;
    } catch (err) {
      log.warn("couldn't relieve memory pressure", { error: String(err) });
    } finally {
      this.acting = false;
      // The next act needs another SUSTAINED_MS of thrashing, counted from now.
      this.since = this.o.now?.() ?? Date.now();
    }
  }

  /**
   * Move first (the same pages, on the browser machine). Else, with Chrome under its cap and the machine itself not
   * short (MACHINE_SHORT_KB), the cap is containing it: nothing closes. Else the least recently used browser closes.
   */
  private async relieve(): Promise<Relief> {
    if (await this.o.move?.().catch((err) => (log.warn("couldn't move the browser for memory", { error: String(err) }), false)))
      return "moved";
    // A move that can still happen (held up by typing, a card, a step; or already starting): no close under it.
    if (this.o.moving?.()) return "waiting";
    const kb = this.availableKb();
    if (this.o.capped?.() && kb !== undefined && kb >= MACHINE_SHORT_KB) return "kept";
    return (await this.o.relieve()) ? "closed" : "none";
  }

  private availableKb(): number | undefined {
    try {
      return availableKb(this.o.meminfo ? this.o.meminfo() : readFileSync("/proc/meminfo", "utf8"));
    } catch {
      return undefined;
    }
  }

  private availableMb(): number | undefined {
    const kb = this.availableKb();
    return kb === undefined ? undefined : Math.round(kb / 1024);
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
