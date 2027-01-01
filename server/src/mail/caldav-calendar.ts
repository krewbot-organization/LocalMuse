// Calendars over CalDAV (decisions of 2026-11-08). An event's id is its
// object URL. Changes for the check-in compare ETags over the coming months (the cursor holds them).
import ICAL from "ical.js";
import { eachEvent, oneEvent, parseEvent, TooMuchWork } from "./calendar-work.ts";
import { localToInstant } from "../schedules/recurrence.ts";
import { DAVClient, type DAVCalendar, type DAVCalendarObject } from "tsdav";
import { randomUUID } from "node:crypto";
import { AccountApiError, type CalendarEvent, type ChangedEvent, type InviteAnswer, type NewEvent } from "./types.ts";

export interface CalDavLogin {
  serverUrl: string;
  username: string;
  password: string;
  email: string;
}

/** Apple's mail domains: one Apple Account's address at any of them is the same person. */
const APPLE_DOMAINS = ["icloud.com", "me.com", "mac.com"];

/** The addresses that mean `email` itself: Apple's aliases of an iCloud address too. */
export function ownAddresses(email: string, extra: Iterable<string> = []): Set<string> {
  const e = email.trim().toLowerCase();
  const [local, domain] = e.split("@");
  const out = new Set(APPLE_DOMAINS.includes(domain ?? "") ? APPLE_DOMAINS.map((d) => `${local}@${d}`) : [e]);
  for (const x of extra)
    out.add(
      x
        .trim()
        .toLowerCase()
        .replace(/^mailto:/, ""),
    );
  return out;
}

/**
 * The principal's calendar-user-address-set (RFC 6638), fetched once per server and login and kept for the
 * process: a failure isn't kept, so the next call asks again.
 */
const ADDRESS_SETS = new Map<string, Promise<string[]>>();

/** Calendars read at the same time. */
const AT_ONCE = 4;
const WINDOW_BACK_MS = 86_400_000;
const WINDOW_AHEAD_MS = 90 * 86_400_000;

export class CalDavCalendar {
  constructor(private readonly login: CalDavLogin) {}

