// Reading a calendar app connected through Composio (Google Calendar, Outlook), by the server and never by the
// model: for a friend's question at the level the owner shares (friends.md "Per-friend settings"). One
// list-events action per app over the asked range, parsed tolerantly. Anything we can't make sense of is
// "unread", so nobody is told "free" from a calendar we couldn't see.

/** An event as the friends' calendar needs it. `status` "free" is an event that doesn't make the owner busy. */
export interface AppCalendarEvent {
  summary: string;
  start: string;
  end: string;
  allDay: boolean;
  location?: string;
  status: string;
  /** The calendar itself marks it as someone's birthday or anniversary. */
  kind?: "birthday" | "anniversary";
}

export interface AppCalendarRead {
  events: AppCalendarEvent[];
  /** The app said there was more (another page): what we have is only part of the range. */
  partial: boolean;
}

/** The list-events action per toolkit, and its arguments for a range (ISO 8601 with offset). */
export const CALENDAR_READS: Record<
  string,
  { slug: string; args: (from: string, to: string) => Record<string, unknown>; parse: (data: unknown) => AppCalendarRead | undefined }
> = {
  googlecalendar: {
    slug: "GOOGLECALENDAR_EVENTS_LIST",
    args: (from, to) => ({
      calendarId: "primary",
      timeMin: toUtc(from),
      timeMax: toUtc(to),
      singleEvents: true,
      orderBy: "startTime",
      maxResults: 250,
    }),
    parse: parseGoogleEvents,
  },
  outlook: {
    slug: "OUTLOOK_GET_CALENDAR_VIEW",
    args: (from, to) => ({ start_datetime: toUtc(from), end_datetime: toUtc(to) }),
    parse: parseOutlookEvents,
  },
};

function toUtc(iso: string): string {
  const t = Date.parse(iso);
  return Number.isNaN(t) ? iso : new Date(t).toISOString();
}

/** The result as data: Composio's own client gives an object, the sign-in client a JSON string. */
export function asData(v: unknown): unknown {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The list named `key` and whether a next page was offered, somewhere in Composio's wrapping (`data`,
 * `response_data`, …). Undefined when there's no such list.
 */
function findList(data: unknown, key: string, nextKeys: string[]): { list: unknown[]; more: boolean } | undefined {
  const walk = (v: unknown, depth: number): { list: unknown[]; more: boolean } | undefined => {
    if (depth > 5 || !v || typeof v !== "object" || Array.isArray(v)) return undefined;
    const o = v as Record<string, unknown>;
    if (Array.isArray(o[key])) return { list: o[key], more: nextKeys.some((k) => typeof o[k] === "string" && o[k] !== "") };
    for (const x of Object.values(o)) {
      const r = walk(x, depth + 1);
      if (r) return r;
    }
    return undefined;
  };
  return walk(data, 0);
}

const rec = (v: unknown): Record<string, unknown> | undefined =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/** Google Calendar's events.list: `items` with start/end `{dateTime}` or `{date}` (all day). */
export function parseGoogleEvents(data: unknown): AppCalendarRead | undefined {
  const found = findList(data, "items", ["nextPageToken"]);
  if (!found) return undefined;
  const events: AppCalendarEvent[] = [];
  for (const item of found.list) {
    const e = rec(item);
    const s = rec(e?.start);
    const en = rec(e?.end);
    const start = str(s?.dateTime) ?? str(s?.date);
    const end = str(en?.dateTime) ?? str(en?.date);
    if (!e || !start || !end || Number.isNaN(Date.parse(start))) return undefined; // a shape we don't know
    const cancelled = e.status === "cancelled";
    events.push({
      summary: str(e.summary) ?? "",
      start,
      end,
      allDay: !s?.dateTime,
      ...(str(e.location) ? { location: str(e.location) } : {}),
      status: cancelled ? "cancelled" : e.transparency === "transparent" ? "free" : "confirmed",
      ...(e.eventType === "birthday" ? birthdayKind(rec(e.birthdayProperties)?.type) : {}),
    });
  }
  return { events, partial: found.more };
}

/** The person's own birthday, and Google's "custom" and "other" special days, are neither. */
function birthdayKind(type: unknown): Pick<AppCalendarEvent, "kind"> {
  return type === undefined || type === "birthday" ? { kind: "birthday" } : type === "anniversary" ? { kind: "anniversary" } : {};
}

/**
 * Outlook's calendar view (Microsoft Graph): `value` with start/end `{dateTime, timeZone}` (UTC unless asked
 * otherwise, and written without an offset), `isAllDay`, `isCancelled`, `showAs`.
 */
export function parseOutlookEvents(data: unknown): AppCalendarRead | undefined {
  const found = findList(data, "value", ["@odata.nextLink"]);
  if (!found) return undefined;
  const events: AppCalendarEvent[] = [];
  for (const item of found.list) {
    const e = rec(item);
    const start = graphTime(e?.start);
    const end = graphTime(e?.end);
    if (!e || !start || !end) return undefined;
    const location = str(rec(e.location)?.displayName);
    events.push({
      summary: str(e.subject) ?? "",
      start,
      end,
      allDay: e.isAllDay === true,
      ...(location ? { location } : {}),
      status: e.isCancelled === true ? "cancelled" : e.showAs === "free" ? "free" : "confirmed",
    });
  }
  return { events, partial: found.more };
}

/** A Graph `{dateTime, timeZone}` as ISO 8601 with an offset, or undefined when we can't tell the zone. */
function graphTime(v: unknown): string | undefined {
  const t = rec(v);
  const dt = str(t?.dateTime);
  if (!dt) return undefined;
  if (/(Z|[+-]\d\d:?\d\d)$/.test(dt)) return Number.isNaN(Date.parse(dt)) ? undefined : dt;
  const zone = str(t?.timeZone) ?? "UTC";
  if (!/^(UTC|Etc\/UTC|GMT|Coordinated Universal Time)$/i.test(zone)) return undefined; // we asked for UTC
  const iso = `${dt.replace(/\.\d+$/, (ms) => ms.slice(0, 4))}Z`;
  return Number.isNaN(Date.parse(iso)) ? undefined : iso;
}
