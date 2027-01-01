// The week ahead (feed/week-ahead.ts): what's special in it, in the server's words, and nothing for a quiet week.
import { expect, test } from "bun:test";
import { openDatabase } from "../../src/db/database.ts";
import { Feed } from "../../src/feed/feed.ts";
import { WeekAhead, weekAhead } from "../../src/feed/week-ahead.ts";
import type { CalendarEvent } from "../../src/mail/types.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";

const TZ = "America/New_York";
const MONDAY = "2027-01-04";
let n = 0;
/** Day of January, from, to. */
const ev = (summary: string, day: number, from: string, to: string, more: Partial<CalendarEvent> = {}): CalendarEvent => {
  const at = (t: string) => new Date(localToInstant(`2027-01-${String(day).padStart(2, "0")}T${t}`, TZ)).toISOString();
  return { id: `e${n++}`, summary, start: at(from), end: at(to), allDay: false, attendees: [], status: "confirmed", ...more };
};
const ASKED = { organizer: "anna@example.com", attendees: [{ email: "me@example.com", self: true, responseStatus: "needs-action" }] };
const say = (events: CalendarEvent[], items: Array<{ title: string; dueDate?: string }> = []) =>
  weekAhead(events, items as never, MONDAY, TZ);

test("a full week: clashes, answers owed, what's due, taken evenings", () => {
  const body = say(
    [
      ev("Team standup", 4, "09:00", "09:15"),
      ev("Gym", 4, "18:00", "19:00"),
      ev("Dinner with Marco", 6, "19:00", "21:00"),
      ev("Parents' evening", 6, "18:00", "19:30"),
      ev("Anna's birthday dinner", 8, "19:00", "22:00", ASKED),
    ],
    [{ title: "Pay the rent", dueDate: "2027-01-05" }, { title: "Renew passport", dueDate: "2027-01-12" }, { title: "Someday" }],
  );
  expect(body).toBe(
    "Wednesday: “Parents' evening” and “Dinner with Marco” overlap.\nStill to answer: “Anna's birthday dinner” (Friday).\nDue: “Pay the rent” (Tuesday).\nEvenings taken: Monday, Wednesday, Friday.",
  );
  expect(body!.length).toBeLessThanOrEqual(300);
});

test("an ordinary or empty week says nothing", () => {
  expect(say([])).toBeUndefined();
  expect(say([ev("Team standup", 4, "09:00", "09:15"), ev("Gym", 4, "18:00", "19:00"), ev("Lunch", 5, "12:30", "13:30")])).toBeUndefined();
});

test("left out: next to each other, the same event twice, free, declined, all day, and other weeks", () => {
  const dinner = ev("Dinner", 6, "19:00", "21:00");
  expect(
    say([
      dinner,
      { ...dinner, id: "copy" },
      ev("Film", 6, "21:00", "23:00"),
      ev("Hold", 6, "19:00", "20:00", { free: true }),
      ev("Party", 6, "19:00", "20:00", { attendees: [{ email: "me@example.com", self: true, responseStatus: "declined" }] }),
      ev("Trip", 6, "00:00", "23:00", { allDay: true, start: "2027-01-06", end: "2027-01-07" }),
      ev("Last Sunday", 3, "19:00", "21:00", ASKED),
      ev("Next Monday", 11, "19:00", "21:00", ASKED),
    ]),
  ).toBeUndefined();
});

test("many of a kind are counted, not all named", () => {
  const asked = ["A", "B", "C", "D"].map((x, i) => ev(x, 4 + i, "10:00", "11:00", ASKED));
  expect(say(asked)).toBe("Still to answer: “A” (Monday), “B” (Tuesday) and 2 more.");
  expect(say([4, 5, 6, 7, 8, 9, 10].map((d) => ev(`x${d}`, d, "19:00", "20:00")))).toBe("Every evening is taken.");
});

function setUp() {
  const s = { now: localToInstant("2027-01-03T15:10", TZ), on: true, fails: false, postFails: false, posts: [] as string[] };
  const week = new WeekAhead({
    db: openDatabase(":memory:"),
    enabled: () => s.on,
    timeZone: () => TZ,
    now: () => s.now,
    accounts: () => [{ id: "a" }, { id: "b" }] as never,
    events: async (id) => {
      if (id === "b" && s.fails) throw new Error("down");
      return id === "a" ? [ev("Answer me", 6, "10:00", "11:00", ASKED)] : [];
    },
    openItems: () => [],
    post: (input, source) => {
      if (s.postFails) throw new Error("disk");
      s.posts.push(`${source.sourceRef} ${input.title}: ${input.body}`);
    },
  });
  return { s, week };
}

