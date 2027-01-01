// A check-in's post about an event must tell something the calendar doesn't (checkin/calendar-news.ts).
import { expect, test } from "bun:test";
import { CalendarNews } from "../../src/checkin/calendar-news.ts";
import { AppLinkLog } from "../../src/feed/app-links.ts";
import { CheckedFeedSources } from "../../src/feed/sources.ts";
import { AccountApiError, type CalendarEvent, type ChangedEvent } from "../../src/mail/types.ts";

const RUN = "check-in 1";
const SINCE = Date.parse("2026-11-10T07:00:00Z");
const BASE = "https://dav.example/me/work/";
const event = (id: string, start: string, more: Partial<CalendarEvent> = {}): CalendarEvent => ({
  id: `${BASE}${id}.ics`,
  summary: id,
  start: `2026-11-10T${start}:00Z`,
  end: `2026-11-10T${start.slice(0, 2)}:59:00Z`,
  allDay: false,
  attendees: [],
  status: "confirmed",
  ...more,
});

const ACCOUNT = { id: "1", email: "me@example.com", status: "ok" } as never;
const ME = { attendees: [{ email: "me@example.com", self: true }] };
const items: Array<{ id: string; dueDate?: string }> = [];

function setUp(events: CalendarEvent[], changed: ChangedEvent[] = [], threads: string[] = [], listed = events) {
  items.splice(0, items.length, { id: "item-1", dueDate: "2026-11-10" }, { id: "item-2", dueDate: "2026-11-12" }, { id: "item-3" });
  const api = {
    list: () => [ACCOUNT],
    getEvent: async (_a: string, id: string) => {
      const e = events.find((x) => x.id === id);
      if (!e) throw new AccountApiError(404, "No such event");
      return e;
    },
    listEvents: async () => events,
    threadInfo: async (_a: string, id: string) => ({ from: "Anna <anna@acme.com>", subject: "s", threadId: id }),
  } as never;
  const links = new AppLinkLog();
  const sources = new CheckedFeedSources(api, api, { found: () => undefined } as never, links);
  const news = new CalendarNews({
    look: (ref, turnId) => sources.check(ref, turnId),
    appLink: (turnId, url) => links.found(turnId, url),
    events: async () => listed,
    now: () => Date.parse("2026-11-10T08:00:00Z"),
    openItems: () => [...items] as never,
    meant: (id) => ({ T1: "item-1", T2: "item-2", T3: "item-3" })[id] ?? id,
    timeZone: () => "America/New_York",
  });
  const end = news.begin(RUN, { events: changed.map((e) => ({ ...e, account: ACCOUNT })), threads: new Set(threads), since: SINCE });
  const post = async (ref: string, affects?: string, turnId = RUN) => {
    const source = await sources.check(ref, turnId);
    if (typeof source === "string") throw new Error(source);
    return (await news.refusal(turnId, source, affects)) ?? "posted";
  };
  return { post, end, links, sources, news };
}

test("an event as it is in the calendar isn't posted; one that moved, was cancelled or is an invitation is", async () => {
  const [market, dentist, call, own, invite, notes, colleague] = [
    event("market", "15:00"),
    event("dentist", "16:00"),
    event("call", "17:00", { status: "cancelled" }),
    event("own", "18:00", { organizer: "me@example.com", organizerIsSelf: true }),
    event("invite", "19:00", { organizer: "anna@acme.com", ...ME }),
    event("notes", "20:00"),
    event("colleague", "20:00", { organizer: "anna@acme.com" }), // in a shared calendar
  ];
  const { post, end } = setUp(
    [market, dentist, call, own, invite, notes, colleague],
    [
      { ...dentist, change: "moved" },
      { ...call, change: "cancelled" },
      { ...own, change: "new" },
      { ...invite, change: "new" },
      { ...colleague, change: "new" },
      notes, // something else in it changed
    ],
  );
  for (const e of [market, own, notes, colleague])
    expect(await post(`cal:${e.id}`), e.summary).toContain("The calendar shows this already");
  for (const e of [dentist, call, invite]) expect(await post(`cal:${e.id}`), e.summary).toBe("posted");
  // Asked for in a chat, anything goes.
  expect(await post(`cal:${market.id}`, undefined, "chat turn")).toBe("posted");
  expect(end()).toBe(4);
});

