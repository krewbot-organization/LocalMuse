// When the server next has work to do, and whether it's doing some now. Timed work
// (schedules, the check-in, reminders) registers when it next needs to run; running work (a turn) holds the
// machine awake. The default runs in-process: the server's own timers fire, and this only keeps the record.
// A server behind a gateway reports the earliest due time and its busy state, and the gateway suspends the
// machine when it's idle and wakes it in time.
import type { Compaction } from "../db/compaction.ts";
import type { Gateway } from "../relay/gateway.ts";
import type { MethodName } from "../protocol/methods.ts";
import { logger } from "./log.ts";

import { flushAll } from "./flush.ts";

const log = logger("wake-clock");

/**
 * Work due within this long isn't handed over for: the gateway would wake the machine while Fly is still suspending it
 * (a suspend takes about 10 s), which once left a production assistant hung until the silence watch restarted it.
 */
export const DUE_SOON_MS = 30_000;

export interface WakeClock {
  /**
   * A source of timed work: when it next needs to run (now or earlier: due already; undefined: nothing planned).
   * `user`: the person's own tasks and reminders, not the built-in passes (a parked hosted assistant is woken
   * only for these).
   */
  register(owner: string, nextDue: () => number | undefined, o?: { user?: boolean }): void;
  /** Work is running and the machine must stay awake until the returned release is called (once). */
  hold(reason: string): () => void;
  /**
   * A scheduled run finished (a schedule, the check-in, the news pass, the approvals tick's reminders): a
   * hosted machine may sleep sooner.
   */
  scheduledRunDone(): void;
  /**
   * A person did something on a device (an RPC outside BACKGROUND_METHODS): a hosted machine is back to its
   * usual idle window, and the next scheduled run within that window doesn't shorten it.
   */
  userAction(): void;
  /** How many devices are connected now (the server's own sockets and relay sessions). */
  devicesConnected(count: number): void;
  /** A device asked something (any RPC, before it's handled): a hosted machine's database maintenance stops at once. */
  activity?(): void;
  /**
   * The gateway asks for the idle hand-over now (this month's hours are used up): a hosted machine hands over at
   * once, whatever is running or due. Nothing elsewhere.
   */
  handOverNow?(): void;
}

/**
 * RPC methods that aren't a person doing something (Cost 3, decided 2026-11-12): what the apps send by
 * themselves when they (re)connect, which a Mac watching the relay does every time the machine wakes, and
 * what a screen that's open re-reads on each reconnect. Every other method (sending a message, opening a
 * chat, deciding an approval, changing a setting...) is a person's action, new methods included. Reads a
 * settings page sends again on each reconnect are listed here too.
 */
export const BACKGROUND_METHODS: ReadonlySet<MethodName> = new Set<MethodName>([
  // the reconnect: identify, catch up, reload
  "server.info",
  "sync.since",
  "chats.list",
  "messages.list",
  "approvals.list",
  "devices.list",
  "schedules.list",
  "schedules.runs", // a job's open history reloads on reconnect
  "tracking.list",
  "accounts.list",
  "connectors.list",
  "connections.list",
  "browsers.list",
  "feed.list",
  "feed.interests", // read with the Feed
  "spaces.list",
  // Settings → Privacy & Security reads the Mac's permissions each time it opens
  "mac.permissions",
  // the apps' own housekeeping on connect
  "mac.register",
  "devices.setPushToken",
  "session.ongoingWork",
  "messages.activity",
  "messages.takeUnaskedCounts", // for the daily usage counts
  "relay.status",
  "relay.enroll",
  // the Mac answering the agent's tool call
  "mac.result",
  // open screens reloading on reconnect (Library, a Space, a watched browser, Settings pages)
  "library.list",
  "spaces.get",
  "browser.watch",
  "browser.unwatch",
  "skills.list",
  "vault.list",
  "usage.get",
  "memory.get", // Settings → KrewBot's memory cards reload on reconnect (apps SettingsPages.swift)
  "memory.list",
  "files.list", // Library → System files reloads its open folders on reconnect
  // an open chat marks itself read on every reconnect. Never a person's action on its own (Cost 3, decided
  // 2026-11-13): someone really reading also does something else (opens a chat, sends, decides).
  "chats.markRead",
  // the Feed marks itself seen when it's shown, as a chat marks itself read (2026-11-13)
  "feed.markSeen",
]);

