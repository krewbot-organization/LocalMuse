// What a calendar says changed since the last look (caldav-calendar.ts): with how it was, and without the events that
// only left the 90 days it looks at, or came into them.
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { CalDavCalendar } from "../../src/mail/caldav-calendar.ts";

const DAY = 86_400_000;
const START = Date.parse("2026-11-09T12:00:00Z");
const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]|\.\d+/g, "");
const ics = (name: string, start: number, more = "") =>
  `BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:${name}\r\nSUMMARY:${name}\r\nDTSTART:${stamp(start)}\r\nDTEND:${stamp(start + 3600_000)}\r\n${more}END:VEVENT\r\nEND:VCALENDAR\r\n`;

let data: Record<string, string>;
let cal: CalDavCalendar;
beforeEach(() => {
  setSystemTime(new Date(START));
  data = {};
  cal = new CalDavCalendar({ serverUrl: "https://dav.example", username: "u", password: "p", email: "me@example.com" });
  Object.assign(cal, {
    client: async () => ({}),
    selves: async () => new Set(["me@example.com"]),
    // What a server answers for a time range: the events with a time in it.
    objects: async (_c: unknown, from: string, to: string) =>
      Object.entries(data)
        .filter(([, d]) => {
          if (!d.includes("DTSTART")) return true;
          const at = Date.parse(
            /DTSTART:(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)/
              .exec(d)!
              .slice(1, 6)
              .join("-")
              .replace(/-(\d\d)-(\d\d)$/, "T$1:$2Z"),
          );
          const until = /COUNT=(\d+)/.exec(d);
          const last = d.includes("RRULE") ? at + (until ? Number(until[1]) - 1 : 1000) * 7 * DAY : at;
          return last + 3600_000 > Date.parse(from) && at < Date.parse(to);
        })
        .map(([url, d]) => ({ url, data: d, etag: String(Bun.hash(d)) })),
    byUrl: async (_c: unknown, urls: string[]) =>
      new Map(urls.filter((u) => data[u]).map((u) => [u, { url: u, data: data[u], etag: String(Bun.hash(data[u]!)) }])),
  });
});
afterEach(() => void setSystemTime());

const look = async (token?: string) => {
  const r = await cal.calendarChanges(token);
  if (r === "expired") throw new Error("expired");
  return r;
};
const short = (r: Awaited<ReturnType<typeof look>>) => r.events.map((e) => `${e.change ?? "-"} ${e.summary}`).sort();

test("moved, another place, new, cancelled, and a change that's none of these", async () => {
  const at = START + DAY;
  Object.assign(data, {
    "/a.ics": ics("Dentist", at),
    "/b.ics": ics("Lunch", at, "LOCATION:Nora's\r\n"),
    "/c.ics": ics("Call", at),
    "/d.ics": ics("Run", at),
  });
  const first = await look();
  expect(first.events).toEqual([]);
  data["/a.ics"] = ics("Dentist", at + DAY);
  data["/b.ics"] = ics("Lunch", at, "LOCATION:Olive\r\n");
  data["/d.ics"] = ics("Run", at, "DESCRIPTION:shoes\r\n");
  data["/e.ics"] = ics("Market", at);
  delete data["/c.ics"];
  const r = await look(first.syncToken);
  expect(short(r)).toEqual(["- Run", "cancelled Call", "moved Dentist", "moved Lunch", "new Market"]);
  expect(r.events.find((e) => e.summary === "Dentist")!.was).toMatchObject({
    start: new Date(at).toISOString(),
    end: new Date(at + 3600_000).toISOString(),
  });
  expect(r.events.find((e) => e.summary === "Lunch")!.was!.location).toBe("Nora's");
  expect((await look(r.syncToken)).events).toEqual([]);
});

test("an event that's over isn't cancelled, and one that comes within 90 days isn't new", async () => {
  Object.assign(data, {
    "/past.ics": ics("Past", START - 3600_000 * 2),
    "/far.ics": ics("Far", START + 91 * DAY),
    "/ends.ics": ics("Last lesson", START - 7 * DAY, "RRULE:FREQ=WEEKLY;COUNT=2\r\n"),
    "/weekly.ics": ics("Yoga", START - 70 * DAY, "RRULE:FREQ=WEEKLY\r\n"),
  });
  const first = await look();
  setSystemTime(new Date(START + 2 * DAY));
  const second = await look(first.syncToken);
  expect(second.events).toEqual([]);
  delete data["/weekly.ics"]; // a series that goes on, taken out
  expect(short(await look(second.syncToken))).toEqual(["cancelled Yoga"]);
});