  private async client(): Promise<DAVClient> {
    // Basic auth only over https (security audit 2026-12-03, #13), an account saved with http:// too.
    if (!/^https:\/\//i.test(this.login.serverUrl.trim())) throw new Error("The calendar server must use https://");
    const c = new DAVClient({
      serverUrl: this.login.serverUrl,
      credentials: { username: this.login.username, password: this.login.password },
      authMethod: "Basic",
      defaultAccountType: "caldav",
    });
    await c.login();
    return c;
  }

  private async calendars(c: DAVClient): Promise<DAVCalendar[]> {
    const all = await c.fetchCalendars();
    return all.filter((cal) => !cal.components || cal.components.includes("VEVENT"));
  }

  /** Every address the server knows this account by, with Apple's aliases. */
  private async selves(c: DAVClient): Promise<Set<string>> {
    const key = `${this.login.serverUrl}\n${this.login.username}`;
    let set = ADDRESS_SETS.get(key);
    if (!set) {
      set = c.account ? c.fetchCalendarUserAddresses({ account: c.account }) : Promise.resolve([]);
      ADDRESS_SETS.set(key, set);
    }
    const listed = await set.catch(() => {
      ADDRESS_SETS.delete(key);
      return [] as string[];
    });
    return ownAddresses(
      this.login.email,
      listed.filter((x) => /^mailto:/i.test(x)),
    );
  }

  async verify(): Promise<void> {
    const c = await this.client();
    if (!(await this.calendars(c)).length) throw new Error("No calendars found on the CalDAV server");
  }

  private async objects(c: DAVClient, from: string, to: string): Promise<DAVCalendarObject[]> {
    const calendars = await this.calendars(c);
    const out: DAVCalendarObject[][] = [];
    // A few at a time, in the calendars' order. One that fails fails the read: a missing calendar would look empty.
    for (let i = 0; i < calendars.length; i += AT_ONCE) {
      const some = calendars.slice(i, i + AT_ONCE);
      out.push(...(await Promise.all(some.map((calendar) => c.fetchCalendarObjects({ calendar, timeRange: { start: from, end: to } })))));
    }
    return out.flat();
  }

  async listEvents(opts: { from: string; to: string; query?: string; max?: number }): Promise<CalendarEvent[]> {
    const c = await this.client();
    const from = new Date(opts.from).getTime();
    const to = new Date(opts.to).getTime();
    const selves = await this.selves(c);
    const objects = await this.objects(c, new Date(from).toISOString(), new Date(to).toISOString());
    const events = (await eachEvent(objects, (o) => toEvents(o, selves, { from, to }))).events
      .filter(
        (e) => !opts.query || `${e.summary} ${e.location ?? ""} ${e.description ?? ""}`.toLowerCase().includes(opts.query.toLowerCase()),
      )
      .sort((a, b) => a.start.localeCompare(b.start));
    return events.slice(0, opts.max ?? 50);
  }

  private async object(c: DAVClient, url: string): Promise<{ calendar: DAVCalendar; object: DAVCalendarObject }> {
    for (const calendar of await this.calendars(c)) {
      if (!url.startsWith(new URL(calendar.url, this.login.serverUrl).pathname) && !url.startsWith(calendar.url)) continue;
      const object = await this.fetched(c, calendar, url);
      if (object) return { calendar, object };
    }
    throw new AccountApiError(404, "No such event");
  }

  async getEvent(eventId: string): Promise<CalendarEvent> {
    const c = await this.client();
    const { object } = await this.object(c, eventId);
    const selves = await this.selves(c);
    const e = oneEvent(() => toEvents(object, selves)[0]);
    if (!e) throw new AccountApiError(404, "No such event");
    return e;
  }

  async createEvent(e: NewEvent): Promise<CalendarEvent> {
    const c = await this.client();
    const calendar = (await this.calendars(c))[0];
    if (!calendar) throw new Error("No calendar to add to");
    const uid = randomUUID();
    const ics = buildIcs(uid, e, this.login.email);
    const filename = `${uid}.ics`;
    const res = await c.createCalendarObject({ calendar, iCalString: ics, filename });
    if (!res.ok) throw new AccountApiError(res.status, `The calendar refused the event (${res.status})`);
    const url = new URL(filename, calendar.url.endsWith("/") ? calendar.url : `${calendar.url}/`).href;
    return { ...toEvents({ url, data: ics, etag: "" }, this.login.email)[0]! };
  }

  async moveEvent(eventId: string, start: string, end: string, timeZone: string): Promise<CalendarEvent> {
    const c = await this.client();
    const { object } = await this.object(c, eventId);
    const { data, moved } = oneEvent(() => {
      const comp = parseEvent(object.data);
      const vevent = comp.getFirstSubcomponent("vevent");
      if (!vevent) throw new AccountApiError(404, "No such event");
      vevent.updatePropertyWithValue("dtstart", icalTime(start, timeZone));
      vevent.updatePropertyWithValue("dtend", icalTime(end, timeZone));
      bumpSequence(vevent);
      const data = comp.toString();
      // Read before it's saved: after that, nothing may fail.
      return { data, moved: toEvents({ ...object, data }, this.login.email)[0]! };
    });
    const res = await c.updateCalendarObject({ calendarObject: { ...object, data } });
    if (!res.ok) throw new AccountApiError(res.status, `The calendar refused the change (${res.status})`);
    return moved;
  }

  /**
   * Answers an invite: sets this account's PARTSTAT on the event (every occurrence) and saves it only if
   * unchanged meanwhile (ETag). A server that does scheduling (RFC 6638, iCloud among them) then sends the
   * organizer the reply; one that doesn't is refused, so an answer never stays unsent.
   */
  async respondEvent(eventId: string, answer: InviteAnswer): Promise<CalendarEvent> {
    const c = await this.client();
    const { object } = await this.object(c, eventId);
    if (!object.etag) throw new AccountApiError(409, "The calendar gave no version of this event to update safely");
    if (!(await this.autoSchedules(object.url)))
      throw new AccountApiError(501, "This calendar server doesn't send answers to organizers: answer in the calendar app");
    const selves = await this.selves(c);
    const { data, answered } = oneEvent(() => {
      const data = invitationReply(object.data, selves, answer);
      // Read before it's saved: after that, nothing may fail.
      return { data, answered: toEvents({ ...object, data }, selves)[0]! };
    });
    const res = await c.updateCalendarObject({ calendarObject: { ...object, data } });
    if (res.status === 412) throw new AccountApiError(412, "The event changed meanwhile: look it up again");
    if (!res.ok) throw new AccountApiError(res.status, `The calendar refused the answer (${res.status})`);
    return answered;
  }

  /** Whether the server sends iTIP replies itself when an attendee's PARTSTAT changes (DAV: calendar-auto-schedule). */
  private async autoSchedules(url: string): Promise<boolean> {
    const target = new URL(url, this.login.serverUrl);
    if (target.protocol !== "https:") return false;
    const auth = Buffer.from(`${this.login.username}:${this.login.password}`).toString("base64");
    const res = await fetch(target, { method: "OPTIONS", headers: { authorization: `Basic ${auth}` }, redirect: "manual" });
    return (res.headers.get("dav") ?? "").split(",").some((x) => x.trim().toLowerCase() === "calendar-auto-schedule");
  }

  async cancelEvent(eventId: string): Promise<void> {
    const c = await this.client();
    const { object } = await this.object(c, eventId);
    const res = await c.deleteCalendarObject({ calendarObject: object });
    if (!res.ok && res.status !== 404) throw new AccountApiError(res.status, `The calendar refused to delete it (${res.status})`);
  }

  /**
   * Events added, changed or removed since the cursor, which holds each event's version (ETag) and how it stood. Only
   * what has another version is read. One that only left the window (it's over) or came into it (it's 90 days ahead now)
   * isn't a change, except an invitation still to be answered: nobody told of it while it was further away.
   */
  async calendarChanges(syncToken?: string): Promise<{ events: ChangedEvent[]; syncToken: string } | "expired"> {
    let before: Cursor | undefined;
    if (syncToken) {
      try {
        before = JSON.parse(syncToken) as Cursor;
      } catch {
        return "expired";
      }
    }
    const c = await this.client();
    const now = Date.now();
    const window = { from: now - WINDOW_BACK_MS, to: now + WINDOW_AHEAD_MS };
    const objects = await this.objects(c, new Date(window.from).toISOString(), new Date(window.to).toISOString());
    const selves = await this.selves(c);
    const etags = Object.fromEntries(objects.map((o) => [o.url, o.etag ?? hash(o.data)]));
    const seen: Record<string, Seen> = {};
    const missing = new Set(Object.keys(before?.etags ?? {}).filter((url) => !(url in etags)));
    // Where each event was, by its id in every calendar: first the ones that aren't there anymore.
    const was = Object.entries(before?.seen ?? {}).sort(([a], [b]) => Number(missing.has(a)) - Number(missing.has(b)));
    const byUid = new Map(was.flatMap(([url, e]) => (e.uid ? [[e.uid, url] as const] : [])));
    // One that couldn't be read has no `seen`; a cursor from before that was kept has none at all.
    const known = (o: DAVCalendarObject) => before?.etags[o.url] === etags[o.url] && !!before?.seen;
    for (const o of objects) {
      const old = known(o) && before!.seen![o.url];
      if (old) seen[o.url] = old;
    }
    // One that can't be read isn't told, and is tried again when it changes.
    const read = await eachEvent(
      objects.filter((o) => !known(o)),
      (o) => {
        const r = readObject(o, selves);
        if (!r) return [];
        const { event } = r;
        const one = { url: o.url, seen: r.seen, from: undefined as string | undefined, events: [] as ChangedEvent[] };
        if (!before || before.etags[o.url] === etags[o.url]) return [one];
        // Put into another calendar, or in two: told only when something else about it is new.
        const from = r.seen.uid && byUid.get(r.seen.uid);
        if (o.url in before.etags) one.events = differences(r, before.seen?.[o.url], selves, o, window);
        else if (from) {
          one.from = from;
          one.events = differences(r, before.seen![from], selves, o, window).filter((e) => e.change);
        } else {
          const ahead = before.at === undefined ? undefined : before.at + WINDOW_AHEAD_MS;
          const [first] = event.recurring ? toEvents(o, selves, window) : [event];
          const shown = { ...event, ...(first ? timesOf(first) : {}) };
          if (isInvitation(event, true) || ahead === undefined || ms(shown.start) < ahead) one.events = [{ ...shown, change: "new" }];
        }
        return [one];
      },
    );
    const events = read.events.flatMap((r) => r.events);
    for (const r of read.events) {
      seen[r.url] = r.seen;
      if (r.from) missing.delete(r.from);
    }
    const keep = (url: string) => {
      etags[url] = before!.etags[url]!;
      if (before!.seen?.[url]) seen[url] = before!.seen[url];
    };
    // Not got to: still a change the next time.
    let newWaiting = false;
    for (const { url } of before ? read.waiting : []) {
      if (url in before!.etags) keep(url);
      else {
        delete etags[url];
        newWaiting = true;
      }
    }
    // One that can't be read anymore: how it last stood.
    for (const o of objects) {
      const old = before?.seen?.[o.url];
      if (old) seen[o.url] ??= old;
    }
    const elsewhere = missing.size ? await this.byUrl(c, [...missing]) : new Map<string, DAVCalendarObject>();
    // Still there, so at another time than the months looked at: over, far ahead, or a series with long gaps.
    const still = await eachEvent([...elsewhere], ([url, o]) => {
      const old = before!.seen?.[url];
      const etag = o.etag ?? hash(o.data);
      const r = etag === before!.etags[url] ? undefined : readObject(o, selves);
      const far = ms((r?.seen ?? old)?.start ?? "") >= window.to;
      const one = { url, etag, seen: far ? (r?.seen ?? old) : undefined, events: [] as ChangedEvent[] };
      // A series may have lost its only time in these months, or its rest.
      if (r && (far || old?.repeats)) one.events = differences(r, old, selves, o, window).filter((e) => far || e.change);
      return [one];
    });
    for (const r of still.events) {
      events.push(...r.events);
      // Told as moved far ahead, it isn't new when it comes near.
      if (r.seen) [etags[r.url], seen[r.url]] = [r.etag, r.seen];
    }
    for (const [url] of still.waiting) keep(url);
    const uids = new Set(Object.values(seen).map((e) => e.uid));
    for (const url of missing) {
      const old = before!.seen?.[url];
      if (elsewhere.has(url) || (old?.uid && uids.has(old.uid))) continue;
      // It may be one of the new ones.
      if (newWaiting) {
        keep(url);
        continue;
      }
      // Never read, so nothing to say about it.
      if (!old && before!.seen) continue;
      if (old?.last && ms(old.last) <= now) continue;
      const gone = { id: url, summary: old?.summary ?? "", start: old?.start ?? "", end: old?.end ?? "", allDay: false, attendees: [] };
      // A series' first date says nothing about what's cancelled.
      events.push({ ...gone, status: "cancelled", change: "cancelled", ...(old && !old.repeats ? { was: wasOf(old) } : {}) });
    }
    // "This and all future ones" changed: saved as a series that ends and a new one, and told as one that moved.
    for (const e of events.filter((x) => x.recurring && x.change === "cancelled" && !x.was)) {
      const next = events.find((x) => x.recurring && x.change === "new" && x.summary && x.summary === e.summary);
      if (!next) continue;
      next.change = "moved";
      events.splice(events.indexOf(e), 1);
    }
    return { events, syncToken: JSON.stringify({ v: 2, at: now, etags, seen } satisfies Cursor) };
  }

  /** The ones of these objects that are still on the server, whenever they are. */
  private async byUrl(c: DAVClient, urls: string[]): Promise<Map<string, DAVCalendarObject>> {
    const out = new Map<string, DAVCalendarObject>();
    for (const calendar of await this.calendars(c)) {
      const own = urls.filter((u) => u.startsWith(calendar.url));
      for (let i = 0; i < own.length; i += AT_ONCE)
        await Promise.all(
          own.slice(i, i + AT_ONCE).map(async (url) => {
            const o = await this.fetched(c, calendar, url);
            if (o) out.set(url, o);
          }),
        );
    }
    return out;
  }

  /** One object, or undefined when it's gone: tsdav throws then, and for a whole list when only one of it is gone. */
  private async fetched(c: DAVClient, calendar: DAVCalendar, url: string): Promise<DAVCalendarObject | undefined> {
    try {
      const [o] = await c.fetchCalendarObjects({ calendar, objectUrls: [url] });
      return o?.data ? o : undefined;
    } catch (err) {
      if (/^Collection query failed: (?:404|410)\b/.test((err as Error).message)) return undefined;
      throw err;
    }
  }
}

interface Cursor {
  v: number;
  etags: Record<string, string>;
  /** Since v2: when it was made, and how each event stood. */
  at?: number;
  seen?: Record<string, Seen>;
}
type Times = Pick<CalendarEvent, "start" | "end" | "wall">;
interface Seen extends Times {
  /** The same in every calendar it's moved to. */
  uid?: string;
  summary: string;
  location?: string;
  status: string;
  /** When its last time ends; left out for a series without an end. */
  last?: string;
  /** A series: its rule, the single times that differ from it, and those taken out, by the time the rule gives. */
  repeats?: { rule: string; moved: Record<string, Single>; out: string[] };
}
type Single = Times & { location?: string; status: string };
interface ReadObject {
  event: CalendarEvent;
  seen: Seen;
  /** What the rule gives for the time at this key. */
  plain(key: string): Single;
}

/** Kept in the cursor and shown to the model: other people write these. */
const short = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 200);
const ms = (at: string) => new Date(at).getTime();
const timesOf = (e: Times): Times => ({ start: e.start, end: e.end, ...(e.wall ? { wall: e.wall } : {}) });
const wasOf = (s: Single) => ({ ...timesOf(s), ...(s.location ? { location: s.location } : {}), status: s.status });
const standing = (s: Single) => [s.start, s.end, s.location ?? "", s.status].join("\n");
/** At most this many single times of one series are told. */
const MAX_SINGLES = 5;

