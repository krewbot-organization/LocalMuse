// A check-in's Feed post about an event must tell something the calendar doesn't (feed-design.md §1): since the last
// check-in the event moved, was cancelled or is somebody's invitation, or it gets in the way of something else. Checked
// here, from what the calendar says: the instructions alone didn't stop posts like "Design market today 10:30".
import { type CheckedSource, eventSource, lastPart } from "../feed/sources.ts";
import type { AppEvent, AppLink } from "../feed/app-links.ts";
import { logger } from "../core/log.ts";
import { isInvitation } from "../mail/caldav-calendar.ts";
import type { CalendarEvent, ChangedEvent } from "../mail/types.ts";
import type { Account, TrackingItem } from "../protocol/models.ts";
import { localToInstant } from "../schedules/recurrence.ts";

/** Less than this between two events and one affects the other. */
const CLOSE_MS = 3600_000;
const DAY_MS = 86_400_000;
const log = logger("calendar-news");
/** A calendar that takes longer doesn't hold up the check-in. */
const READ_MS = 30_000;
/** At most this many are named for one event. */
const MAX_OVERLAPS = 3;

export interface CalendarNewsDeps {
  /** A source as the server finds it, or why there's none. */
  look(ref: string, turnId: string): Promise<CheckedSource | string>;
  /** An account's events in a range: a series once for each of its times. */
  events(accountId: string, from: number, to: number): Promise<CalendarEvent[]>;
  /** An app's item from a read this run made. */
  appLink(turnId: string, url: string): AppLink | undefined;
  openItems(): TrackingItem[];
  /** The item a check-in's short name ("T2") means. */
  meant(id: string, turnId: string): string;
  timeZone(): string;
  now(): number;
}

/** What the accounts said is new, for one check-in. */
export interface CheckInChanges {
  events: Array<ChangedEvent & { account: Account }>;
  /** The mail threads known to have something new. */
  threads: ReadonlySet<string>;
  /** For apps, which are asked by time. */
  since: number;
}

interface Run extends CheckInChanges {
  /** The open items before the model ran: one it adds itself is no reason for a post. */
  items: TrackingItem[];
  refused: number;
}

interface Span {
  start: number;
  end: number;
  allDay: boolean;
}

/** An event as both kinds of calendar give it. */
type Found = { account: Account; event: CalendarEvent } | { app: AppEvent };

/** At its time the person is busy. */
export const takesTime = (e: CalendarEvent) =>
  !e.allDay && !e.free && e.status !== "cancelled" && !e.attendees.some((a) => a.self && a.responseStatus === "declined");

export class CalendarNews {
  private readonly runs = new Map<string, Run>();

  constructor(private readonly d: CalendarNewsDeps) {}

  /** A check-in starts; the returned function ends it and says how many posts were refused. */
  begin(turnId: string, changes: CheckInChanges): () => number {
    this.runs.set(turnId, { ...changes, items: this.d.openItems(), refused: 0 });
    return () => {
      const refused = this.runs.get(turnId)?.refused ?? 0;
      this.runs.delete(turnId);
      return refused;
    };
  }

