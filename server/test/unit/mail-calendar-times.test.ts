// Mail's and events' times are shown in the user's time zone, as the tools ask for them: shown in UTC, an evening event
// read as an hour or more off, and a mail after midnight as the day before's.
import { expect, test } from "bun:test";
import type { Approvals } from "../../src/approvals/approvals.ts";
import type { Connections } from "../../src/connections/connections.ts";
import type { AccountsApi } from "../../src/mail/accounts-api.ts";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { icalTime, toEvents } from "../../src/mail/caldav-calendar.ts";
import { eventTimes, mailCalendarTools } from "../../src/mcp/tools/mail-calendar.ts";
import { withOffset } from "../../src/schedules/recurrence.ts";
import { openDatabase } from "../../src/db/database.ts";
import { ownNotes } from "../../src/mcp/tools/own-notes.ts";

/** What the approval cards would say. */
const cards: string[] = [];
const connections = {
  usable: () => true,
  refusal: () => undefined,
  permission: () => "allow",
  gate: (_c: unknown, _i: unknown, _u: unknown, call: { action: string }, run: () => unknown) => (cards.push(call.action), run()),
} as unknown as Connections;

const mail = (id: string, date: string) => ({
  id,
  threadId: id,
  from: "ines@example.org",
  to: "",
  subject: id,
  date,
  snippet: "",
  body: "",
});
const mails = [mail("late", "2027-01-14T23:20:00.000Z"), mail("summer", "2027-07-14T08:05:00.000Z"), mail("undated", "")];
const event = (id: string, start: string, end: string) => ({
  id,
  summary: id,
  start,
  end,
  allDay: start.length === 10,
  attendees: [],
  status: "confirmed",
});
const evening = event("evening", "2027-01-14T18:30:00.000Z", "2027-01-14T20:00:00.000Z");
const api = {
  list: () => [{ id: "a", email: "me@example.org", provider: "icloud", connectedAt: 1 }],
  searchMail: async () => ({ messages: mails, unsearched: [] }),
  readThread: async () => ({ messages: mails, unsearched: [] }),
  listEvents: async () => [
    evening,
    event("midnight", "2027-01-14T22:00:00.000Z", "2027-01-15T00:30:00.000Z"),
    // The clocks go forward at 02:00 on 28 March there.
    event("spring", "2027-03-28T00:30:00.000Z", "2027-03-28T01:30:00.000Z"),
    event("fair", "2027-01-14", "2027-01-15"),
  ],
  createEvent: async () => evening,
  getEvent: async () => evening,
  moveEvent: async () => evening,
  cancelEvent: async () => {},
} as unknown as AccountsApi;
const tools = mailCalendarTools(api, {} as Approvals, connections);
const run = async (name: string, args: object, timeZone = "Europe/Vienna") =>
  (await tools.find((t) => t.name === name)!.handler({ chatId: "c", timeZone } as McpCallContext, args as never)).text;

test("mail_search and mail_read: the user's time with its offset, summer and winter; a mail without one says so", async () => {
  const found = (await run("mail_search", { query: "x" })).split("\n");
  expect(found[0]).toContain(": 2027-01-15T00:20+01:00 from ines@example.org");
  expect(found[1]).toContain(": 2027-07-14T10:05+02:00 from");
  expect(found[2]).toContain(": no date from");
  const read = await run("mail_read", { threadId: "late" });
  expect(read).toContain("\nDate: 2027-01-15T00:20+01:00\n");
  expect(read).toContain("\nDate: no date\n");
  expect(await run("mail_search", { query: "x" }, "America/New_York")).toContain(": 2027-01-14T18:20-05:00 from");
});