test("one that didn't change, for what it affects: checked, not taken on trust", async () => {
  const events = [
    event("market", "15:00"),
    event("call", "15:30"),
    event("late", "20:00"),
    event("birthday", "00:00", { start: "2026-11-10", end: "2026-11-11", allDay: true }),
  ];
  const { post } = setUp(events, [], ["gmail:new"]);
  const ref = `cal:${events[0]!.id}`;
  const affects = async (x: string) => (await post(ref, x)) === "posted";
  expect(await affects(`cal:${events[1]!.id}`)).toBe(true);
  expect(await affects("cal:call")).toBe(true); // its short id
  expect(await affects(`cal:${events[2]!.id}`)).toBe(false);
  expect(await affects(`cal:${events[3]!.id}`)).toBe(false);
  expect(await affects(ref)).toBe(false);
  expect(await affects("cal:market")).toBe(false); // itself, by its short id
  expect(await affects("gmail:new")).toBe(true);
  expect(await affects("gmail:old")).toBe(false);
  expect(await affects("T1")).toBe(true);
  expect(await affects("[T1]")).toBe(true);
  for (const x of ["T2", "T3", "T9", "the weather"]) expect(await affects(x), x).toBe(false);
});

test("an app's calendar: by when the app says it was made and changed; not said, it isn't news", async () => {
  const { post, links } = setUp([]);
  const google = { slug: "googlecalendar", name: "Google Calendar", toolkit: "googlecalendar" };
  const url = (id: string) => `https://www.google.com/calendar/event?eid=${id}`;
  const item = (id: string, more: object) => ({
    ...{ display_url: url(id), start: { dateTime: "2026-11-10T10:00:00-05:00" }, end: { dateTime: "2026-11-10T11:00:00-05:00" } },
    ...more,
  });
  const [before, after] = ["2026-11-01T10:00:00Z", "2026-11-10T09:00:00Z"];
  links.record(
    RUN,
    google,
    JSON.stringify({
      items: [
        item("same", { created: before, updated: before, organizer: { self: true } }),
        item("moved", { created: before, updated: after, organizer: { self: true } }),
        item("own", { created: after, updated: after, organizer: { self: true } }),
        item("invite", { created: after, updated: after, organizer: { email: "anna@acme.com" }, attendees: [{ self: true }] }),
        item("unsaid", {}),
      ],
    }),
  );
  links.record(
    RUN,
    { slug: "gmail", name: "Gmail", toolkit: "gmail" },
    JSON.stringify({
      messages: [{ threadId: "new1", messageTimestamp: after }, { threadId: "old1", messageTimestamp: before }, { threadId: "x1" }],
    }),
  );
  for (const id of ["moved", "invite"]) expect(await post(`app:${url(id)}`), id).toBe("posted");
  for (const id of ["same", "own", "unsaid"]) expect(await post(`app:${url(id)}`), id).not.toBe("posted");
  const mail = (id: string) => `app:https://mail.google.com/mail/#all/${id}`;
  expect(await post(`app:${url("same")}`, mail("new1"))).toBe("posted");
  for (const id of ["old1", "x1"]) expect(await post(`app:${url("same")}`, mail(id)), id).not.toBe("posted");
  expect(await post(`app:${url("same")}`, `app:${url("moved")}`)).toBe("posted"); // at the same time
  expect(await post(mail("x1"))).toBe("posted"); // not an event
});

test("a shortened event id is the one event it fits; with two it's refused", async () => {
  const twin = { ...event("ev0110", "15:00"), id: "https://dav.example/me/home/ev0110.ics" };
  const { sources } = setUp([event("ev0122", "15:00"), event("ev0110", "15:00"), twin]);
  for (const id of ["ev0122", "ev0122.ics"])
    expect(await sources.check(`cal:${id}`, RUN)).toMatchObject({ sourceRef: `cal:${BASE}ev0122.ics`, key: `cal:${BASE}ev0122.ics` });
  for (const id of ["ev0110", "ev01", "0122"]) expect(await sources.check(`cal:${id}`, RUN), id).toContain("no calendar event");
});

