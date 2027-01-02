// Parking, the hosted assistant's side (the cloud's design): the cloud
// parks an assistant 14 days after its last use (never used: after its creation), from an idle hand-over,
// while parking is on for it.
// - The last use (the last message the person sent, or an app coming to the front: its
//   `devices.opened` call) goes in every idle hand-over (`lastUseAt`); wakes for its own tasks, the built-in
//   passes, the notice and friends (a friend's assistant asking, a side chat's reply; friends.md, 2026-11-25) aren't use.
// - The gateway's answer to that hand-over carries the park date and when to say so; the day before, the
//   devices get "Check-ins will pause tomorrow. Open KrewBot to keep them." through the normal push path, once
//   per park date. New use moves the date (the next answer brings the new one). The cloud wakes it then;
//   resumed, it says it at once and goes idle again, parked state and last use untouched.
// - While its subscription has ended, the up report's answer carries the park date and its notice time too
//   (it's never idle before the park, so no idle answer would bring them).
// - The up report's answer carries `parkedSince`. Parked (and not used since), no built-in check-in
//   runs (woken for its own task, it runs only that); the first use runs the missed morning pass, and the park
//   clears.
// Kept in the database (kv), so a Machine placed again from the kept volume knows.
import { type Db, kvGet, kvSet } from "../db/database.ts";
import { logger } from "./log.ts";

const log = logger("parking");

/** The day-before notice, as one notification (title and body read as the design's sentence). */
export const PARK_NOTICE = { title: "Check-ins will pause tomorrow", body: "Open KrewBot to keep them." };

const LAST_USE = "parking.lastUseAt";
const PARKED_SINCE = "parking.parkedSince";
const PARKS_AT = "parking.parksAt";
const NOTICE_AT = "parking.noticeAt";
/** The park date the notice went out for. */
const NOTICED = "parking.noticedFor";
/** The park (its parkedSince) whose missed morning pass ran. */
const MORNING_FOR = "parking.morningFor";

export interface ParkingDeps {
  db: Db;
  /** The first use after a park runs the morning pass it missed (CheckIn.runMissedMorning). */
  runMissedMorning(): Promise<unknown>;
  /** Tells the devices, through the normal push path (an alert). */
  notify(n: { title: string; body: string }): void;
  /** Check-ins run at all (checkIn.enabled): off, none pause tomorrow, and no notice says so. */
  checkInsOn?(): boolean;
  /** The notice went out: a hosted machine woken for it may sleep again soon. */
  afterRun?(): void;
  /** Wall clock, ms. */
  now?: () => number;
}

export class Parking {
  private timer?: ReturnType<typeof setInterval>;
  private readonly now: () => number;

  constructor(private readonly d: ParkingDeps) {
    this.now = d.now ?? Date.now;
  }

  /** Looks for a due notice every minute. */
  start(): void {
    this.timer = setInterval(() => this.tick(), 60_000);
    this.tick();
  }

  stop(): void {
    clearInterval(this.timer);
  }

  /** When the person last used the assistant (seconds), undefined when they haven't yet. */
  lastUseAt(): number | undefined {
    return this.num(LAST_USE);
  }

  /** The cloud parked it, and nobody has used it since. */
  parked(): boolean {
    const since = this.num(PARKED_SINCE);
    if (since === undefined) return false;
    const last = this.lastUseAt();
    return last === undefined || last < since;
  }

  /** A person used the assistant (sent a message, or an app came to the front): the park clears, running the missed morning pass, and the date moves. */
  used(): void {
    const wasParked = this.parked();
    kvSet(this.d.db, LAST_USE, String(Math.floor(this.now() / 1000)));
    this.del(PARKS_AT, NOTICE_AT);
    if (wasParked) this.missedMorning();
  }

  /**
   * The up report's answer: `parkedSince` while the cloud has it parked (until its next idle hand-over). A use
   * that came before this answer (placed again by a knock, the report slow or retried) is the first use since.
   */
  upReported(answer: Record<string, unknown>): void {
    // An assistant whose subscription ended never idles before its park: the up report's answer brings the park
    // date then. Absent (older clouds, or nothing to say), the date the last idle answer brought stays.
    if (Number.isSafeInteger(answer.parksAt) && Number.isSafeInteger(answer.parkNoticeAt)) this.idleAnswered(answer);
    const since = answer.parkedSince;
    if (!Number.isSafeInteger(since)) return this.del(PARKED_SINCE);
    kvSet(this.d.db, PARKED_SINCE, String(since));
    const last = this.lastUseAt();
    if (last !== undefined && last >= (since as number)) this.missedMorning();
  }

  /** The first use after a park runs the morning pass it missed, once per park. */
  private missedMorning(): void {
    const since = this.num(PARKED_SINCE);
    if (since === undefined || this.num(MORNING_FOR) === since) return;
    kvSet(this.d.db, MORNING_FOR, String(since));
    log.info("used after a park: running the missed morning pass");
    void this.d.runMissedMorning().catch((err) => log.warn("the missed morning pass failed", { error: String(err) }));
  }

  /** The idle hand-over's answer: the park date and its notice time, or neither (parking off, no use yet). */
  idleAnswered(answer: Record<string, unknown>): void {
    const { parksAt, parkNoticeAt } = answer;
    if (!Number.isSafeInteger(parksAt) || !Number.isSafeInteger(parkNoticeAt)) return this.del(PARKS_AT, NOTICE_AT);
    kvSet(this.d.db, PARKS_AT, String(parksAt));
    kvSet(this.d.db, NOTICE_AT, String(parkNoticeAt));
  }

  /** When the day-before notice is due (ms), for the wake clock; undefined when there's none to send. */
  noticeDueAt(): number | undefined {
    if (this.d.checkInsOn?.() === false) return undefined;
    const parksAt = this.num(PARKS_AT);
    const noticeAt = this.num(NOTICE_AT);
    if (parksAt === undefined || noticeAt === undefined || this.num(NOTICED) === parksAt || this.parked()) return undefined;
    // Past the park date it's too late to say "tomorrow".
    if (parksAt * 1000 <= this.now()) return undefined;
    return noticeAt * 1000;
  }

  /** Sends the notice if it's due; whether it did. */
  tick(): boolean {
    const due = this.noticeDueAt();
    if (due === undefined || due > this.now()) return false;
    kvSet(this.d.db, NOTICED, String(this.num(PARKS_AT)));
    log.info("parking tomorrow: telling the devices");
    this.d.notify(PARK_NOTICE);
    this.d.afterRun?.();
    return true;
  }

  private num(key: string): number | undefined {
    const v = kvGet(this.d.db, key);
    return v === undefined ? undefined : Number(v);
  }

  private del(...keys: string[]): void {
    for (const k of keys) this.d.db.query("DELETE FROM kv WHERE key = ?").run(k);
  }
}