/** The desktop card's own polling (status every 2 s, preview frames while open): an open chat, not a person acting. */
const PASSIVE_DESKTOP_ACTIONS = new Set(["status", "preview"]);

/** Whether an RPC is a person's action. */
export function isUserAction(method: string, params?: unknown): boolean {
  if (method === "cua.control") return !PASSIVE_DESKTOP_ACTIONS.has(String((params as { action?: unknown } | undefined)?.action));
  return !BACKGROUND_METHODS.has(method as MethodName);
}

/**
 * The hand-over's log fields: each due time as an ISO string (a 13-digit millisecond time can pass the log's card check
 * and be masked) and the kind of work it's for (the owner that registered it: never a title or content).
 */
export function handOverLog(
  next: { at: number; owner: string } | undefined,
  nextUser: { at: number; owner: string } | undefined,
): Record<string, string | null> {
  // A due time that isn't a number (a corrupt stored value) is logged as none rather than throwing after the hand-over.
  const iso = (d?: { at: number }) => (d && Number.isFinite(d.at) ? new Date(d.at).toISOString() : null);
  return { nextDueAt: iso(next), nextDueFor: next?.owner ?? null, nextUserDueAt: iso(nextUser), nextUserDueFor: nextUser?.owner ?? null };
}

/** The record both kinds keep: the earliest due time across owners, and what holds the machine awake. */
export class WakeRecord {
  private owners = new Map<string, { nextDue: () => number | undefined; user: boolean }>();
  private holds = new Map<number, string>();
  private nextHold = 0;

  register(owner: string, nextDue: () => number | undefined, o: { user?: boolean } = {}): void {
    this.owners.set(owner, { nextDue, user: !!o.user });
  }

  hold(reason: string): () => void {
    const id = this.nextHold++;
    this.holds.set(id, reason);
    this.changed();
    return () => {
      if (this.holds.delete(id)) this.changed();
    };
  }

  /** The earliest due time and whose it is (`user`: of the person's own tasks only); undefined when nothing is planned. */
  nextDue(o: { user?: boolean } = {}): { at: number; owner: string } | undefined {
    let best: { at: number; owner: string } | undefined;
    for (const [owner, { nextDue, user }] of this.owners) {
      if (o.user && !user) continue;
      let at: number | undefined;
      try {
        at = nextDue();
      } catch (err) {
        log.warn("couldn't tell when it's next due", { owner, error: String(err) });
        continue;
      }
      if (at !== undefined && (!best || at < best.at)) best = { at, owner };
    }
    return best;
  }

  /** What's running now (empty: idle). */
  busy(): string[] {
    return [...this.holds.values()];
  }

  /** Only a machine that sleeps cares about these. */
  scheduledRunDone(): void {}
  userAction(): void {}
  devicesConnected(_count: number): void {}

  /** Busy state changed; the gateway's version reports here. */
  protected changed(): void {}
}

/** The server's own timers run everything (a Mac, a VPS): nothing to report. */
export class InProcessClock extends WakeRecord implements WakeClock {}