  /**
   * Names what each new or moved event now overlaps, in `overlaps`: a model looks at today and misses it (trial
   * 2027-01-01). Said once for a pair, and again only when one of them moves: nothing else is listed as changed.
   */
  async findOverlaps(changed: ChangedEvent[], accounts: Account[]): Promise<void> {
    const tz = this.d.timeZone();
    const moved = changed
      .filter(
        (e) =>
          (e.change === "new" ||
            (e.change === "moved" && !(e.was?.start === e.start && e.was.end === e.end && e.was.status !== "cancelled"))) &&
          takesTime(e),
      )
      .map((e) => ({ e, at: span(e, tz) }))
      .filter((x) => x.at.end > this.d.now());
    if (!moved.length) return;
    const [from, to] = [Math.min(...moved.map((x) => x.at.start)) - DAY_MS, Math.max(...moved.map((x) => x.at.end)) + DAY_MS];
    const read = await Promise.all(
      accounts.map((a) =>
        Promise.race([this.d.events(a.id, from, to), Bun.sleep(READ_MS).then(() => Promise.reject(new Error("no answer")))]).catch(() => {
          // Two events that clash are in the week ahead too.
          log.warn("couldn't read a calendar for clashes", { account: a.id });
          return [];
        }),
      ),
    );
    const others = read.flat().filter(takesTime);
    const said = new Set<string>();
    for (const { e, at } of moved)
      for (const o of others) {
        const its = span(o, tz);
        if (o.id === e.id || at.start >= its.end || its.start >= at.end) continue;
        if (at.start === its.start && nameOf({ event: e }) && nameOf({ event: e }) === nameOf({ event: o })) continue; // the same one in two calendars
        // By name and time: either may be in two calendars.
        const pair = [`${at.start} ${nameOf({ event: e })}`, `${its.start} ${nameOf({ event: o })}`].sort().join("\n");
        if (said.has(pair) || (e.overlaps?.length ?? 0) >= MAX_OVERLAPS) continue;
        said.add(pair);
        (e.overlaps ??= []).push(o);
      }
  }

  /** An event deleted since the last check-in: the calendar doesn't have it any more, the check-in was told of it. */
  gone(turnId: string, ref: string): CheckedSource | undefined {
    const id = /^cal:(.+)$/.exec(ref)?.[1];
    if (!id) return undefined;
    const cancelled = this.runs.get(turnId)?.events.filter((e) => e.change === "cancelled") ?? [];
    const named = cancelled.filter((e) => e.id === id);
    const fits = named.length ? named : cancelled.filter((e) => lastPart(e.id) === id.replace(/\.ics$/i, ""));
    const [e] = fits;
    return e && fits.every((x) => x.id === e.id) ? eventSource(e.account, `cal:${e.id}`, e) : undefined;
  }

  /** Why a check-in may not post this; undefined when it may, and for everything that isn't a check-in's event. */
  async refusal(turnId: string, source: CheckedSource, affects: string | undefined): Promise<string | undefined> {
    const run = this.runs.get(turnId);
    const event = run && this.event(turnId, source);
    if (!event) return undefined;
    if (changed(run, event)) return undefined;
    const why = affects ? await this.unrelated(run, turnId, source, event, affects) : undefined;
    if (affects && !why) return undefined;
    run.refused++;
    return (
      why ??
      "The calendar shows this already: not posted. An event is for the Feed when it moved, was cancelled or is an invitation since the last check-in, or when it affects something else: then name that in `affects`."
    );
  }

  /** The event a source is about, from an account or an app. */
  private event(turnId: string, source: CheckedSource): Found | undefined {
    if (source.event && source.account) return { event: source.event, account: source.account };
    const app = source.sourceType === "app" && source.sourceUrl ? this.d.appLink(turnId, source.sourceUrl)?.event : undefined;
    return app && { app };
  }

  /** When it is: a series at each of its times in the range, anything else at its own. */
  private async times(f: Found, from: number, to: number): Promise<Span[]> {
    const tz = this.d.timeZone();
    if ("app" in f) return [spanOf({ ...f.app, date: f.app.allDay }, tz)];
    if (!f.event.recurring) return [span(f.event, tz)];
    const all = await this.d.events(f.account.id, from, to);
    return all.filter((e) => e.id === f.event.id).map((e) => span(e, tz));
  }