/** Somebody else's event this account is asked to; `open`: and hasn't answered. */
export function isInvitation(e: CalendarEvent, open = false): boolean {
  const me = e.attendees.find((a) => a.self);
  return !!e.organizer && !e.organizerIsSelf && !!me && (!open || !me.responseStatus || me.responseStatus === "needs-action");
}

/** An object's event and how it stands; undefined when there's none in it. */
function readObject(o: DAVCalendarObject, selves: ReadonlySet<string>): ReadObject | undefined {
  const event = toEvents(o, selves)[0];
  if (!event) return undefined;
  const all = parseEvent(o.data).getAllSubcomponents("vevent");
  const master = new ICAL.Event(all.find((v) => !v.hasProperty("recurrence-id"))!);
  const place = event.location ? { location: short(event.location) } : {};
  const seen: Seen = {
    ...{ summary: short(event.summary), ...timesOf(event), ...place, status: event.status },
    ...(master.uid ? { uid: hash(master.uid) } : {}),
  };
  const plain = (key: string): Single => {
    const length = ms(event.end) - ms(event.start);
    const end = new Date(ms(key) + length).toISOString();
    return { start: key, end: event.allDay ? end.slice(0, 10) : end, ...place, status: event.status };
  };
  if (!event.recurring) return { event, seen: { ...seen, last: event.end }, plain };
  const moved: Record<string, Single> = {};
  for (const v of all) {
    if (!v.hasProperty("recurrence-id")) continue;
    const e = new ICAL.Event(v);
    const key = iso(e.recurrenceId);
    const single: Single = {
      ...{ start: iso(e.startDate), end: iso(e.endDate), ...wall(e.startDate, e.endDate) },
      ...(e.location ? { location: short(e.location) } : place),
      status: String(v.getFirstPropertyValue("status") ?? event.status).toLowerCase(),
    };
    if (standing(single) !== standing(plain(key))) moved[key] = single;
  }
  const out = master.component.getAllProperties("exdate").flatMap((p) => p.getValues().map((t) => iso(t as ICAL.Time)));
  // Where it ends isn't when it is.
  const rule = master.component
    .getAllProperties("rrule")
    .map((p) => p.toICALString().replace(/;(?:UNTIL|COUNT)=[^;]*|(?<=:)(?:UNTIL|COUNT)=[^;]*;?/gi, ""))
    .join("\n");
  const last = lastTime(master);
  return { event, seen: { ...seen, ...(last ? { last } : {}), repeats: { rule, moved, out } }, plain };
}