test("calendar tools: the user's times, past midnight and over a clock change; all-day dates never shift", async () => {
  const lines = (await run("calendar_list", { from: "2027-01-14T00:00", to: "2027-04-01T00:00" })).split("\n");
  expect(lines[0]).toEndWith("“evening” 2027-01-14T19:30+01:00 – 2027-01-14T21:00+01:00");
  expect(lines[1]).toEndWith("“midnight” 2027-01-14T23:00+01:00 – 2027-01-15T01:30+01:00");
  expect(lines[2]).toEndWith("“spring” 2027-03-28T01:30+01:00 – 2027-03-28T03:30+02:00");
  for (const tz of ["Europe/Vienna", "America/Los_Angeles", "Pacific/Auckland"])
    expect(await run("calendar_list", { from: "2027-01-14T00:00", to: "2027-01-15T00:00" }, tz)).toEndWith("“fair” all day 2027-01-14");
  const times = { start: "2027-01-14T19:30", end: "2027-01-14T21:00" };
  expect(await run("calendar_create", { summary: "evening", ...times })).toEndWith("2027-01-14T19:30+01:00 – 2027-01-14T21:00+01:00");
  expect((await run("calendar_move", { eventId: "evening", ...times })).split("\n")[0]).toEndWith(
    "2027-01-14T19:30+01:00 – 2027-01-14T21:00+01:00",
  );
  await run("calendar_cancel", { eventId: "evening" });
  expect(cards.at(-1)).toBe("Cancel “evening” on Thu 14 Jan, 19:30");
  // The card says the person's time too, in whatever form the model gave it.
  for (const [start, end] of [
    ["2027-01-14T19:30", "2027-01-14T21:00"],
    ["2027-01-14T18:30:00Z", "2027-01-14T20:00:00Z"],
  ]) {
    await run("calendar_move", { eventId: "evening", start, end });
    expect(cards.at(-1)).toBe("Move “evening” to Thu 14 Jan, 19:30 – 21:00");
  }
  await run("calendar_create", { summary: "fair", start: "2027-01-14", end: "2027-01-15" });
  expect(cards.at(-1)).toBe("Add “fair” (Thu 14 Jan – Fri 15 Jan) to me@example.org");
  // Days that start with the same letter.
  await run("calendar_create", { summary: "fair", start: "2027-01-16", end: "2027-01-17" });
  expect(cards.at(-1)).toBe("Add “fair” (Sat 16 Jan – Sun 17 Jan) to me@example.org");
  await run("calendar_create", { summary: "late", start: "2027-01-14T23:00", end: "2027-01-15T01:00" });
  expect(cards.at(-1)).toBe("Add “late” (Thu 14 Jan, 23:00 – Fri 15 Jan, 01:00) to me@example.org");
});

test("both hours of a clock going back are told apart, and offsets that aren't whole hours are right", () => {
  expect(withOffset("2027-11-07T05:30:00.000Z", "America/New_York")).toBe("2027-11-07T01:30-04:00");
  expect(withOffset("2027-11-07T06:30:00.000Z", "America/New_York")).toBe("2027-11-07T01:30-05:00");
  expect(withOffset("2027-01-14T18:30:00.000Z", "Asia/Kathmandu")).toBe("2027-01-15T00:15+05:45");
  expect(withOffset("2027-01-14T18:30:00.000Z", "America/St_Johns")).toBe("2027-01-14T15:00-03:30");
  expect(withOffset("2027-01-14T18:30:00.000Z", "UTC")).toBe("2027-01-14T18:30+00:00");
});

test("a time as shown can be written back: the same instant as local, with an offset or in UTC", () => {
  const instant = "2027-07-14T08:05:00.000Z";
  for (const tz of ["America/New_York", "Asia/Kathmandu"]) {
    const shown = withOffset(instant, tz);
    // With an offset the zone it's read in doesn't matter.
    for (const value of [shown, instant]) expect(icalTime(value, "Pacific/Auckland").toJSDate().toISOString()).toBe(instant);
    expect(icalTime(shown.slice(0, 16), tz).toJSDate().toISOString()).toBe(instant);
  }
  expect(icalTime("2027-01-14", "America/New_York").toString()).toBe("2027-01-14");
});