test("a cursor from before: changes are told, without how it was, and the next look knows", async () => {
  data["/a.ics"] = ics("Dentist", START + DAY);
  const r = await look(JSON.stringify({ v: 1, etags: { "/a.ics": "old" } }));
  expect(short(r)).toEqual(["moved Dentist"]); // it may be that
  data["/a.ics"] = ics("Dentist", START + 2 * DAY);
  expect(short(await look(r.syncToken))).toEqual(["moved Dentist"]);
});

const ASKED = "ORGANIZER:mailto:anna@acme.com\r\nATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.com\r\n";

test("one that can't be read doesn't stop the others, and nothing of it is told", async () => {
  data["/bad.ics"] = ics("Bad", START + DAY, "Therapy with Dr Rossi\r\n");
  data["/none.ics"] = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nUID:x\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  data["/a.ics"] = ics("Dentist", START + DAY);
  const first = await look();
  data["/a.ics"] = ics("Dentist", START + 2 * DAY);
  const r = await look(first.syncToken);
  expect(short(r)).toEqual(["moved Dentist"]);
  expect(r.syncToken).not.toContain("Rossi");
});

test("an invitation far ahead is told when it comes within 90 days, once; an answered one isn't", async () => {
  const first = await look();
  data["/far.ics"] = ics("Wedding", START + 95 * DAY, ASKED);
  data["/yes.ics"] = ics("Said yes", START + 95 * DAY, ASKED.replace("NEEDS-ACTION", "ACCEPTED"));
  const second = await look(first.syncToken);
  expect(second.events).toEqual([]);
  setSystemTime(new Date(START + 6 * DAY));
  const third = await look(second.syncToken);
  expect(short(third)).toEqual(["new Wedding"]);
  expect((await look(third.syncToken)).events).toEqual([]);
});

test("moved beyond the 90 days is moved, not cancelled; over and deleted afterwards is nothing", async () => {
  data["/a.ics"] = ics("Dentist", START + 5 * DAY);
  data["/b.ics"] = ics("Lunch", START + 3600_000);
  const first = await look();
  data["/a.ics"] = ics("Dentist", START + 120 * DAY);
  setSystemTime(new Date(START + DAY));
  delete data["/b.ics"];
  const r = await look(first.syncToken);
  expect(short(r)).toEqual(["moved Dentist"]);
  expect(r.events[0]!.start).toBe(new Date(START + 120 * DAY).toISOString());
});

test("a cursor from before: what's only over isn't cancelled, and an invitation is told", async () => {
  data["/over.ics"] = ics("Over", START - 2 * DAY);
  data["/new.ics"] = ics("Dinner", START + DAY, ASKED);
  const r = await look(JSON.stringify({ v: 1, etags: { "/over.ics": String(Bun.hash(data["/over.ics"]!)) } }));
  expect(short(r)).toEqual(["new Dinner"]);
});

test("a series: one time moved, one taken out, the whole of it moved, a long one deleted", async () => {
  const WEEKLY = "RRULE:FREQ=WEEKLY\r\n";
  const from = START - 70 * DAY;
  const third = START + 21 * DAY;
  data["/y.ics"] = ics("Yoga", from, WEEKLY);
  data["/d.ics"] = ics("Pills", START - 600 * DAY, "RRULE:FREQ=DAILY\r\n");
  const first = await look();
  const single = `BEGIN:VEVENT\r\nUID:Yoga\r\nSUMMARY:Yoga\r\nRECURRENCE-ID:${stamp(third)}\r\nDTSTART:${stamp(third + 3 * 3600_000)}\r\nDTEND:${stamp(third + 4 * 3600_000)}\r\nEND:VEVENT\r\n`;
  const withSingle = (d: string) => d.replace("END:VCALENDAR", `${single}END:VCALENDAR`);
  data["/y.ics"] = withSingle(ics("Yoga", from, WEEKLY));
  const r = await look(first.syncToken);
  expect(r.events).toMatchObject([
    { change: "moved", start: new Date(third + 3 * 3600_000).toISOString(), was: { start: new Date(third).toISOString() } },
  ]);
  const gone = START + 28 * DAY;
  data["/y.ics"] = withSingle(ics("Yoga", from, `${WEEKLY}EXDATE:${stamp(gone)}\r\n`));
  const s = await look(r.syncToken);
  expect(s.events).toMatchObject([{ change: "cancelled", status: "cancelled", was: { start: new Date(gone).toISOString() } }]);
  data["/y.ics"] = ics("Yoga", from + 3600_000, WEEKLY);
  delete data["/d.ics"];
  const t = await look(s.syncToken);
  expect(short(t)).toEqual(["cancelled Pills", "moved Yoga"]);
  const yoga = t.events.find((e) => e.summary === "Yoga")!;
  // Its next time, not the first of the series.
  expect(Date.parse(yoga.start)).toBeGreaterThanOrEqual(START);
  expect(Date.parse(yoga.start) - Date.parse(yoga.was!.start)).toBe(3600_000);
});