/** When a series' last time ends; undefined without an end, or when it can't be told. */
function lastTime(master: ICAL.Event): string | undefined {
  const rules = master.component.getAllProperties("rrule").map((p) => p.getFirstValue() as ICAL.Recur);
  if (rules.some((r) => !r.count && !r.until)) return undefined;
  try {
    const it = master.iterator();
    let last: ICAL.Time | undefined;
    let n = 0;
    for (let next = it.next(); next; next = it.next()) {
      if (++n > 5000) return undefined;
      last = next;
    }
    return last && iso(master.getOccurrenceDetails(last).endDate);
  } catch (err) {
    if (err instanceof TooMuchWork) throw err;
    return undefined;
  }
}

/** A series that was going on and now is over: its rest was taken out. */
const endedNow = (now: Seen, old: Seen | undefined) =>
  !!old?.repeats && !!now.last && ms(now.last) <= Date.now() && !(old.last && ms(old.last) <= Date.now());

/** What's different about an event with another version. Of a series: the times it's about, not its first date. */
function differences(
  now: ReadObject,
  old: Seen | undefined,
  selves: ReadonlySet<string>,
  o: DAVCalendarObject,
  window: { from: number; to: number },
): ChangedEvent[] {
  const { event, seen } = now;
  const kind = (status: string) => (status === "cancelled" ? "cancelled" : "moved");
  const from = Date.now();
  const ahead = (to: number) => (event.recurring ? toEvents(o, selves, { from, to })[0] : undefined);
  // A yearly one may have no time in these months.
  const next = ahead(window.to) ?? ahead(from + 400 * 86_400_000);
  const shown: CalendarEvent = { ...event, ...(next ? timesOf(next) : {}) };
  // From before how it stood was kept: something changed, and that may be it.
  if (!old) return [{ ...shown, change: kind(event.status) }];
  if (endedNow(seen, old)) return [{ ...event, status: "cancelled", change: "cancelled" }];
  if (standing(seen) !== standing(old) || (seen.repeats && old.repeats && seen.repeats.rule !== old.repeats.rule)) {
    const by = ms(seen.start) - ms(old.start);
    const was =
      !event.recurring && !old.repeats
        ? wasOf(old)
        : next && old.repeats && Math.abs(by) < 7 * 86_400_000 && (by || seen.repeats?.rule === old.repeats.rule)
          ? shifted(next, old, by)
          : undefined;
    return [{ ...shown, change: kind(event.status), ...(was ? { was } : {}) }];
  }
  if (!seen.repeats || !old.repeats) return [shown];
  const [a, b] = [old.repeats, seen.repeats];
  const singles: ChangedEvent[] = [];
  for (const key of new Set([...Object.keys(a.moved), ...Object.keys(b.moved), ...b.out])) {
    if (a.out.includes(key) && !a.moved[key]) {
      // Taken out before and back at another time: how it was before that isn't kept.
      const back = b.moved[key];
      if (back && ms(back.end) >= window.from) singles.push({ ...single(event, back), change: kind(back.status) });
      continue;
    }
    const before = a.moved[key] ?? now.plain(key);
    // A time moved by an exception isn't taken out, also where the server lists it as both.
    const gone = b.out.includes(key) || (!!seen.last && ms(key) > ms(seen.last));
    const after = b.moved[key] ?? (gone ? { ...before, status: "cancelled" } : now.plain(key));
    if (standing(before) === standing(after) || Math.max(ms(before.end), ms(after.end)) < window.from) continue;
    singles.push({ ...single(event, after), change: kind(after.status), was: wasOf(before) });
  }
  singles.sort((x, y) => ms(x.start) - ms(y.start));
  return singles.length ? singles.slice(0, MAX_SINGLES) : [shown];
}

