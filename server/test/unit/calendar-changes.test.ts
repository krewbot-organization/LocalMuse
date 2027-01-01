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
  expect(r.events.find((e) => e.summary === "Dentist")!.was).toEqual({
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

test("a cursor from before: changes are told, but not what kind, and the next look knows", async () => {
  data["/a.ics"] = ics("Dentist", START + DAY);
  const r = await look(JSON.stringify({ v: 1, etags: { "/a.ics": "old" } }));
  expect(short(r)).toEqual(["- Dentist"]);
  data["/a.ics"] = ics("Dentist", START + 2 * DAY);
  expect(short(await look(r.syncToken))).toEqual(["moved Dentist"]);
});
