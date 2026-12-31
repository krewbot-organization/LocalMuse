// A CalDAV account's calendars are read a few at a time, kept in order, and one that fails fails the whole read.
import { afterAll, beforeEach, expect, spyOn, test } from "bun:test";
import { DAVClient } from "tsdav";
import { CalDavCalendar } from "../../src/mail/caldav-calendar.ts";

const names = ["a", "b", "c", "d", "e", "f"];
let running = 0;
let most = 0;
let broken: string | undefined;
const event = (name: string) =>
  `BEGIN:VCALENDAR\r\nVERSION:2.0\r\nBEGIN:VEVENT\r\nUID:${name}\r\nDTSTART:20261109T140000Z\r\nDTEND:20261109T150000Z\r\nSUMMARY:${name}\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n`;
const spies = [
  spyOn(DAVClient.prototype, "login").mockImplementation(async () => {}),
  spyOn(DAVClient.prototype, "fetchCalendars").mockImplementation(async () => names.map((n) => ({ url: `https://dav.test/${n}/` }))),
  spyOn(DAVClient.prototype, "fetchCalendarObjects").mockImplementation(async ({ calendar }) => {
    const name = new URL(calendar.url).pathname.split("/")[1]!;
    most = Math.max(most, ++running);
    // The first ones answer last.
    await Bun.sleep(60 - 10 * names.indexOf(name));
    running--;
    if (name === broken) throw new Error("503");
    return [{ url: `${calendar.url}1.ics`, data: event(name), etag: name }];
  }),
];
afterAll(() => spies.forEach((s) => s.mockRestore()));
beforeEach(() => {
  most = 0;
  broken = undefined;
});
const calendar = new CalDavCalendar({ serverUrl: "https://dav.test", username: "me", password: "x", email: "me@example.com" });
const list = () => calendar.listEvents({ from: "2026-11-09T00:00:00Z", to: "2026-11-10T00:00:00Z" });

test("every calendar's events, in the calendars' order, four calendars at a time", async () => {
  expect((await list()).map((e) => e.summary)).toEqual(names);
  expect(most).toBe(4);
});

test("one calendar that can't be read fails the read, rather than looking empty", async () => {
  broken = "e";
  await expect(list()).rejects.toThrow("503");
});
