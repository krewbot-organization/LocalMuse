// The week ahead (feed-design.md §1): one Feed post on Sunday afternoon with what's special or needs preparing. Written
// by the server from the calendar and To-do, without a model: it costs nothing and can't make anything up. No
// notification, and no post for a week with nothing special in it.
import { span, takesTime } from "../checkin/calendar-news.ts";
import { logger } from "../core/log.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import { isInvitation } from "../mail/caldav-calendar.ts";
import type { CalendarEvent } from "../mail/types.ts";
import type { Account, TrackingItem } from "../protocol/models.ts";
import { localTime, localToInstant, withOffset } from "../schedules/recurrence.ts";
import type { CheckedSource } from "./sources.ts";

const log = logger("week-ahead");
const DAY_MS = 86_400_000;
/** A calendar that takes longer counts as unreadable; then it's tried again after a while. */
const READ_MS = 30_000;
const RETRY_MS = 30 * 60_000;
/** Sunday between these hours. */
const FROM_HOUR = 15;
const UNTIL_HOUR = 21;
/** An evening: something between these hours. This many make a week of busy evenings. */
const EVENING = [18, 23] as const;
const BUSY_EVENINGS = 3;
/** At most this many of each are named. */
const MAX_NAMED = 2;

/** Every word the person sees, in one place: English only until the apps have other languages. */
export const TEXT = {
  title: "Your week ahead",
  days: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  overlap: (day: string, a: string, b: string) => `${day}: “${a}” and “${b}” overlap.`,
  moreOverlaps: (n: number) => (n === 1 ? "1 more overlap." : `${n} more overlaps.`),
  open: (names: string) => `Still to answer: ${names}.`,
  due: (names: string) => `Due: ${names}.`,
  evenings: (days: string[]) => (days.length === 7 ? "Every evening is taken." : `Evenings taken: ${days.join(", ")}.`),
  named: (name: string, day: string) => `“${name}” (${day})`,
  /** "a and b", or "a, b and 3 more". */
  list: (names: string[], more: number) => (more > 0 ? `${names.join(", ")} and ${more} more` : names.join(" and ")),
  off: "I won't post your week ahead anymore. You can turn it back on by asking me.",
};
const DAYS = TEXT.days;

/** What the post says about the seven days from `monday` (YYYY-MM-DD); undefined when nothing in them is special. */
export function weekAhead(events: CalendarEvent[], items: TrackingItem[], monday: string, tz: string): string | undefined {
  const midnight = (day: number) => localToInstant(`${plusDays(monday, day)}T00:00`, tz);
  const [from, to] = [midnight(0), midnight(7)];
  const dayName = (ms: number) => DAYS[localTime(ms, tz).weekday]!;
  const week = firstOf(
    events
      .filter(takesTime)
      .map((e) => ({ e, name: short(e.summary), ...span(e, tz) }))
      .map((x) => ({ ...x, day: dayName(Math.max(x.start, from)), open: isInvitation(x.e, true) && x.start >= from }))
      .filter((x) => x.name && x.end > from && x.start < to)
      .sort((a, b) => a.start - b.start || Number(b.open) - Number(a.open)),
    // The same event in two calendars counts once: as the invitation, if one is.
    (x) => `${x.start} ${x.name.toLowerCase()}`,
  );
  const out: string[] = [];

  // Two series that clash every day are one clash, and one answer covers every time of a series.
  const clashes = firstOf(
    week.flatMap((a, i) => week.slice(i + 1).flatMap((b) => (b.start < a.end ? [[a, b] as const] : []))),
    (pair) =>
      pair
        .map((x) => x.name.toLowerCase())
        .sort()
        .join("\n"),
  );
  const named = clashes.slice(0, MAX_NAMED).map(([a, b]) => TEXT.overlap(b.day, a.name, b.name));
  if (clashes.length > MAX_NAMED) named.push(TEXT.moreOverlaps(clashes.length - MAX_NAMED));
  if (named.length) out.push(named.join(" "));

  const open = firstOf(
    week.filter((x) => x.open),
    (x) => x.e.id,
  );
  if (open.length) out.push(TEXT.open(list(open.map((x) => TEXT.named(x.name, x.day)))));

  const last = plusDays(monday, 6);
  const due = items
    .filter((i) => i.dueDate && i.dueDate >= monday && i.dueDate <= last)
    .sort((a, b) => a.dueDate!.localeCompare(b.dueDate!))
    .map((i) => TEXT.named(short(i.title), DAYS[new Date(`${i.dueDate}T00:00Z`).getUTCDay()]!));
  if (due.length) out.push(TEXT.due(list(due)));

  const evenings = [0, 1, 2, 3, 4, 5, 6].filter((d) => {
    const [start, end] = EVENING.map((h) => localToInstant(`${plusDays(monday, d)}T${h}:00`, tz)) as [number, number];
    return week.some((x) => x.start < end && x.end > start);
  });
  if (evenings.length >= BUSY_EVENINGS) out.push(TEXT.evenings(evenings.map((d) => DAYS[(d + 1) % 7]!)));
  return out.length ? out.join("\n") : undefined;
}