/** One time of a series. */
function single(event: CalendarEvent, at: Single): CalendarEvent {
  const { location: _l, wall: _w, ...rest } = event;
  return { ...rest, ...wasOf(at) };
}

/** A series' next time as it was before the whole series moved. */
function shifted(next: CalendarEvent, old: Seen, by: number): Single {
  const start = ms(next.start) - by;
  const at = (t: number) => (next.allDay ? new Date(t).toISOString().slice(0, 10) : new Date(t).toISOString());
  return {
    start: at(start),
    end: at(start + ms(old.end) - ms(old.start)),
    ...(old.location ? { location: old.location } : {}),
    status: old.status,
  };
}

const PARTSTAT: Record<InviteAnswer, string> = { accept: "ACCEPTED", decline: "DECLINED", maybe: "TENTATIVE" };

/**
 * The event with `email`'s answer, as an attendee sends it (RFC 6638 §3.2.2): only its own PARTSTAT changes, in
 * every occurrence it's invited to; the organizer's SEQUENCE stays. Throws when there's nothing it may answer.
 */
export function invitationReply(data: string, self: string | ReadonlySet<string>, answer: InviteAnswer): string {
  const selves = typeof self === "string" ? ownAddresses(self) : self;
  const email = typeof self === "string" ? self : "This account";
  const calendar = parseEvent(data);
  const events = calendar.getAllSubcomponents("vevent");
  const organizer = person(events[0]?.getFirstProperty("organizer"));
  if (!organizer || selves.has(organizer)) throw new AccountApiError(400, "Not an invite from someone else");
  let found = 0;
  for (const e of events) {
    if (String(e.getFirstPropertyValue("status") ?? "").toUpperCase() === "CANCELLED" && !e.hasProperty("recurrence-id"))
      throw new AccountApiError(400, "The event is cancelled");
    const all = e.getAllProperties("attendee").filter((a) => selves.has(person(a)));
    // Listed by email and by the server's own address: the email is the one the organizer knows.
    const byEmail = all.filter((a) => selves.has(address(a.getFirstValue())));
    const mine = byEmail.length ? byEmail : all;
    if (mine.length > 1) throw new AccountApiError(400, `${email} is listed twice on the event`);
    const a = mine[0];
    if (!a) continue;
    // The organizer's server expects the calendar app itself to send this one's answers.
    if (String(a.getParameter("schedule-agent") ?? "").toUpperCase() === "CLIENT")
      throw new AccountApiError(501, "This invite needs its answer sent by the calendar app");
    a.setParameter("partstat", PARTSTAT[answer]);
    a.removeParameter("rsvp");
    found++;
  }
  if (!found) throw new AccountApiError(400, `${email} isn't invited to this event`);
  return calendar.toString();
}