  /** Why what the post says the event affects doesn't hold; undefined when it does. */
  private async unrelated(run: Run, turnId: string, source: CheckedSource, found: Found, affects: string): Promise<string | undefined> {
    const now = this.d.now();
    // A series is posted for a time that's soon; what's over affects nothing.
    const times = (await this.times(found, now - DAY_MS, now + 7 * DAY_MS)).filter((t) => t.end > now);
    if (!times.length) return "Not posted: that event is over, or when it is can't be told.";
    if (!/^(?:gmail|cal|app|web):/.test(affects)) {
      const id = this.d.meant(affects.replace(/^\[|\]$/g, "").trim(), turnId);
      const item = run.items.find((i) => i.id === id);
      if (!item) return `Not posted: \`affects\` names no To-do item that was open before, event or mail ("${affects.slice(0, 60)}").`;
      const due =
        item.dueDate && spanOf({ start: Date.parse(item.dueDate), end: Date.parse(item.dueDate) + DAY_MS, date: true }, this.d.timeZone());
      return due && times.some((t) => t.start < due.end && due.start < t.end)
        ? undefined
        : "Not posted: that To-do item isn't due on the event's day.";
    }
    const other = await this.d.look(affects, turnId);
    if (typeof other === "string") return `Not posted: \`affects\`: ${other}`;
    if (other.sourceRef === source.sourceRef) return "Not posted: `affects` must name something else than the event itself.";
    const second = this.event(turnId, other);
    if (second) {
      if (cancelled(second)) return "Not posted: the other event is cancelled, declined or marked as free.";
      const from = Math.min(...times.map((t) => t.start)) - DAY_MS;
      const others = await this.times(second, from, Math.max(...times.map((t) => t.end)) + DAY_MS);
      // The same event in a second calendar, as invitations and shared calendars give.
      const copy = !!nameOf(found) && nameOf(found) === nameOf(second);
      return times.some((t) => others.some((o) => near(t, o) && !(copy && t.start === o.start)))
        ? undefined
        : "Not posted: those two are the same event, more than an hour apart, or last all day, so neither gets in the way of the other.";
    }
    const fresh =
      other.sourceType === "gmail"
        ? run.threads.has(other.key ?? other.sourceRef)
        : other.sourceType === "app" && (this.d.appLink(turnId, other.sourceUrl!)?.at ?? 0) >= run.since;
    return fresh ? undefined : "Not posted: that mail or item isn't known to be new since the last check-in.";
  }
}

function changed(run: Run, f: Found): boolean {
  if ("event" in f)
    return run.events.some(
      (x) =>
        x.id === f.event.id &&
        (x.change === "moved" || x.change === "cancelled" || (x.change === "new" && isInvitation(x)) || !!x.overlaps),
    );
  const e = f.app;
  if (e.updated === undefined || e.updated < run.since) return false;
  return (e.created !== undefined && e.created < run.since) || !!e.invited;
}

const cancelled = (f: Found) => ("app" in f ? !!f.app.cancelled : !f.event.allDay && !takesTime(f.event));
const nameOf = (f: { event: CalendarEvent } | { app: AppEvent }) =>
  ("app" in f ? (f.app.name ?? "") : f.event.summary).trim().toLowerCase();

const near = (a: Span, b: Span) => !a.allDay && !b.allDay && a.start < b.end + CLOSE_MS && b.start < a.end + CLOSE_MS;

/** An event's time for the person: all day is their day, and one without a time zone is at that time where they are. */
export function span(e: CalendarEvent, tz: string): Span {
  const at = (wall: string) => localToInstant(wall.slice(0, 16), tz);
  if (!e.allDay && e.wall) return { start: at(e.wall.start), end: at(e.wall.end), allDay: false };
  return spanOf({ start: Date.parse(e.start), end: Date.parse(e.end), date: e.allDay }, tz);
}

/** `date`: the times are dates, as midnight UTC. */
function spanOf(t: { start: number; end: number; date: boolean }, tz: string): Span {
  if (!t.date || Number.isNaN(t.start) || Number.isNaN(t.end)) return { start: t.start, end: t.end, allDay: t.date };
  const midnight = (ms: number) => localToInstant(`${new Date(ms).toISOString().slice(0, 10)}T00:00`, tz);
  return { start: midnight(t.start), end: midnight(t.end), allDay: true };
}