const inSeries = (d: string, vevent: string) => d.replace("END:VCALENDAR", `BEGIN:VEVENT\r\n${vevent}END:VEVENT\r\nEND:VCALENDAR`);

test("put into another calendar it's the same event; the rest of a series taken out is cancelled", async () => {
  data["/home/a.ics"] = ics("Dentist", START + DAY);
  data["/y.ics"] = ics("Yoga", START - 32 * DAY, "RRULE:FREQ=WEEKLY\r\n"); // last four days ago
  const first = await look();
  data["/work/a.ics"] = data["/home/a.ics"]!;
  delete data["/home/a.ics"];
  const second = await look(first.syncToken);
  expect(second.events).toEqual([]);
  data["/home/a.ics"] = ics("Dentist", START + 2 * DAY);
  delete data["/work/a.ics"];
  Object.assign(cal, { objects: withoutOver });
  data["/y.ics"] = ics("Yoga", START - 32 * DAY, `RRULE:FREQ=WEEKLY;UNTIL=${stamp(START - DAY)}\r\n`);
  expect(short(await look(second.syncToken))).toEqual(["cancelled Yoga", "moved Dentist"]);
});
const withoutOver = async () =>
  Object.entries(data)
    .filter(([, d]) => !d.includes("UNTIL"))
    .map(([url, d]) => ({ url, data: d, etag: String(Bun.hash(d)) }));

test("what isn't a move: an end date for a series, one more date; what is told as it is: tentative, then confirmed", async () => {
  data["/y.ics"] = ics("Yoga", START + DAY, "RRULE:FREQ=WEEKLY\r\n");
  data["/w.ics"] = ics("Class", START + DAY, "RRULE:FREQ=WEEKLY;BYDAY=TU\r\n");
  data["/r.ics"] = ics("Talk", START + DAY);
  data["/t.ics"] = ics("Trip", START + DAY, "STATUS:TENTATIVE\r\n");
  const first = await look();
  data["/y.ics"] = ics("Yoga", START + DAY, `RRULE:FREQ=WEEKLY;UNTIL=${stamp(START + 15 * DAY)}\r\n`);
  data["/w.ics"] = ics("Class", START + DAY, "RRULE:FREQ=WEEKLY;BYDAY=TH\r\n");
  data["/r.ics"] = ics("Talk", START + DAY, `RDATE:${stamp(START + 3 * DAY)}\r\n`);
  data["/t.ics"] = ics("Trip", START + DAY, "STATUS:CONFIRMED\r\n");
  const r = await look(first.syncToken);
  expect(short(r)).toEqual(["- Talk", "- Yoga", "moved Class", "moved Trip"]);
  expect(r.events.find((e) => e.summary === "Trip")).toMatchObject({ status: "confirmed", was: { status: "tentative" } });
});

