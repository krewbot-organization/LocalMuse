// The birthdays the person's calendars mark as such, for the check-in's "Coming up" (memory/calendar-birthdays.ts):
// Google Calendar's birthday events and the Mac's Birthdays calendar. Outlook marks none. Only calendars the assistant
// may read without asking; one that can't be read now is left for the next morning.
import type { Connections } from "../connections/connections.ts";
import type { Connectors } from "../connectors/connectors.ts";
import { logger } from "../core/log.ts";
import { parseRows } from "../friends/calendar.ts";
import type { MacBridge } from "../mac/mac-bridge.ts";
import type { CalendarDate } from "../memory/calendar-birthdays.ts";
import { localTime, localToInstant } from "../schedules/recurrence.ts";

const log = logger("check-in");
/** A busy Mac doesn't hold the check-in up. */
const MAC_MS = 15_000;

export function calendarBirthdays(d: {
  connections: Pick<Connections, "off" | "permission">;
  mac: Pick<MacBridge, "has" | "call">;
  timeZone(): string;
  googleCalendars(from: string, to: string): ReturnType<Connectors["readCalendarApps"]>;
}) {
  return async (fromDay: string, toDay: string): Promise<CalendarDate[]> => {
    const tz = d.timeZone();
    const from = new Date(localToInstant(`${fromDay}T00:00`, tz)).toISOString();
    const to = new Date(localToInstant(`${toDay}T00:00`, tz)).toISOString();
    const out: CalendarDate[] = [];
    for (const app of await d.googleCalendars(from, to)) {
      if (app.state !== "read") continue;
      for (const e of app.read.events)
        if (e.kind && e.allDay && e.status !== "cancelled") out.push({ kind: e.kind, title: e.summary, day: e.start.slice(0, 10) });
    }
    const mac = !d.connections.off("apple_calendar") && d.connections.permission("apple_calendar", "read_events") === "allow";
    if (mac && d.mac.has("mac_calendar_events")) {
      const r = await d.mac.call("mac_calendar_events", { from, to, json: true }, false, MAC_MS);
      const rows = r.isError ? undefined : parseRows(r.text);
      if (!rows) log.info("the Mac's calendar couldn't be read for birthdays");
      for (const e of rows ?? []) if (e.kind) out.push({ kind: e.kind, title: e.summary, day: macDay(e.start, tz) });
    }
    return out;
  };
}

/** An all-day event's day: the Mac gives its midnight there, which is noon the same day within 12 hours of it. */
function macDay(start: string, tz: string): string {
  const t = localTime(Date.parse(start) + 12 * 3600_000, tz);
  return `${t.year}-${String(t.month).padStart(2, "0")}-${String(t.day).padStart(2, "0")}`;
}