/** The first of each key. */
function firstOf<T>(all: T[], key: (x: T) => string): T[] {
  const seen = new Set<string>();
  return all.filter((x) => !seen.has(key(x)) && !!seen.add(key(x)));
}

const list = (names: string[]) => TEXT.list(names.slice(0, MAX_NAMED), names.length - MAX_NAMED);

const short = (s: string) => {
  const line = s.replace(/\s+/g, " ").trim();
  return line.length > 40 ? `${line.slice(0, 39).trimEnd()}…` : line;
};
const plusDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00Z`) + n * DAY_MS).toISOString().slice(0, 10);

export interface WeekAheadDeps {
  db: Db;
  enabled(): boolean;
  timeZone(): string;
  now(): number;
  /** The connected calendar accounts. */
  accounts(): Account[];
  events(accountId: string, from: number, to: number): Promise<CalendarEvent[]>;
  openItems(): TrackingItem[];
  post(input: { title: string; body: string; lines: true }, source: CheckedSource, passId: string): unknown;
}

export class WeekAhead {
  private running = false;
  private retryAt = 0;
  /** The Monday it was logged for that there's no calendar. */
  private noneFor?: string;

  constructor(private readonly d: WeekAheadDeps) {}

  /** When it's next due (a hosted assistant wakes for it); undefined when it's off or there's no calendar. */
  nextAt(): number | undefined {
    if (!this.d.enabled() || !this.d.accounts().length) return undefined;
    const now = this.d.now();
    const tz = this.d.timeZone();
    if (this.dueFor(now, tz) && this.dueFor(Math.max(now, this.retryAt), tz)) return Math.max(now, this.retryAt);
    const { weekday, hour } = localTime(now, tz);
    const days = weekday === 0 && hour >= FROM_HOUR ? 7 : (7 - weekday) % 7;
    return localToInstant(`${plusDays(withOffset(now, tz).slice(0, 10), days)}T${FROM_HOUR}:00`, tz);
  }

  /** The Monday it's due for now. */
  private dueFor(now: number, tz: string): string | undefined {
    const local = localTime(now, tz);
    if (local.weekday !== 0 || local.hour < FROM_HOUR || local.hour >= UNTIL_HOUR) return undefined;
    const monday = plusDays(withOffset(now, tz).slice(0, 10), 1);
    return kvGet(this.d.db, "feed.weekAhead") === monday ? undefined : monday;
  }

  /** Called every minute, whatever the check-in's hours: posts on Sunday afternoon, once a week. Says whether it did anything. */
  async tick(): Promise<boolean> {
    const now = this.d.now();
    const tz = this.d.timeZone();
    const monday = this.dueFor(now, tz);
    if (!monday || now < this.retryAt || this.running || !this.d.enabled()) return false;
    const accounts = this.d.accounts();
    if (!accounts.length) {
      if (this.noneFor !== monday) log.info("no week ahead: no readable calendar in a mail account");
      this.noneFor = monday;
      return false;
    }
    this.running = true;
    try {
      // One that can't be read fails all: half a week would look like a quiet one. A day more on each side: events
      // without a time zone are found by the server's.
      const from = localToInstant(`${monday}T00:00`, tz);
      const read = Promise.all(accounts.map((a) => this.d.events(a.id, from - DAY_MS, from + 8 * DAY_MS)));
      const events = await Promise.race([read, Bun.sleep(READ_MS).then(() => Promise.reject(new Error("no answer")))]);
      const body = weekAhead(events.flat(), this.d.openItems(), monday, tz);
      const r =
        body &&
        this.d.post(
          { title: TEXT.title, body, lines: true },
          { sourceType: "calendar", sourceRef: `cal:week-${monday}` },
          `week ${monday}`,
        );
      kvSet(this.d.db, "feed.weekAhead", monday);
      log.info("looked at the week ahead", {
        calendars: accounts.length,
        result: !body ? "nothing special" : typeof r === "string" ? "refused" : "posted",
      });
    } catch (err) {
      this.retryAt = now + RETRY_MS;
      // What's wrong with an event may quote it.
      log.warn("couldn't post the week ahead", { error: (err as Error).name });
    } finally {
      this.running = false;
    }
    return true;
  }
}