test("an event made in another time zone is shown at the user's time", () => {
  const data = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VTIMEZONE",
    "TZID:Asia/Tokyo",
    "BEGIN:STANDARD",
    "DTSTART:19700101T000000",
    "TZOFFSETFROM:+0900",
    "TZOFFSETTO:+0900",
    "END:STANDARD",
    "END:VTIMEZONE",
    "BEGIN:VEVENT",
    "UID:tokyo",
    "SUMMARY:Call",
    "DTSTART;TZID=Asia/Tokyo:20270115T090000",
    "DTEND;TZID=Asia/Tokyo:20270115T100000",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const [e] = toEvents({ url: "tokyo", data }, "me@example.org");
  expect(withOffset(e!.start, "America/New_York")).toBe("2027-01-14T19:00-05:00");
});

test("an event in no time zone is at that hour wherever the person is", () => {
  const data = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "BEGIN:VEVENT",
    "UID:pills",
    "SUMMARY:Pills",
    "DTSTART:20270115T090000",
    "DTEND:20270115T091500",
    "END:VEVENT",
    "END:VCALENDAR",
  ].join("\r\n");
  const [e] = toEvents({ url: "pills", data }, "me@example.org");
  expect(eventTimes(e!, "America/New_York")).toBe("2027-01-15T09:00-05:00 – 2027-01-15T09:15-05:00");
  expect(eventTimes(e!, "Asia/Tokyo")).toBe("2027-01-15T09:00+09:00 – 2027-01-15T09:15+09:00");
});

test("calendar_cancel keeps its card for the person's own event, not for one KrewBot made; a move says what it was", async () => {
  const calls: Array<{ tool: string; keepsCard?: boolean }> = [];
  const gating = {
    ...connections,
    gate: (_c: unknown, _i: unknown, _u: unknown, call: { tool: string; keepsCard?: boolean }, go: () => unknown) => (
      calls.push(call),
      go()
    ),
  } as unknown as Connections;
  const own = ownNotes(openDatabase(":memory:"));
  const mine = mailCalendarTools(api, {} as Approvals, gating, undefined, undefined, undefined, undefined, own);
  const call = async (name: string, args: object) =>
    (await mine.find((t) => t.name === name)!.handler({ chatId: "c", timeZone: "Europe/Vienna" } as McpCallContext, args as never)).text;
  await call("calendar_cancel", { eventId: "evening" });
  expect(calls.at(-1)).toMatchObject({ tool: "calendar_cancel", keepsCard: true });
  // KrewBot made it (createEvent answers with this event): its delete goes without a card. Another account's isn't covered.
  await call("calendar_create", { summary: "evening", start: "2027-01-14T19:30", end: "2027-01-14T21:00" });
  await call("calendar_cancel", { eventId: "evening" });
  expect(calls.at(-1)).toMatchObject({ tool: "calendar_cancel", keepsCard: false });
  expect(own.isMadeEvent("calendar:someone@example.org", "evening")).toBe(false);
  expect(await call("calendar_move", { eventId: "evening", start: "2027-01-14T20:00", end: "2027-01-14T21:30" })).toContain(
    "it was Thu 14 Jan, 19:30 – 21:00 before",
  );
});

test("a daily series that began years ago is in this week's events", () => {
  const data =
    "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:walk\r\nSUMMARY:Walk\r\nDTSTART:20190105T100000Z\r\nDTEND:20190105T110000Z\r\nRRULE:FREQ=DAILY\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  const week = { from: Date.UTC(2027, 0, 4), to: Date.UTC(2027, 0, 11) };
  expect(toEvents({ url: "/walk", data }, "me@example.com", week).map((e) => e.start.slice(0, 10))).toEqual(
    [4, 5, 6, 7, 8, 9, 10].map((d) => `2027-01-${String(d).padStart(2, "0")}`),
  );
});
