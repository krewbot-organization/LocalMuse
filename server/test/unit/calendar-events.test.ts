// Google Calendar and Outlook events as Composio returns them, read by the server for a friend's question
// (friends.md). Google's wrapping is the one recorded from a real account (test/fixtures/composio-connect/
// execute-gcal-probe.json) with Google's documented event resource inside; Outlook's is Microsoft Graph's
// calendarView as documented (not recorded). Anything unknown is undefined: "unread", never "free".
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { asData, CALENDAR_READS, parseGoogleEvents, parseOutlookEvents } from "../../src/connectors/calendar-events.ts";

const recorded = JSON.parse(readFileSync(join(import.meta.dir, "../fixtures/composio-connect/execute-gcal-probe.json"), "utf8"));
/** The recorded reply with these items, as the sign-in client hands it on: the first result's response. */
function googleReply(items: unknown[], extra: Record<string, unknown> = {}) {
  const response = structuredClone(recorded.data.results[0].response);
  Object.assign(response.data, { items }, extra);
  delete response.data.nextSyncToken;
  return asData(JSON.stringify(response));
}

test("Google: timed, all-day, transparent and cancelled events; a next page is partial", () => {
  const r = parseGoogleEvents(
    googleReply([
      {
        status: "confirmed",
        summary: "Dentist",
        location: "Main St",
        start: { dateTime: "2026-11-19T09:00:00-05:00" },
        end: { dateTime: "2026-11-19T10:00:00-05:00" },
      },
      { status: "confirmed", summary: "Trip", start: { date: "2026-11-21" }, end: { date: "2026-11-23" } },
      {
        status: "confirmed",
        summary: "Focus",
        transparency: "transparent",
        start: { dateTime: "2026-11-19T11:00:00-05:00" },
        end: { dateTime: "2026-11-19T12:00:00-05:00" },
      },
      {
        status: "cancelled",
        summary: "Old",
        start: { dateTime: "2026-11-19T13:00:00-05:00" },
        end: { dateTime: "2026-11-19T14:00:00-05:00" },
      },
    ]),
  )!;
  expect(r.partial).toBe(false);
  expect(r.events.map((e) => [e.summary, e.allDay, e.status])).toEqual([
    ["Dentist", false, "confirmed"],
    ["Trip", true, "confirmed"],
    ["Focus", false, "free"],
    ["Old", false, "cancelled"],
  ]);
  expect(r.events[0]!.location).toBe("Main St");
  expect(parseGoogleEvents(googleReply([], { nextPageToken: "p2" }))!.partial).toBe(true);
  expect(parseGoogleEvents(googleReply([]))).toEqual({ events: [], partial: false });
});

test("Outlook (Graph calendarView): UTC times without an offset, all day, showAs free, cancelled; next link is partial", () => {
  const r = parseOutlookEvents({
    successful: true,
    data: {
      "@odata.nextLink": "https://graph.microsoft.com/next",
      value: [
        {
          subject: "Standup",
          start: { dateTime: "2026-11-19T14:00:00.0000000", timeZone: "UTC" },
          end: { dateTime: "2026-11-19T14:15:00.0000000", timeZone: "UTC" },
          location: { displayName: "Teams" },
          showAs: "busy",
        },
        {
          subject: "Holiday",
          isAllDay: true,
          start: { dateTime: "2026-11-27T00:00:00.0000000", timeZone: "UTC" },
          end: { dateTime: "2026-11-28T00:00:00.0000000", timeZone: "UTC" },
          showAs: "free",
        },
        { subject: "Moved", isCancelled: true, start: { dateTime: "2026-11-19T16:00:00Z" }, end: { dateTime: "2026-11-19T17:00:00Z" } },
      ],
    },
  })!;
  expect(r.partial).toBe(true);
  expect(r.events.map((e) => [e.summary, e.start, e.allDay, e.status])).toEqual([
    ["Standup", "2026-11-19T14:00:00.000Z", false, "confirmed"],
    ["Holiday", "2026-11-27T00:00:00.000Z", true, "free"],
    ["Moved", "2026-11-19T16:00:00Z", false, "cancelled"],
  ]);
  expect(r.events[0]!.location).toBe("Teams");
});

test("an answer we can't make sense of is undefined (unread), never an empty, free calendar", () => {
  expect(parseGoogleEvents(undefined)).toBeUndefined();
  expect(parseGoogleEvents({ data: { message: "quota exceeded" } })).toBeUndefined();
  expect(parseGoogleEvents({ items: [{ summary: "no times" }] })).toBeUndefined();
  expect(parseGoogleEvents({ items: [{ start: { dateTime: "soon" }, end: { dateTime: "later" } }] })).toBeUndefined();
  // A sampled result (too large for Composio to return whole) is prose, not JSON.
  expect(parseGoogleEvents(asData("Composio sent only a sample of this result"))).toBeUndefined();
  expect(
    parseOutlookEvents({
      value: [
        {
          subject: "x",
          start: { dateTime: "2026-11-19T14:00:00", timeZone: "Pacific Standard Time" },
          end: { dateTime: "2026-11-19T15:00:00", timeZone: "Pacific Standard Time" },
        },
      ],
    }),
  ).toBeUndefined();
  expect(parseOutlookEvents({ error: "unauthorized" })).toBeUndefined();
});

test("the range is asked in UTC", () => {
  expect(CALENDAR_READS.googlecalendar!.args("2026-11-19T00:00:00-05:00", "2026-11-20T00:00:00-05:00")).toMatchObject({
    timeMin: "2026-11-19T05:00:00.000Z",
    timeMax: "2026-11-20T05:00:00.000Z",
    singleEvents: true,
  });
  expect(CALENDAR_READS.outlook!.args("2026-11-19T00:00:00-05:00", "2026-11-20T00:00:00-05:00")).toEqual({
    start_datetime: "2026-11-19T05:00:00.000Z",
    end_datetime: "2026-11-20T05:00:00.000Z",
  });
});