test("a deleted event is posted from what the check-in was told; only in that check-in", async () => {
  const call = { ...event("call", "17:00", { status: "cancelled" }), change: "cancelled" as const };
  const { news } = setUp([], [call, { ...event("lunch", "12:00"), change: "moved" }]);
  for (const ref of [`cal:${call.id}`, "cal:call"]) expect(news.gone(RUN, ref), ref).toMatchObject({ sourceRef: `cal:${call.id}` });
  for (const ref of ["cal:lunch", "cal:other", "gmail:call"]) expect(news.gone(RUN, ref), ref).toBeUndefined();
  expect(news.gone("chat turn", "cal:call")).toBeUndefined();
});

test("a series counts at its times near the other, all-day events by the person's day, one without a time zone where they are", async () => {
  const yoga = event("yoga", "12:00", { start: "2026-09-01T12:00:00Z", end: "2026-09-01T13:00:00Z", recurring: true });
  const today = { ...yoga, start: "2026-11-10T12:00:00Z", end: "2026-11-10T13:00:00Z" };
  const later = { ...yoga, start: "2027-02-02T12:00:00Z", end: "2027-02-02T13:00:00Z" };
  const dentist = event("dentist", "13:00");
  const day = event("trip", "00:00", { start: "2026-11-10", end: "2026-11-11", allDay: true });
  const floating = event("run", "15:00", { wall: { start: "2026-11-10T15:00:00", end: "2026-11-10T16:00:00" } });
  const school = event("school", "20:30");
  const all = [yoga, dentist, day, floating, school];
  const { post } = setUp(all, [], [], [today, later, dentist, day, floating, school]);
  items.push({ id: "item-9", dueDate: "2026-11-09" });
  const ok = async (a: CalendarEvent, x: string) => (await post(`cal:${a.id}`, x)) === "posted";
  for (const x of [`cal:${yoga.id}`, "cal:yoga"]) expect(await ok(dentist, x), x).toBe(true);
  expect(await ok(yoga, "T1")).toBe(true);
  expect(await ok(yoga, "T2")).toBe(false);
  expect(await ok(day, "T1")).toBe(true);
  expect(await ok(floating, `cal:${school.id}`)).toBe(true); // 15:00 and 15:30 in New York
  expect(await ok(floating, `cal:${dentist.id}`)).toBe(false);
});

test("what doesn't count as affected: a copy, a cancelled event, an item the check-in added, what's due the day before", async () => {
  const market = event("market", "15:00");
  const copy = { ...market, id: "https://dav.example/me/home/copy.ics" };
  const off = event("off", "15:00", { status: "cancelled" });
  const day = event("trip", "00:00", { start: "2026-11-10", end: "2026-11-11", allDay: true });
  const { post } = setUp([market, copy, off, day]);
  items.push({ id: "item-9", dueDate: "2026-11-10" }); // after it began
  for (const x of [`cal:${copy.id}`, `cal:${off.id}`, "item-9"]) expect(await post(`cal:${market.id}`, x), x).not.toBe("posted");
  const second = setUp([day]);
  expect(await second.post(`cal:${day.id}`, "T2")).not.toBe("posted");
});