export interface GatewayClockOptions {
  gateway: Pick<Gateway, "send" | "stopped">;
  /** The relay link: closed before asking to be suspended, so new devices knock (and wake it) instead. */
  link: { start(): void; stop(): void };
  /**
   * Tells every connected device the machine is going to sleep (`{t:"sleeping"}`) and ends its connection,
   * before asking to be suspended: the apps then stay quiet until the person does something, instead of
   * reconnecting when the channel goes silent, which would wake the machine again at once.
   */
  goodnight?: () => Promise<void>;
  /**
   * Right after goodnight, before the flush and the hand-over: what must happen before this machine sleeps (the
   * browser machine's logins come back, then it's asked to suspend). Its failure doesn't stop the hand-over.
   */
  beforeSleep?: () => Promise<void>;
  /**
   * The weekly database check, at the idle hand-over, before the relay link closes (a device can still come). `signal`
   * is aborted the moment the person, a device or work needs the database; `until`: when work is next due, less
   * DUE_SOON_MS.
   */
  maintenance?: (o: { signal: AbortSignal; until?: number }) => Promise<Compaction | undefined>;
  /** Claims each heartbeat carries besides `busy` (the browser machine's session and whether it's in use). */
  heartbeatClaims?: () => Record<string, unknown>;
  /**
   * Writes every file to disk before the hand-over (flushAll): a suspended Machine may be stopped without its
   * memory ever written back. Default flushAll.
   */
  flush?: () => Promise<unknown>;
  /** How long with nothing running before asking (15 minutes; the policy's gateway.idleMinutes). */
  idleMs: () => number;
  /** The shorter window after a scheduled run with no recent user action (Cost 3; default 1 minute, never longer than idleMs). */
  afterRunMs?: number;
  /**
   * The window when no device is connected and no person did anything within the idle window: a knock that
   * left again at once (decided 2026-11-13; default 2 minutes).
   */
  emptyMs?: number;
  /** Wall clock (ms); tests move it to fake a resume. */
  now?: () => number;
  /** How often to look for a resume, and the clock jump between looks that means one. */
  resumeCheckMs?: number;
  resumeJumpMs?: number;
  /**
   * The jump that means one once the gateway took the hand-over (default 1.5 s): the suspend is coming and the
   * server is idle, so its looks run on time, and a knock right after the suspend resumes it after a short freeze.
   */
  resumeJumpAsleepMs?: number;
  /** Still running this long after the gateway took the hand-over: it never suspended us, so carry on. */
  stillAwakeMs?: number;
  /** How often to tell the gateway it's up (`lm-heartbeat`; default 60 s). */
  heartbeatMs?: number;
  /** Resumed after a suspend: the up report goes out (the device list). */
  resumed?: () => void;
  /** When the person last used the assistant (seconds), sent with each idle hand-over as `lastUseAt`. */
  lastUseAt?: () => number | undefined;
  /** The gateway's answer to an idle hand-over it took (the park date, when parking is on). */
  idleAnswered?: (answer: Record<string, unknown>) => void;
}

/**
 * A hosted machine: after the idle window with nothing holding it awake, the server
 * closes its relay link, says goodnight to the connected devices (they don't reconnect until the person
 * does something) and asks the gateway to suspend it (`lm-idle`, through the gateway envelope), passing its
 * next due time so the gateway wakes it then, and the next of the person's own tasks and reminders
 * (`nextUserDueAt`: all a parked assistant is woken for), and when the person last used it (`lastUseAt`:
 * what parking counts from). If the gateway doesn't take it, the link
 * comes back and the window starts again. After a scheduled run the window is a minute (Cost 3, decided
 * 2026-11-12), unless more work is due now or a person did something on a device within the idle window
 * (userAction); a user action meanwhile brings back the usual window, counted from then (any user action
 * starts the idle window again). A device only
 * connecting (the Mac's relay watch reconnects on every wake) and syncing doesn't count. With no device
 * connected the window is 2 minutes (decided 2026-11-13): a phone opened for a glance and closed again
 * doesn't keep the machine up for 15; after a person's action, the rest of that action's idle window still
 * applies. While up (not handed over), it sends a heartbeat every minute; each one is timed from the last,
 * so a resumed machine sends one, not the ones it missed while frozen.
 */