/** A calendar user address as an email, lowercased ("mailto:Me@X.com" → "me@x.com"). */
function address(v: unknown): string {
  return String(v ?? "")
    .trim()
    .replace(/^mailto:/i, "")
    .toLowerCase();
}

/** The same for an ORGANIZER or ATTENDEE: some servers write their own address for a person and put the email beside it. */
function person(p: ICAL.Property | null | undefined): string {
  const value = address(p?.getFirstValue());
  const email = p?.getParameter("email");
  return !value.includes("@") && email ? address(email) : value;
}

function hash(data: string): string {
  return String(Bun.hash(data ?? ""));
}

function bumpSequence(vevent: ICAL.Component) {
  const seq = Number(vevent.getFirstPropertyValue("sequence") ?? 0);
  vevent.updatePropertyWithValue("sequence", seq + 1);
  vevent.updatePropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(), true));
}

/** `wall` for an event in no time zone. */
function wall(start: ICAL.Time, end: ICAL.Time): Pick<CalendarEvent, "wall"> {
  const floating = !start.isDate && start.zone === ICAL.Timezone.localTimezone;
  return floating ? { wall: { start: start.toString(), end: end.toString() } } : {};
}

function iso(t: ICAL.Time): string {
  return t.isDate ? t.toString() : t.toJSDate().toISOString();
}

