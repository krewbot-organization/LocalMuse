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

function setUp(events: CalendarEvent[], changed: ChangedEvent[] = [], threads: string[] | undefined = []) {
  const api = {
    list: () => [{ id: "1", email: "me@example.com", status: "ok" }],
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
    openItems: () => [{ id: "item-1", dueDate: "2026-11-10" }, { id: "item-2", dueDate: "2026-11-12" }, { id: "item-3" }] as never,
    meant: (id) => ({ T1: "item-1", T2: "item-2", T3: "item-3" })[id] ?? id,
    timeZone: () => "America/New_York",
  });
  const end = news.begin(RUN, { events: changed, threads: threads && new Set(threads), since: SINCE });
  const post = async (ref: string, affects?: string, turnId = RUN) => {
    const source = await sources.check(ref, turnId);
    if (typeof source === "string") throw new Error(source);
    return (await news.refusal(turnId, source, affects)) ?? "posted";
  };
  return { post, end, links, sources };
}

test("an event as it is in the calendar isn't posted; one that moved, was cancelled or is an invitation is", async () => {
  const [market, dentist, call, own, invite, notes] = [
    event("market", "15:00"),
    event("dentist", "16:00"),
    event("call", "17:00", { status: "cancelled" }),
    event("own", "18:00", { organizer: "me@example.com", organizerIsSelf: true }),
    event("invite", "19:00", { organizer: "anna@acme.com" }),
    event("notes", "20:00"),
  ];
  const { post, end } = setUp(
    [market, dentist, call, own, invite, notes],
    [
      { ...dentist, change: "moved" },
      { ...call, change: "cancelled" },
      { ...own, change: "new" },
      { ...invite, change: "new" },
      notes, // something else in it changed
    ],
  );
  for (const e of [market, own, notes]) expect(await post(`cal:${e.id}`), e.summary).toContain("The calendar shows this already");
  for (const e of [dentist, call, invite]) expect(await post(`cal:${e.id}`), e.summary).toBe("posted");
  // Asked for in a chat, anything goes.
  expect(await post(`cal:${market.id}`, undefined, "chat turn")).toBe("posted");
  expect(end()).toBe(3);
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
        item("invite", { created: after, updated: after, organizer: { email: "anna@acme.com" } }),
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