export class GatewayClock extends WakeRecord implements WakeClock {
  private timer?: ReturnType<typeof setTimeout>;
  private watch?: ReturnType<typeof setInterval>;
  private beat?: ReturnType<typeof setTimeout>;
  private stopped = true;
  /** Asked and accepted: the machine is being suspended. */
  asleep = false;
  /**
   * A hand-over the gateway took that no resume has followed yet: only then can the machine be suspended (the cloud
   * suspends a Machine only for an idle hand-over, control.ts suspendIdle), even after the still-awake relink.
   */
  private mayBeSuspended = false;
  /** A scheduled run just finished with no recent user action: the short window applies. */
  private afterRun = false;
  /** When a person last did something on a device (wall clock, ms). */
  private lastUserActionAt?: number;
  private handedOverAt = 0;
  /** The due time a hand-over already waited for once: an owner that never runs its work can't keep the machine up. */
  private waitedFor?: number;
  /** Devices connected now; none until one connects (a timer wake has nobody). */
  private connected = 0;
  /** A hand-over on its way: a second one (another answer asking for it) waits for its outcome. */
  private handingOver = false;
  private pendingCompaction?: Compaction;
  /** The database check running now, and why it was stopped (`now`: the gateway asked for the hand-over at once). */
  private maintaining?: { stop: AbortController; why?: string };

  constructor(private readonly o: GatewayClockOptions) {
    super();
  }

  start(): void {
    this.stopped = false;
    this.asleep = false;
    this.mayBeSuspended = false;
    this.afterRun = false;
    this.arm();
    this.watchForResume();
    this.heartbeat();
  }

  stop(): void {
    this.stopped = true;
    this.stopMaintenance("stopped");
    clearTimeout(this.timer);
    clearInterval(this.watch);
    clearTimeout(this.beat);
  }

  /**
   * The next heartbeat a minute from now (from the last one, never a backlog), or in `ms`; sent only while up.
   * `busy: true` while work holds the machine (the cloud's busy-silence rule): a silence that follows isn't taken for
   * a hang at once (heavy work can starve the beat), only after a longer wait.
   */
  private heartbeat(ms = this.o.heartbeatMs ?? 60_000): void {
    clearTimeout(this.beat);
    this.beat = setTimeout(() => {
      if (this.stopped) return;
      if (!this.asleep)
        void this.o.gateway
          .send("lm-heartbeat", { ...this.o.heartbeatClaims?.(), ...(this.busy().length ? { busy: true } : {}) })
          .then((r) => {
            if (!r.ok && !this.replaced(r.error) && r.error !== "network") log.warn("the gateway refused a heartbeat", { error: r.error });
          });
      this.heartbeat();
    }, ms);
  }

  protected override changed(): void {
    if (this.busy().length) this.stopMaintenance("work started");
    this.arm();
  }

  /** Stops a running database check at once (its child process is killed, so the server can write). */
  private stopMaintenance(why: string): void {
    const m = this.maintaining;
    if (!m || m.stop.signal.aborted) return;
    m.why = why;
    m.stop.abort();
    log.info("database maintenance stopped", { why });
  }

  activity(): void {
    this.stopMaintenance("a device asked something");
  }

  override scheduledRunDone(): void {
    if (this.stopped || this.asleep) return;
    const now = (this.o.now ?? Date.now)();
    if (this.lastUserActionAt !== undefined && now - this.lastUserActionAt < this.o.idleMs()) return;
    this.afterRun = true;
    this.arm();
  }

  /** The idle window starts again from now, every time, and the short one after a run no longer applies. */
  override userAction(): void {
    this.stopMaintenance("a person did something");
    this.lastUserActionAt = (this.o.now ?? Date.now)();
    this.afterRun = false;
    this.arm();
  }

  override devicesConnected(count: number): void {
    const was = this.connected;
    this.connected = count;
    if (count > was) this.stopMaintenance("a device connected");
    if ((was === 0) !== (count === 0)) this.arm();
  }

