// Calendars over CalDAV (decisions of 2026-11-08). An event's id is its
// object URL. Changes for the check-in compare ETags over the coming months (the cursor holds them).
import ICAL from "ical.js";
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
    const events = (await this.objects(c, new Date(from).toISOString(), new Date(to).toISOString()))
      .flatMap((o) => toEvents(o, selves, { from, to }))
      .filter(
        (e) => !opts.query || `${e.summary} ${e.location ?? ""} ${e.description ?? ""}`.toLowerCase().includes(opts.query.toLowerCase()),
      )
      .sort((a, b) => a.start.localeCompare(b.start));
    return events.slice(0, opts.max ?? 50);
  }

  private async object(c: DAVClient, url: string): Promise<{ calendar: DAVCalendar; object: DAVCalendarObject }> {
    for (const calendar of await this.calendars(c)) {
      if (!url.startsWith(new URL(calendar.url, this.login.serverUrl).pathname) && !url.startsWith(calendar.url)) continue;
      const [object] = await c.fetchCalendarObjects({ calendar, objectUrls: [url] });
      if (object?.data) return { calendar, object };
    }
    throw new AccountApiError(404, "No such event");
  }

  async getEvent(eventId: string): Promise<CalendarEvent> {
    const c = await this.client();
    const { object } = await this.object(c, eventId);
    const e = toEvents(object, await this.selves(c))[0];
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
    const comp = new ICAL.Component(ICAL.parse(object.data));
    const vevent = comp.getFirstSubcomponent("vevent");
    if (!vevent) throw new AccountApiError(404, "No such event");
    vevent.updatePropertyWithValue("dtstart", icalTime(start, timeZone));
    vevent.updatePropertyWithValue("dtend", icalTime(end, timeZone));
    bumpSequence(vevent);
    const data = comp.toString();
    const res = await c.updateCalendarObject({ calendarObject: { ...object, data } });
    if (!res.ok) throw new AccountApiError(res.status, `The calendar refused the change (${res.status})`);
    return toEvents({ ...object, data }, this.login.email)[0]!;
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
    const data = invitationReply(object.data, selves, answer);
    const res = await c.updateCalendarObject({ calendarObject: { ...object, data } });
    if (res.status === 412) throw new AccountApiError(412, "The event changed meanwhile: look it up again");
    if (!res.ok) throw new AccountApiError(res.status, `The calendar refused the answer (${res.status})`);
    return toEvents({ ...object, data }, selves)[0]!;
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
   * Events added, changed or removed since the cursor: a JSON map of object URL → ETag, and how each event stood. One
   * that only left the window (it's over) or came into it (it's 90 days ahead now) isn't a change.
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
    const events: ChangedEvent[] = [];
    for (const o of objects) {
      const old = before?.seen?.[o.url];
      const same = before?.etags[o.url] === etags[o.url];
      // What repeats moves on by itself: its last time in the window is worked out again each time.
      if (same && old && !old.repeats) {
        seen[o.url] = old;
        continue;
      }
      const event = toEvents(o, selves)[0];
      if (!event) continue;
      const times = event.recurring ? toEvents(o, selves, window) : [event];
      const { summary, start, end, location, status } = event;
      seen[o.url] = {
        ...{ summary, start, end, status, last: times.at(-1)?.end ?? end },
        ...(location ? { location } : {}),
        ...(event.recurring ? { repeats: true } : {}),
      };
      if (!before || same) continue;
      if (!(o.url in before.etags)) {
        const ahead = before.at === undefined ? undefined : before.at + WINDOW_AHEAD_MS;
        if (ahead !== undefined && times[0] && ms(times[0].start) >= ahead) continue;
        events.push({ ...event, ...(ahead === undefined ? {} : { change: "new" }) });
      } else {
        const moved = old && (old.start !== start || old.end !== end || (old.location ?? "") !== (location ?? "") || old.status !== status);
        events.push({
          ...event,
          ...(moved ? { change: status === "cancelled" ? "cancelled" : "moved", was: wasOf(old) } : {}),
        });
      }
    }
    for (const url of Object.keys(before?.etags ?? {})) {
      if (url in etags) continue;
      const old = before!.seen?.[url];
      if (old && ms(old.last) <= window.from) continue;
      const gone = { id: url, summary: old?.summary ?? "", start: old?.start ?? "", end: old?.end ?? "", allDay: false, attendees: [] };
      events.push({ ...gone, status: "cancelled", change: "cancelled", ...(old ? { was: wasOf(old) } : {}) });
    }
    return { events, syncToken: JSON.stringify({ v: 2, at: now, etags, seen } satisfies Cursor) };
  }
}