test("single times: one called off is called off in the list, one moved here from later is in it, an old series is counted through", async () => {
  const from = START - 600 * DAY;
  const at = (ms: number) => `DTSTART:${stamp(ms)}\r\nDTEND:${stamp(ms + 3600_000)}\r\n`;
  data["/s.ics"] = inSeries(
    inSeries(
      ics("Standup", from, "RRULE:FREQ=DAILY\r\n"),
      `UID:Standup\r\nSUMMARY:Standup\r\nSTATUS:CANCELLED\r\nRECURRENCE-ID:${stamp(START + DAY)}\r\n${at(START + DAY)}`,
    ),
    `UID:Standup\r\nSUMMARY:Standup\r\nRECURRENCE-ID:${stamp(START + 9 * DAY)}\r\n${at(START + DAY + 7200_000)}`,
  );
  const range = { from: new Date(START + DAY / 2).toISOString(), to: new Date(START + 1.5 * DAY).toISOString() };
  expect((await cal.listEvents(range)).map((e) => `${e.status} ${e.start}`)).toEqual([
    `cancelled ${new Date(START + DAY).toISOString()}`,
    `confirmed ${new Date(START + DAY + 7200_000).toISOString()}`,
  ]);
  const first = await look();
  data["/s.ics"] = ics("Standup", from + 3 * 3600_000, "RRULE:FREQ=DAILY\r\n");
  const r = await look(first.syncToken);
  expect(r.events).toMatchObject([
    { change: "moved", start: new Date(START + 3 * 3600_000).toISOString(), was: { start: new Date(START).toISOString() } },
  ]);
});

test("one that can't be read is left alone until it changes, and the rest is told", async () => {
  const fine = await look();
  data["/odd.ics"] = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nnot an event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  data["/a.ics"] = ics("Dentist", START + DAY);
  const first = await look(fine.syncToken);
  expect(short(first)).toEqual(["new Dentist"]);
  const second = await look(first.syncToken);
  expect(second.events).toEqual([]);
  data["/odd.ics"] = ics("Readable", START + DAY);
  expect((await look(second.syncToken)).events.map((e) => e.summary)).toEqual(["Readable"]);
});

/** What the server lists, whatever its time; the others are only found by their address. */
const only = (...urls: string[]) =>
  Object.assign(cal, {
    objects: async () =>
      Object.entries(data)
        .filter(([url]) => urls.includes(url))
        .map(([url, d]) => ({ url, data: d, etag: String(Bun.hash(d)) })),
  });

test("a series with long gaps isn't cancelled by an edit between its times; one ended today is", async () => {
  data["/b.ics"] = ics("Birthday", START - 367 * DAY, "RRULE:FREQ=YEARLY\r\n");
  data["/s.ics"] = ics("Standup", START - 100 * DAY - 3 * 3600_000, "RRULE:FREQ=DAILY\r\n");
  const first = await look();
  data["/b.ics"] = ics("Birthday", START - 367 * DAY, "RRULE:FREQ=YEARLY\r\nDESCRIPTION:cake\r\n");
  data["/s.ics"] = ics("Standup", START - 100 * DAY - 3 * 3600_000, `RRULE:FREQ=DAILY;UNTIL=${stamp(START)}\r\n`);
  only("/s.ics");
  const second = await look(first.syncToken);
  expect(short(second)).toEqual(["cancelled Standup"]);
  expect((await look(second.syncToken)).events).toEqual([]);
});

test("another day added to a series: how it was isn't made up; a moved time after the series' new end is cancelled", async () => {
  data["/y.ics"] = ics("Yoga", START + DAY, "RRULE:FREQ=WEEKLY;BYDAY=TU\r\n");
  const week5 = START + 29 * DAY;
  const at = (ms: number) => `DTSTART:${stamp(ms)}\r\nDTEND:${stamp(ms + 3600_000)}\r\n`;
  data["/w.ics"] = inSeries(
    ics("Class", START + DAY, "RRULE:FREQ=WEEKLY\r\n"),
    `UID:Class\r\nSUMMARY:Class\r\nRECURRENCE-ID:${stamp(week5)}\r\n${at(week5 + 7200_000)}`,
  );
  const first = await look();
  data["/y.ics"] = ics("Yoga", START + DAY, "RRULE:FREQ=WEEKLY;BYDAY=TU,TH\r\n");
  data["/w.ics"] = ics("Class", START + DAY, `RRULE:FREQ=WEEKLY;UNTIL=${stamp(START + 16 * DAY)}\r\n`);
  const { events } = await look(first.syncToken);
  expect(events.find((e) => e.summary === "Yoga")).toMatchObject({ change: "moved" });
  expect(events.find((e) => e.summary === "Yoga")!.was).toBeUndefined();
  expect(events.filter((e) => e.summary === "Class")).toMatchObject([
    { change: "cancelled", was: { start: new Date(week5 + 7200_000).toISOString() } },
  ]);
});