  private arm(): void {
    clearTimeout(this.timer);
    if (this.stopped || this.asleep || this.busy().length) return;
    this.timer = setTimeout(() => void this.askToSleep(), this.window());
  }

  /** The short window after a scheduled run, unless more work is due already (it'd only wake again at once). */
  private window(): number {
    if (this.afterRun) {
      const next = this.nextDue();
      if (!next || next.at > (this.o.now ?? Date.now)()) return Math.min(this.o.afterRunMs ?? 60_000, this.o.idleMs());
    }
    if (this.connected > 0) return this.o.idleMs();
    // Nobody connected: the short window, or what's left of a recent action's idle window if that's longer.
    const empty = Math.min(this.o.emptyMs ?? 120_000, this.o.idleMs()); // never longer than the idle window
    if (this.lastUserActionAt === undefined) return empty;
    const left = this.lastUserActionAt + this.o.idleMs() - (this.o.now ?? Date.now)();
    return Math.max(empty, left);
  }

  /**
   * A suspended machine resumes exactly where it froze: nothing restarts the server, so it has to notice.
   * The wall clock jumping between two looks means it was frozen and is running again. Watched all the time,
   * not only after a hand-over: a freeze can also come while linked (the suspend landing after an early
   * relink, work that started as the gateway took it), and a link from before a freeze can't be trusted. So:
   * make the link afresh (the knock that woke it is waiting at the relay) and start the idle window again.
   * Still running long after the hand-over means the suspend never came: relink too.
   * With no hand-over since the last resume the machine can't have been suspended: a jump is the server stalling
   * (the CPU starved by a browser, 2026-12-03: Dough relinked 15 times in 10 minutes, each cutting the phone off
   * as "asleep"), so the link stays; a link that really died ends by its own silence watch.
   */
  private watchForResume(): void {
    const now = this.o.now ?? Date.now;
    const every = this.o.resumeCheckMs ?? 1000;
    const jump = this.o.resumeJumpMs ?? 5000;
    const jumpAsleep = this.o.resumeJumpAsleepMs ?? 1500;
    let last = now();
    clearInterval(this.watch);
    this.watch = setInterval(() => {
      const t = now();
      const gap = t - last;
      const resumed = gap > (this.asleep ? jumpAsleep : jump);
      last = t;
      if (this.stopped) return;
      if (resumed && !this.mayBeSuspended) {
        log.info("stalled, not suspended (no hand-over): keeping the relay link", { stalledMs: gap });
      } else if (resumed) {
        log.info("resumed: relinking to the relay");
        this.mayBeSuspended = false;
        this.asleep = false;
        this.afterRun = false;
        this.o.link.stop();
        this.o.link.start();
        this.o.resumed?.();
        // At once: the beat frozen with the machine may have fired before this look, still asleep, and been skipped.
        this.heartbeat(0);
        this.arm();
      } else if (this.asleep && t - this.handedOverAt > (this.o.stillAwakeMs ?? 60_000)) {
        log.info("not suspended after all: relinking to the relay");
        this.asleep = false;
        this.afterRun = false;
        this.o.link.start();
        this.heartbeat(0);
        this.arm();
      }
    }, every);
  }

  /**
   * Another machine is the assistant now (`stale_generation`: this one is being replaced, and the cloud destroys
   * it): the relay link and the idle clock stop for good, so it no longer says goodnight to devices or links
   * again with the same aid (review-bugs Bug 6). True when that's so.
   */
  private replaced(error: string | undefined): boolean {
    if (error !== "stale_generation") return false;
    if (!this.stopped) {
      log.warn("another machine replaced this one: the relay link and the idle clock stop");
      this.stop();
      this.o.link.stop();
    }
    return true;
  }