interface Cursor {
  v: number;
  etags: Record<string, string>;
  /** Since v2: when it was made, and how each event stood. */
  at?: number;
  seen?: Record<string, Seen>;
}
interface Seen {
  summary: string;
  start: string;
  end: string;
  location?: string;
  status: string;
  /** The end of its last time in the window. */
  last: string;
  repeats?: true;
}
const wasOf = (s: Seen) => ({ start: s.start, end: s.end, ...(s.location ? { location: s.location } : {}) });
const ms = (at: string) => new Date(at).getTime();

const PARTSTAT: Record<InviteAnswer, string> = { accept: "ACCEPTED", decline: "DECLINED", maybe: "TENTATIVE" };

/**
 * The event with `email`'s answer, as an attendee sends it (RFC 6638 §3.2.2): only its own PARTSTAT changes, in
 * every occurrence it's invited to; the organizer's SEQUENCE stays. Throws when there's nothing it may answer.
 */
export function invitationReply(data: string, self: string | ReadonlySet<string>, answer: InviteAnswer): string {
  const selves = typeof self === "string" ? ownAddresses(self) : self;
  const email = typeof self === "string" ? self : "This account";
  const calendar = new ICAL.Component(ICAL.parse(data));
  const events = calendar.getAllSubcomponents("vevent");
  const organizer = address(events[0]?.getFirstPropertyValue("organizer"));
  if (!organizer || selves.has(organizer)) throw new AccountApiError(400, "Not an invite from someone else");
  let found = 0;
  for (const e of events) {
    if (String(e.getFirstPropertyValue("status") ?? "").toUpperCase() === "CANCELLED" && !e.hasProperty("recurrence-id"))
      throw new AccountApiError(400, "The event is cancelled");
    const mine = e.getAllProperties("attendee").filter((a) => selves.has(address(a.getFirstValue())));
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
  const comp = new ICAL.Component(ICAL.parse(o.data));
  const master =
    comp
      .getAllSubcomponents("vevent")
      .map((v) => new ICAL.Event(v))
      .find((e) => !e.isRecurrenceException()) ?? undefined;
  if (!master) return [];
  const attendees = master.attendees.map((a) => {
    const email = String(a.getFirstValue()).replace(/^mailto:/i, "");
    return {
      email,
      ...(selves.has(email.toLowerCase()) ? { self: true } : {}),
      ...(a.getParameter("partstat") ? { responseStatus: String(a.getParameter("partstat")).toLowerCase() } : {}),
    };
  });
  const base = {
    summary: master.summary ?? "",
    allDay: master.startDate.isDate,
    ...(master.location ? { location: master.location } : {}),
    ...(master.description ? { description: master.description } : {}),
    attendees,
    ...(master.organizer ? { organizer: String(master.organizer).replace(/^mailto:/i, "") } : {}),
    ...(master.organizer && selves.has(address(master.organizer)) ? { organizerIsSelf: true } : {}),
    status: String(master.component.getFirstPropertyValue("status") ?? "confirmed").toLowerCase(),
    ...(master.isRecurring() ? { recurring: true } : {}),
  };
  if (!master.isRecurring() || !range)
    return [{ id: o.url, ...base, start: iso(master.startDate), end: iso(master.endDate), ...wall(master.startDate, master.endDate) }];
  const out: CalendarEvent[] = [];
  const it = master.iterator();
  for (let next = it.next(), n = 0; next && n < 500; next = it.next(), n++) {
    const at = next.toJSDate().getTime();
    if (at > range.to) break;
    const occ = master.getOccurrenceDetails(next);
    if (occ.endDate.toJSDate().getTime() < range.from) continue;
    out.push({ id: o.url, ...base, start: iso(occ.startDate), end: iso(occ.endDate), ...wall(occ.startDate, occ.endDate) });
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