/** The object's event(s); a recurring one becomes its occurrences inside `range` (or the first one). */
export function toEvents(
  o: { url: string; data?: string; etag?: string },
  self: string | ReadonlySet<string>,
  range?: { from: number; to: number },
): CalendarEvent[] {
  if (!o.data) return [];
  const selves = typeof self === "string" ? ownAddresses(self) : self;
  const comp = parseEvent(o.data);
  const own = comp.getAllSubcomponents("vevent").find((v) => !v.hasProperty("recurrence-id"));
  if (!own) return [];
  const master = new ICAL.Event(own);
  /** A single time of a series may have its own place, answer or standing. */
  const about = (e: ICAL.Event) => {
    const organizer = e.component.getFirstProperty("organizer");
    return {
      summary: e.summary ?? "",
      allDay: e.startDate.isDate,
      ...(e.location ? { location: e.location } : {}),
      ...(e.description ? { description: e.description } : {}),
      attendees: e.attendees.map((a) => {
        const raw = String(a.getFirstValue()).replace(/^mailto:/i, "");
        const email = raw.includes("@") ? raw : person(a);
        return {
          email,
          ...(selves.has(email.toLowerCase()) ? { self: true } : {}),
          ...(a.getParameter("partstat") ? { responseStatus: String(a.getParameter("partstat")).toLowerCase() } : {}),
        };
      }),
      ...(e.organizer ? { organizer: String(e.organizer).replace(/^mailto:/i, "") } : {}),
      ...(organizer && selves.has(person(organizer)) ? { organizerIsSelf: true } : {}),
      status: String(e.component.getFirstPropertyValue("status") ?? "confirmed").toLowerCase(),
      ...(String(e.component.getFirstPropertyValue("transp") ?? "").toUpperCase() === "TRANSPARENT" ? { free: true } : {}),
      ...(master.isRecurring() ? { recurring: true } : {}),
    };
  };
  const base = about(master);
  const first = () => ({
    id: o.url,
    ...base,
    start: iso(master.startDate),
    end: iso(master.endDate),
    ...wall(master.startDate, master.endDate),
  });
  if (!master.isRecurring() || !range) return [first()];
  const out: CalendarEvent[] = [];
  const add = (item: ICAL.Event, start: ICAL.Time, end: ICAL.Time) => {
    if (end.toJSDate().getTime() < range.from || start.toJSDate().getTime() > range.to) return;
    out.push({ id: o.url, ...(item === master ? base : about(item)), start: iso(start), end: iso(end), ...wall(start, end) });
  };
  const done = new Set<string>();
  try {
    const it = master.iterator();
    for (let next = it.next(); next && out.length < 500; next = it.next()) {
      if (next.toJSDate().getTime() > range.to) break;
      const occ = master.getOccurrenceDetails(next);
      done.add(iso(occ.recurrenceId));
      add(occ.item, occ.startDate, occ.endDate);
    }
  } catch (err) {
    if (err instanceof TooMuchWork) throw err;
    // Its first time, rather than no list at all.
    if (!out.length) add(master, master.startDate, master.endDate);
  }
  // Moved here from a later date.
  for (const v of comp.getAllSubcomponents("vevent")) {
    if (out.length >= 500) break;
    if (!v.hasProperty("recurrence-id")) continue;
    const e = new ICAL.Event(v);
    if (!done.has(iso(e.recurrenceId)) && e.recurrenceId.toJSDate().getTime() > range.to) add(e, e.startDate, e.endDate);
  }
  return out;
}