  /**
   * The gateway asks for the hand-over now (the month's hours are used up; it suspends the machine itself a little
   * later if none comes): the usual one at once, even with work running or due. Running work freezes with the
   * machine, as work that starts while asking already does, and carries on if it's woken again.
   */
  handOverNow(): void {
    if (this.stopped || this.asleep) return;
    log.info("the gateway asks for the hand-over now: this month's hours are used up");
    clearTimeout(this.timer);
    this.stopMaintenance("now");
    void this.askToSleep(true);
  }

  private async askToSleep(now = false): Promise<void> {
    if (this.handingOver) return;
    this.handingOver = true;
    try {
      await this.handOver(now);
    } finally {
      this.handingOver = false;
    }
  }

  private async handOver(now: boolean): Promise<void> {
    if (this.stopped || this.asleep || (!now && this.busy().length) || this.replaced(this.o.gateway.stopped)) return;
    const due = this.nextDue();
    if (!now && due && due.at - (this.o.now ?? Date.now)() < DUE_SOON_MS && this.waitedFor !== due.at) {
      this.waitedFor = due.at;
      log.info("work due now: running it before handing over", { owner: due.owner });
      this.arm();
      return;
    }
    // The database check first, while devices can still reach the server: anything that needs the database stops it
    // at once, and then the hand-over waits for the next idle window. Never for an enforced hand-over or due work.
    const upcoming = this.nextDue();
    const t = (this.o.now ?? Date.now)();
    if (this.o.maintenance && !this.pendingCompaction && !now && (!upcoming || upcoming.at - t > DUE_SOON_MS)) {
      const m: { stop: AbortController; why?: string } = { stop: new AbortController() };
      this.maintaining = m;
      try {
        this.pendingCompaction = await this.o
          .maintenance({ signal: m.stop.signal, ...(upcoming ? { until: upcoming.at - DUE_SOON_MS } : {}) })
          .catch(() => {
            log.warn("database maintenance failed");
            return undefined;
          });
      } finally {
        this.maintaining = undefined;
      }
      if (this.stopped) return;
      if (m.why && m.why !== "now") {
        // Not now: the person or work is back. The idle window starts again (arm is a no-op while work holds it).
        this.arm();
        return;
      }
    }
    this.o.link.stop();
    try {
      await this.o.goodnight?.();
    } catch (err) {
      log.warn("couldn't say goodnight to the connected devices", { error: String(err) });
    }
    if (this.stopped) return;
    await this.o.beforeSleep?.().catch((err) => log.warn("couldn't get ready to sleep", { error: String(err) }));
    if (this.stopped) return;
    await (this.o.flush ?? flushAll)();
    if (this.stopped) return;
    const next = this.nextDue();
    const nextUser = this.nextDue({ user: true });
    const seconds = (d?: { at: number }) => (d ? Math.ceil(d.at / 1000) : null);
    const lastUseAt = this.o.lastUseAt?.() ?? null;
    const r = await this.o.gateway.send("lm-idle", {
      nextDueAt: seconds(next),
      nextUserDueAt: seconds(nextUser),
      lastUseAt,
      ...(this.pendingCompaction ? { compaction: this.pendingCompaction } : {}),
    });
    if (r.ok) {
      this.pendingCompaction = undefined;
      this.o.idleAnswered?.(r.body);
      // Taken: the suspend is coming whatever starts now (work that started while asking freezes with the
      // machine and carries on after the resume, which the watcher notices).
      this.asleep = true;
      this.mayBeSuspended = true;
      this.afterRun = false;
      this.handedOverAt = (this.o.now ?? Date.now)();
      log.info("idle: asked the gateway to suspend this machine", handOverLog(next, nextUser));
      return;
    }
    if (this.replaced(r.error)) return;
    // Refused or unanswered (`resting`: too many hand-overs this hour): stay up and try after another window.
    log.warn("couldn't hand over to the gateway; staying up", { error: r.error });
    this.afterRun = false;
    if (!this.stopped) {
      this.o.link.start();
      this.arm();
    }
  }
}
