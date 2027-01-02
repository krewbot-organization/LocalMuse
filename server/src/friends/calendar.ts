// The owner's calendar for friends (friends.md "Per-friend settings"): read from the same sources and under
// the same connection rules as the agent's own calendar tools (calendar_list, mac_calendar_events), except
// that choosing a calendar level for a friend is the owner's yes, so a connection at Ask doesn't make a card.
// A connection set to Off is never read. What can't be read is counted, so nobody is told "free" from a
// calendar we couldn't see.
import { connectionOf, type Connections } from "../connections/connections.ts";
import { hasCalendar, type AccountsApi } from "../mail/accounts-api.ts";
import type { MacBridge } from "../mac/mac-bridge.ts";
import type { CalendarEvent } from "../mail/types.ts";
import { logger } from "../core/log.ts";
import type { AppCalendarEvent, AppCalendarRead } from "../connectors/calendar-events.ts";

const log = logger("friends");

export interface OwnerCalendar {
  events: Array<Pick<CalendarEvent, "summary" | "start" | "end" | "allDay" | "location" | "status">>;
  /** Sources that were read. */
  read: number;
  /** Sources the owner has but that couldn't be read (the Mac is offline, an app we can't read, an error). */
  unread: number;
}

export interface OwnerCalendarDeps {
  accounts: AccountsApi;
  connections: Connections;
  mac?: MacBridge;
  /** Whether Apple Calendar is there at all (KrewBot runs on a Mac, or one is connected). */
  macAvailable(): boolean;
  /** The owner hasn't allowed it for the model this turn runs on (runtime/training.ts). */
  held?(run?: string): Promise<boolean>;
  /**
   * Calendar apps connected through Composio (Google Calendar, Outlook), read by the server
   * (Connectors.readCalendarApps): "off" is never read and isn't counted; "unread" makes the answer partial.
   */
  appCalendars?(
    from: string,
    to: string,
  ): Promise<Array<{ state: "off" } | { state: "unread" } | { state: "read"; read: AppCalendarRead }>>;
}

export function ownerCalendar(d: OwnerCalendarDeps) {
  return async (from: string, to: string, run?: string): Promise<OwnerCalendar> => {
    // Not for a provider that may train on it, without the owner's yes: the answer says it couldn't be read.
    if (await d.held?.(run)) return { events: [], read: 0, unread: 1 };
    const out: OwnerCalendar = { events: [], read: 0, unread: 0 };
    for (const a of d.accounts.list().filter(hasCalendar)) {
      if (d.connections.refusal(connectionOf(a, "calendar"), "read_events")) continue;
      try {
        out.events.push(...(await d.accounts.listEvents(a.id, { from, to })));
        out.read++;
      } catch (err) {
        log.warn("a friend's calendar read failed", { error: String(err) });
        out.unread++;
      }
    }
    if (d.macAvailable() && !d.connections.refusal("apple_calendar", "read_events")) {
      const r = d.mac?.has("mac_calendar_events") ? await d.mac.call("mac_calendar_events", { from, to, json: true }) : undefined;
      const rows = r && !r.isError && !r.needs ? parseRows(r.text) : undefined;
      if (rows) {
        out.events.push(...rows);
        out.read++;
      } else out.unread++;
    }
    for (const app of (await d.appCalendars?.(from, to).catch(() => [{ state: "unread" as const }])) ?? []) {
      if (app.state === "off") continue;
      if (app.state === "unread") {
        out.unread++;
        continue;
      }
      out.events.push(...app.read.events);
      out.read++;
      // The app had more than one page: what we have is only part of the range.
      if (app.read.partial) out.unread++;
    }
    out.events.sort((a, b) => a.start.localeCompare(b.start));
    return out;
  };
}

/** Apple Calendar's events as the Mac app answers with `json`. */
export function parseRows(text: string): AppCalendarEvent[] | undefined {
  try {
    const rows = JSON.parse(text) as unknown;
    if (!Array.isArray(rows)) return undefined;
    return rows
      .filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && typeof r.start === "string")
      .map((r) => ({
        summary: String(r.summary ?? ""),
        start: String(r.start),
        end: String(r.end ?? r.start),
        allDay: r.allDay === true,
        status: String(r.status ?? "confirmed"),
        ...(typeof r.location === "string" ? { location: r.location } : {}),
        ...(r.kind === "birthday" ? { kind: "birthday" as const } : {}),
      }));
  } catch {
    return undefined; // an older Mac app answers in lines
  }
}

/** What a friend (or the drafting session) is told, at a level. Never "free" from a calendar we couldn't see. */
export function describeCalendar(c: OwnerCalendar, level: "free-busy" | "details"): string {
  if (!c.read) return "Calendar unavailable: none of the owner's calendars can be read right now.";
  // Cancelled events never count; at free-busy, ones marked "free" (shown as available) don't make the owner busy.
  const events = c.events.filter((e) => e.status !== "cancelled" && (level === "details" || e.status !== "free"));
  const lines = events.map((e) =>
    level === "details"
      ? `${e.start} – ${e.end}: ${e.summary}${e.location ? ` (${e.location})` : ""}`
      : `${e.allDay ? `${e.start} all day` : `${e.start} – ${e.end}`}: busy`,
  );
  const partial = c.unread ? "Some of the owner's calendars can't be read right now, so this may be incomplete." : "";
  if (!lines.length) return partial ? `No events in the calendars that could be read. ${partial}` : "Free the whole time.";
  return [...lines, partial].filter(Boolean).join("\n");
}