/**
 * An iCalendar time from what the tools take: a date ("2026-11-12") is all day; a local date-time
 * ("2026-11-09T14:00") is in the user's time zone; one with an offset or Z is that instant. Times are
 * written in UTC so no VTIMEZONE is needed.
 */
export function icalTime(value: string, timeZone: string): ICAL.Time {
  if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return ICAL.Time.fromDateString(value);
  const local = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2}(\.\d+)?)?$/.exec(value);
  const ms = local ? localToInstant(local[1]!, timeZone) : new Date(value).getTime();
  if (Number.isNaN(ms)) throw new AccountApiError(400, `Not a date or time: ${value}`);
  return ICAL.Time.fromJSDate(new Date(ms), true);
}

function buildIcs(uid: string, e: NewEvent, organizer: string): string {
  const comp = new ICAL.Component(["vcalendar", [], []]);
  comp.updatePropertyWithValue("prodid", "-//KrewBot//EN");
  comp.updatePropertyWithValue("version", "2.0");
  const v = new ICAL.Component("vevent");
  v.updatePropertyWithValue("uid", uid);
  v.updatePropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(), true));
  v.updatePropertyWithValue("dtstart", icalTime(e.start, e.timeZone));
  v.updatePropertyWithValue("dtend", icalTime(e.end, e.timeZone));
  v.updatePropertyWithValue("summary", e.summary);
  if (e.location) v.updatePropertyWithValue("location", e.location);
  if (e.description) v.updatePropertyWithValue("description", e.description);
  if (e.attendees?.length) {
    v.updatePropertyWithValue("organizer", `mailto:${organizer}`);
    for (const a of e.attendees) {
      const p = new ICAL.Property("attendee");
      p.setValue(`mailto:${a}`);
      p.setParameter("rsvp", "TRUE");
      p.setParameter("partstat", "NEEDS-ACTION");
      v.addProperty(p);
    }
  }
  comp.addSubcomponent(v);
  return comp.toString();
}
