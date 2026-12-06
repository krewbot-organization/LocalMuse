// Calendars over CalDAV (decisions of 2026-11-08). An event's id is its
// object URL. Changes for the check-in compare ETags over the coming months (the cursor holds them).
import ICAL from "ical.js";
import { localToInstant } from "../schedules/recurrence.ts";
import { DAVClient, type DAVCalendar, type DAVCalendarObject } from "tsdav";
import { randomUUID } from "node:crypto";
import { AccountApiError, type CalendarEvent, type NewEvent } from "./types.ts";

export interface CalDavLogin {
  serverUrl: string;
  username: string;
  password: string;
  email: string;
}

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

  async verify(): Promise<void> {
    const c = await this.client();
    if (!(await this.calendars(c)).length) throw new Error("No calendars found on the CalDAV server");
  }

  private async objects(c: DAVClient, from: string, to: string): Promise<DAVCalendarObject[]> {
    const out: DAVCalendarObject[] = [];
    for (const calendar of await this.calendars(c)) {
      out.push(...(await c.fetchCalendarObjects({ calendar, timeRange: { start: from, end: to } })));
    }
    return out;
  }

  async listEvents(opts: { from: string; to: string; query?: string; max?: number }): Promise<CalendarEvent[]> {
    const c = await this.client();
    const from = new Date(opts.from).getTime();
    const to = new Date(opts.to).getTime();
    const events = (await this.objects(c, new Date(from).toISOString(), new Date(to).toISOString()))
      .flatMap((o) => toEvents(o, this.login.email, { from, to }))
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
    const e = toEvents(object, this.login.email)[0];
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

  async cancelEvent(eventId: string): Promise<void> {
    const c = await this.client();
    const { object } = await this.object(c, eventId);
    const res = await c.deleteCalendarObject({ calendarObject: object });
    if (!res.ok && res.status !== 404) throw new AccountApiError(res.status, `The calendar refused to delete it (${res.status})`);
  }

  /** Events added, changed or removed since the cursor (a JSON map of object URL → ETag). */
  async calendarChanges(syncToken?: string): Promise<{ events: CalendarEvent[]; syncToken: string } | "expired"> {
    let before: Record<string, string> | undefined;
    if (syncToken) {
      try {
        before = (JSON.parse(syncToken) as { v: number; etags: Record<string, string> }).etags;
      } catch {
        return "expired";
      }
    }
    const c = await this.client();
    const now = Date.now();
    const objects = await this.objects(c, new Date(now - WINDOW_BACK_MS).toISOString(), new Date(now + WINDOW_AHEAD_MS).toISOString());
    const etags = Object.fromEntries(objects.map((o) => [o.url, o.etag ?? hash(o.data)]));
    const events: CalendarEvent[] = [];
    if (before) {
      for (const o of objects) if (before[o.url] !== etags[o.url]) events.push(...toEvents(o, this.login.email).slice(0, 1));
      for (const url of Object.keys(before)) {
        if (!(url in etags)) events.push({ id: url, summary: "", start: "", end: "", allDay: false, attendees: [], status: "cancelled" });
      }
    }
    return { events, syncToken: JSON.stringify({ v: 1, etags }) };
  }
}

function hash(data: string): string {
  return String(Bun.hash(data ?? ""));
}

function bumpSequence(vevent: ICAL.Component) {
  const seq = Number(vevent.getFirstPropertyValue("sequence") ?? 0);
  vevent.updatePropertyWithValue("sequence", seq + 1);
  vevent.updatePropertyWithValue("dtstamp", ICAL.Time.fromJSDate(new Date(), true));
}

function iso(t: ICAL.Time): string {
  return t.isDate ? t.toString() : t.toJSDate().toISOString();
}

/** The object's event(s); a recurring one becomes its occurrences inside `range` (or the first one). */
export function toEvents(
  o: { url: string; data?: string; etag?: string },
  selfEmail: string,
  range?: { from: number; to: number },
): CalendarEvent[] {
  if (!o.data) return [];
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
      ...(email.toLowerCase() === selfEmail.toLowerCase() ? { self: true } : {}),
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
    status: String(master.component.getFirstPropertyValue("status") ?? "confirmed").toLowerCase(),
  };
  if (!master.isRecurring() || !range) return [{ id: o.url, ...base, start: iso(master.startDate), end: iso(master.endDate) }];
  const out: CalendarEvent[] = [];
  const it = master.iterator();
  for (let next = it.next(), n = 0; next && n < 500; next = it.next(), n++) {
    const at = next.toJSDate().getTime();
    if (at > range.to) break;
    const occ = master.getOccurrenceDetails(next);
    if (occ.endDate.toJSDate().getTime() < range.from) continue;
    out.push({ id: o.url, ...base, start: iso(occ.startDate), end: iso(occ.endDate) });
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
  const local = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2})(:\d{2})?$/.exec(value);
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