test("an app's calendar: times it can't read, a shorter second answer, whose event it is, a thread's newest mail", async () => {
  const { post, links } = setUp([]);
  const outlook = { slug: "outlook", name: "Outlook", toolkit: "outlook" };
  const [before, after] = ["2026-11-01T10:00:00Z", "2026-11-10T09:00:00Z"];
  const url = (id: string) => `https://outlook.office365.com/owa/?itemid=${id}&path=/calendar/item`;
  const at = { dateTime: "2026-11-10T10:00:00.0000000", timeZone: "Eastern Standard Time" };
  const item = (id: string, created: string, more = {}) => ({
    ...{ webLink: url(id), subject: id, start: at, end: at, createdDateTime: created, lastModifiedDateTime: created },
    ...{ organizer: { emailAddress: { address: "x@example.com" } } },
    ...more,
  });
  const value = [item("old", before), item("mine", after), item("asked", after, { isOrganizer: false })];
  links.record(RUN, outlook, JSON.stringify({ value }));
  for (const id of ["old", "mine"]) expect(await post(`app:${url(id)}`), id).not.toBe("posted");
  expect(await post(`app:${url("asked")}`)).toBe("posted");
  links.record(
    RUN,
    outlook,
    JSON.stringify({
      value: [
        { webLink: url("asked"), subject: "asked" },
        { webLink: url("bare"), subject: "b" },
      ],
    }),
  );
  expect(await post(`app:${url("asked")}`)).toBe("posted");
  expect(await post(`app:${url("bare")}`)).not.toBe("posted");

  // The short answer first, then the full one with times that can't be read.
  links.record(RUN, outlook, JSON.stringify({ value: [{ webLink: url("later"), subject: "later" }] }));
  links.record(RUN, outlook, JSON.stringify({ value: [item("later", after, { isOrganizer: false })] }));
  expect(await post(`app:${url("later")}`)).toBe("posted");

  const gmail = { slug: "gmail", name: "Gmail", toolkit: "gmail" };
  links.record(RUN, gmail, JSON.stringify({ messages: [after, before].map((t) => ({ threadId: "t1", messageTimestamp: t })) }));
  expect(links.found(RUN, "https://mail.google.com/mail/#all/t1")?.at).toBe(Date.parse(after));
});

test("what a new or moved event overlaps is named: once for a pair, and nothing that takes no time", async () => {
  const at = (id: string, start: string, end: string, more: Partial<CalendarEvent> = {}) => ({
    ...event(id, start, more),
    end: `2026-11-10T${end}:00Z`,
  });
  const dinner = at("dinner", "19:00", "21:00");
  const school = at("school", "18:00", "19:30");
  const others = [
    at("touches", "21:00", "22:00"),
    at("free", "19:00", "20:00", { free: true }),
    at("declined", "19:00", "20:00", { attendees: [{ email: "me@example.com", self: true, responseStatus: "declined" }] }),
    at("off", "19:00", "20:00", { status: "cancelled" }),
    { ...dinner, id: "https://dav.example/me/home/copy.ics" },
    event("trip", "00:00", { start: "2026-11-10", end: "2026-11-11", allDay: true }),
  ];
  const { news, post } = setUp([dinner, school, ...others]);
  const names = (e: ChangedEvent) => (e.overlaps ?? []).map((o) => o.summary);
  const find = async (...changed: ChangedEvent[]) => {
    await news.findOverlaps(changed, [ACCOUNT]);
    return changed.map(names);
  };
  expect(await find({ ...dinner, change: "new" })).toEqual([["school"]]);
  expect(await find({ ...dinner, change: "moved" }, { ...school, change: "new" })).toEqual([["school"], []]);
  // Neither new nor moved, cancelled, or taking no time itself.
  expect(await find(dinner, { ...dinner, change: "cancelled", status: "cancelled" }, { ...dinner, change: "new", free: true })).toEqual([
    [],
    [],
    [],
  ]);
  // Only its place changed: the pair was named before.
  expect(await find({ ...dinner, change: "moved", was: dinner })).toEqual([[]]);
  // It was off, and is on again.
  expect((await find({ ...dinner, change: "moved", was: { ...dinner, status: "cancelled" } }))[0]).not.toEqual([]);
  // The person's own new event is news when it overlaps.
  expect(await post(`cal:${dinner.id}`)).not.toBe("posted");
  const own: ChangedEvent = { ...dinner, change: "new" };
  await news.findOverlaps([own], [ACCOUNT]);
  expect(await setUp([dinner, school], [own]).post(`cal:${dinner.id}`)).toBe("posted");
});