test("once, on Sunday from 15:00; a calendar that can't be read is tried again", async () => {
  const { s, week } = setUp();
  const at = async (t: string) => {
    s.now = localToInstant(t, TZ);
    await week.tick();
    return s.posts.length;
  };
  expect(await at("2027-01-02T15:10")).toBe(0);
  expect(await at("2027-01-03T14:59")).toBe(0);
  s.on = false;
  expect(await at("2027-01-03T15:10")).toBe(0);
  s.on = true;
  s.fails = true;
  expect(await at("2027-01-03T15:10")).toBe(0);
  s.fails = false;
  expect(await at("2027-01-03T15:39")).toBe(0); // not every minute
  expect(await at("2027-01-03T17:10")).toBe(1);
  expect(await at("2027-01-03T19:10")).toBe(1);
  expect(s.posts).toEqual(["cal:week-2027-01-04 Your week ahead: Still to answer: “Answer me” (Wednesday)."]);
});

test("a post that fails is tried again; when it's due is known for waking up", async () => {
  const { s, week } = setUp();
  const sunday = (day: string) => localToInstant(`${day}T15:00`, TZ);
  s.now = localToInstant("2026-12-30T09:00", TZ);
  expect(week.nextAt()).toBe(sunday("2027-01-03"));
  s.now = localToInstant("2027-01-03T09:00", TZ);
  expect(week.nextAt()).toBe(sunday("2027-01-03"));
  s.now = localToInstant("2027-01-03T15:10", TZ);
  expect(week.nextAt()).toBe(s.now);
  s.postFails = true;
  await week.tick();
  expect(week.nextAt()).toBe(s.now + 30 * 60_000);
  s.now += 30 * 60_000;
  s.postFails = false;
  await week.tick();
  expect(s.posts).toHaveLength(1);
  expect(week.nextAt()).toBe(sunday("2027-01-10"));
  s.on = false;
  expect(week.nextAt()).toBeUndefined();
  // It isn't tried into the night.
  s.on = s.fails = true;
  s.now = localToInstant("2027-01-10T20:45", TZ);
  await week.tick();
  expect(week.nextAt()).toBe(sunday("2027-01-17"));
  s.fails = false;
  s.now = localToInstant("2027-01-10T21:15", TZ);
  await week.tick();
  expect(s.posts).toHaveLength(1);
});

test("a series is named once: one answer covers it, and so does one clash", () => {
  const days = [4, 5, 6, 7, 8];
  const standup = days.map((d) => ev("Standup", d, "09:00", "09:30", { ...ASKED, id: "standup", recurring: true }));
  expect(say([...standup, ev("Lunch with Ben", 7, "12:00", "13:00", ASKED)])).toBe(
    "Still to answer: “Standup” (Monday) and “Lunch with Ben” (Thursday).",
  );
  const daily = days.flatMap((d) => [ev("A", d, "09:00", "10:00"), ev("B", d, "09:30", "10:30")]);
  const more = ["C", "D", "E"].map((x, i) => [ev(x, 4 + i, "14:00", "15:00"), ev(`${x}2`, 4 + i, "14:30", "15:30")]).flat();
  expect(say(daily)).toBe("Monday: “A” and “B” overlap.");
  expect(say([...daily, ...more])).toBe("Monday: “A” and “B” overlap. Monday: “C” and “C2” overlap. 2 more overlaps.");
});

test("one that began before Monday counts from Monday on; of two copies, the one to answer counts", () => {
  const fair = { ...ev("Fair", 3, "18:00", "19:00"), end: ev("", 5, "00:00", "17:00").end };
  expect(say([fair, ev("Dentist", 4, "10:00", "11:00")])).toBe("Monday: “Fair” and “Dentist” overlap.");
  const dinner = ev("Dinner", 6, "19:00", "21:00");
  expect(say([dinner, { ...dinner, ...ASKED, id: "asked" }])).toBe("Still to answer: “Dinner” (Wednesday).");
});

test("the fullest week with long names still fits whole into a post", () => {
  const long = (x: string) => `${x} ${"a very long title ".repeat(5)}`;
  const at = (x: string, d: number) => [ev(long(x), d, "18:00", "20:00", ASKED), ev(long(`${x}2`), d, "19:00", "21:00", ASKED)];
  const body = say(
    ["A", "B", "C", "D"].flatMap((x, i) => at(x, 6 + i)),
    [1, 2, 3, 4].map((i) => ({ title: long(`T${i}`), dueDate: "2027-01-06" })),
  )!;
  const feed = new Feed(
    openDatabase(":memory:"),
    { publish: () => undefined } as never,
    { openBySource: () => undefined, noticedThread: () => false } as never,
    {} as never,
  );
  const r = feed.post({ title: "t", body, lines: true }, { sourceType: "calendar", sourceRef: "cal:week-x" }, "p");
  expect(typeof r === "string" ? r : r.post.body).toBe(body);
  expect(body.split("\n")).toHaveLength(4);
});
