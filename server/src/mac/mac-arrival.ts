import { logger } from "../core/log.ts";
import type { Device } from "../protocol/models.ts";
import type { MacBridge } from "./mac-bridge.ts";

const log = logger("mac");
/** How long a scheduled run waits for the Mac (decision of 2026-11-12, "relay watch"). */
export const MAC_ARRIVAL_WAIT_MS = 5_000;
/** A Mac seen within this long is one that's likely to come (it watches the relay while it's away). */
export const MAC_RECENT_MS = 7 * 24 * 3600_000;

export type MacArrivalOutcome = "no_wait" | "arrived" | "timed_out";

export interface MacArrivalDeps {
  /** Hosted (settings.json gateway.url): the machine was asleep, and a Mac watching the relay is on its way. */
  hosted(): boolean;
  devices(): Device[];
  mac: Pick<MacBridge, "connected" | "onRegistered">;
  waitMs?: number;
  now?: () => number;
}

/**
 * Before a scheduled run on a hosted assistant (design §13, decision of 2026-11-12, "relay watch"): the machine
 * has just woken for it, and a Mac that dozed off watches the relay and connects as soon as the assistant is up.
 * When the assistant has a Mac seen in the last 7 days whose tools aren't registered now, the run waits up to
 * 5 s for them, so it can use Apple Calendar, Reminders, Notes and the rest. It doesn't wait anywhere else (a
 * Mac host, a server that never sleeps, no Mac, a Mac long gone). Runs starting together share one wait.
 */
export class MacArrival {
  private waiting?: Promise<MacArrivalOutcome>;

  constructor(private readonly d: MacArrivalDeps) {}

  /** Resolves when the run may start: at once, when the Mac's tools register, or after the wait. */
  before(what: string): Promise<MacArrivalOutcome> {
    if (this.waiting) return this.waiting;
    if (!this.shouldWait()) return Promise.resolve("no_wait");
    const waitMs = this.d.waitMs ?? MAC_ARRIVAL_WAIT_MS;
    const started = Date.now();
    this.waiting = new Promise<MacArrivalOutcome>((resolve) => {
      const done = (outcome: MacArrivalOutcome) => {
        clearTimeout(timer);
        off();
        resolve(outcome);
      };
      const off = this.d.mac.onRegistered(() => done("arrived"));
      const timer = setTimeout(() => done("timed_out"), waitMs);
    }).then((outcome) => {
      this.waiting = undefined;
      log.info(
        outcome === "arrived"
          ? "waited for the Mac before a scheduled run: it arrived"
          : "waited for the Mac before a scheduled run: it didn't come",
        {
          run: what,
          waitedMs: Date.now() - started,
        },
      );
      return outcome;
    });
    return this.waiting;
  }

  private shouldWait(): boolean {
    if (!this.d.hosted() || this.d.mac.connected) return false;
    const now = (this.d.now ?? Date.now)();
    return this.d
      .devices()
      .some(
        (d) => d.platform === "mac" && !d.isHost && (d.connected || (d.lastSeenAt !== undefined && now - d.lastSeenAt <= MAC_RECENT_MS)),
      );
  }
}
