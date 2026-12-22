// The owner's calendar for friends (friends.md): the same sources and connection rules as the agent's own
// calendar tools, Ask counting as yes (the owner chose the level), Off never read, and never "free" from a
// calendar that couldn't be read.
import { expect, test } from "bun:test";
import { describeCalendar, ownerCalendar } from "../../src/friends/calendar.ts";

const account = { id: "a1", email: "me@icloud.com", connectedAt: 1, kind: "caldav", services: ["calendar"] };
type AppState = { state: "off" } | { state: "unread" } | { state: "read"; read: { events: unknown[]; partial: boolean } };
function deps(o: { off?: string[]; mac?: string | "offline"; apps?: AppState[]; accounts?: boolean } = {}) {
  return {
    accounts: {
      list: () => (o.accounts === false ? [] : [account]),
      listEvents: async () => [
        {
          id: "e1",
          summary: "Dentist",
          start: "2026-11-19T09:00:00Z",
          end: "2026-11-19T10:00:00Z",
          allDay: false,
          attendees: [],
          status: "confirmed",
        },
      ],
    },
    connections: {
      refusal: (id: string) => (o.off?.includes(id) ? { text: "off", isError: true } : undefined),
    },
    mac:
      o.mac === undefined
        ? undefined
        : {
            has: () => o.mac !== "offline",
            call: async () => ({ text: o.mac === "offline" ? "" : o.mac! }),
          },
    macAvailable: () => o.mac !== undefined,
    appCalendars: async () => o.apps ?? [],
  } as never;
}

test("reads the accounts and Apple Calendar, merged in order", async () => {
  const mac = JSON.stringify([
    { summary: "Gym", start: "2026-11-19T07:00:00Z", end: "2026-11-19T08:00:00Z", allDay: false, status: "confirmed" },
  ]);
  const c = await ownerCalendar(deps({ mac }))("2026-11-19T00:00:00Z", "2026-11-20T00:00:00Z");
  expect(c.read).toBe(2);
  expect(c.unread).toBe(0);
  expect(c.events.map((e) => e.summary)).toEqual(["Gym", "Dentist"]);
  expect(describeCalendar(c, "free-busy")).not.toContain("Dentist");
  expect(describeCalendar(c, "details")).toContain("Dentist");
});

test("a connection set to Off is never read; nothing readable is 'unavailable', never 'free'", async () => {
  const c = await ownerCalendar(deps({ off: ["imap"] }))("a", "b");
  expect(c.read).toBe(0);
  expect(describeCalendar(c, "free-busy")).toMatch(/unavailable/);
  const none = await ownerCalendar(deps({ accounts: false, mac: "offline" }))("a", "b");
  expect(describeCalendar(none, "free-busy")).toMatch(/unavailable/);
});

test("a calendar we can't read (an app that failed, an offline Mac) makes the answer partial", async () => {
  const c = await ownerCalendar(deps({ apps: [{ state: "unread" }] }))("a", "b");
  expect(c.unread).toBe(1);
  expect(describeCalendar(c, "free-busy")).toMatch(/may be incomplete/);
  const empty = describeCalendar({ events: [], read: 1, unread: 1 }, "free-busy");
  expect(empty).not.toMatch(/^Free/);
  expect(describeCalendar({ events: [], read: 1, unread: 0 }, "free-busy")).toBe("Free the whole time.");
});

test("Google Calendar and Outlook through Composio: read events merge in; Off isn't read or counted; more pages is partial", async () => {
  const lunch = {
    summary: "Lunch with Ana",
    start: "2026-11-19T12:00:00Z",
    end: "2026-11-19T13:00:00Z",
    allDay: false,
    status: "confirmed",
  };
  const focus = { summary: "Focus", start: "2026-11-19T14:00:00Z", end: "2026-11-19T15:00:00Z", allDay: false, status: "free" };
  const c = await ownerCalendar(
    deps({ accounts: false, apps: [{ state: "read", read: { events: [lunch, focus], partial: false } }, { state: "off" }] }),
  )("a", "b");
  expect(c).toMatchObject({ read: 1, unread: 0 });
  // Free-busy: busy blocks only; an event shown as free doesn't make the owner busy. Details: what it says.
  expect(describeCalendar(c, "free-busy")).toBe("2026-11-19T12:00:00Z – 2026-11-19T13:00:00Z: busy");
  expect(describeCalendar(c, "details")).toContain("Lunch with Ana");
  const paged = await ownerCalendar(deps({ accounts: false, apps: [{ state: "read", read: { events: [lunch], partial: true } }] }))(
    "a",
    "b",
  );
  expect(paged).toMatchObject({ read: 1, unread: 1 });
  expect(describeCalendar(paged, "free-busy")).toMatch(/may be incomplete/);
  // Only Off apps: nothing read, so "unavailable", never "free".
  expect(describeCalendar(await ownerCalendar(deps({ accounts: false, apps: [{ state: "off" }] }))("a", "b"), "free-busy")).toMatch(
    /unavailable/,
  );
});

test("a friend is told UTC times, never the owner's offset: it would say where they are", async () => {
  const day = { allDay: false, attendees: [], status: "confirmed" };
  const list = [
    { id: "e1", summary: "Dentist", start: "2027-01-15T03:30:00.000Z", end: "2027-01-15T04:30:00.000Z", ...day },
    // Saved without a time zone: its times as written aren't passed on.
    {
      id: "e2",
      summary: "Walk",
      start: "2027-01-15T14:00:00.000Z",
      end: "2027-01-15T15:00:00.000Z",
      wall: { start: "2027-01-15T09:00:00", end: "2027-01-15T10:00:00" },
      ...day,
    },
  ];
  const mac = JSON.stringify([{ summary: "Gym", start: "2027-01-16T01:00:00Z", end: "2027-01-16T02:00:00Z", ...day }]);
  const d = deps({ mac }) as { accounts: { listEvents: () => Promise<unknown> } };
  d.accounts.listEvents = async () => list;
  const c = await ownerCalendar(d as never)("2027-01-15T00:00:00Z", "2027-01-17T00:00:00Z");
  const busy = describeCalendar(c, "free-busy");
  expect(busy.split("\n")).toEqual([
    "2027-01-15T03:30:00.000Z – 2027-01-15T04:30:00.000Z: busy",
    "2027-01-15T14:00:00.000Z – 2027-01-15T15:00:00.000Z: busy",
    "2027-01-16T01:00:00Z – 2027-01-16T02:00:00Z: busy",
  ]);
  for (const text of [busy, describeCalendar(c, "details")]) expect(text).not.toMatch(/[+-]\d{2}:\d{2}/);
});