test("the same event in two calendars: taking one away, or seeing both while it's moved, is no news", async () => {
  data["/a/x.ics"] = data["/b/x.ics"] = ics("Dinner", START + DAY);
  data["/a/y.ics"] = ics("Film", START + DAY);
  const first = await look();
  delete data["/a/x.ics"];
  data["/b/y.ics"] = data["/a/y.ics"]!;
  const second = await look(first.syncToken);
  expect(second.events).toEqual([]);
  delete data["/a/y.ics"];
  const third = await look(second.syncToken);
  expect(third.events).toEqual([]);
  delete data["/b/y.ics"];
  delete data["/b/x.ics"];
  expect(short(await look(third.syncToken))).toEqual(["cancelled Dinner", "cancelled Film"]);
});

test("one that can't be read anymore and then goes is cancelled with how it last stood; one never read isn't", async () => {
  const broken = "BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nnot an event\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n";
  data["/a.ics"] = ics("Dentist", START + DAY);
  data["/b.ics"] = broken;
  const first = await look();
  data["/a.ics"] = broken;
  const second = await look(first.syncToken);
  expect(second.events).toEqual([]);
  data = {};
  const { events } = await look(second.syncToken);
  expect(events).toMatchObject([{ summary: "Dentist", change: "cancelled", was: { start: new Date(START + DAY).toISOString() } }]);
});

test("an invitation told as moved far ahead isn't new when it comes near", async () => {
  const ask = "ORGANIZER:mailto:anna@example.com\r\nATTENDEE;PARTSTAT=NEEDS-ACTION:mailto:me@example.com\r\n";
  data["/i.ics"] = ics("Party", START + DAY, ask);
  const first = await look();
  data["/i.ics"] = ics("Party", START + 120 * DAY, ask);
  let r = await look(first.syncToken);
  expect(short(r)).toEqual(["moved Party"]);
  for (const day of [10, 40, 60]) {
    setSystemTime(new Date(START + day * DAY));
    r = await look(r.syncToken);
    expect(r.events, `day ${day}`).toEqual([]);
  }
});

test("the only time of a yearly series in these months: cancelled, moved away, or the whole series earlier", async () => {
  const at = START + 10 * DAY;
  const checkup = (start: number, more = "") => ics("Checkup", start, `RRULE:FREQ=YEARLY\r\n${more}`);
  const times = (ms: number) => `DTSTART:${stamp(ms)}\r\nDTEND:${stamp(ms + 3600_000)}\r\n`;
  const old = at - 365 * DAY;
  for (const [now, told] of [
    [checkup(old, `EXDATE:${stamp(at)}\r\n`), "cancelled Checkup"],
    [inSeries(checkup(old), `UID:Checkup\r\nSUMMARY:Checkup\r\nRECURRENCE-ID:${stamp(at)}\r\n${times(at + 120 * DAY)}`), "moved Checkup"],
    [checkup(old - 20 * DAY), "moved Checkup"],
  ] as const) {
    data = { "/c.ics": checkup(old) };
    only("/c.ics");
    const first = await look();
    data["/c.ics"] = now;
    only();
    const r = await look(first.syncToken);
    expect(short(r)).toEqual([told]);
    expect(Date.parse(r.events[0]!.start)).toBeGreaterThan(START);
  }
});

test("a series changed from today on is one that moved, not one that's cancelled and a new one", async () => {
  const began = START - 100 * DAY - 3 * 3600_000;
  data["/s.ics"] = ics("Standup", began, "RRULE:FREQ=DAILY\r\n");
  const first = await look();
  data["/s.ics"] = ics("Standup", began, `RRULE:FREQ=DAILY;UNTIL=${stamp(START)}\r\n`);
  data["/s2.ics"] = ics("Standup", START + DAY - 2 * 3600_000, "RRULE:FREQ=DAILY\r\n").replace("UID:Standup", "UID:Standup2");
  const { events } = await look(first.syncToken);
  expect(events).toMatchObject([{ id: "/s2.ics", change: "moved", start: new Date(START + DAY - 2 * 3600_000).toISOString() }]);
});
