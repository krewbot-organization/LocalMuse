// The mac_* tools' times are local, in the user's time zone: their example showed an offset (-05:00), and a model copied a
// wrong one in December.
import { expect, test } from "bun:test";
import { z } from "zod";
import { macTimes, macTools } from "../../src/mcp/tools/mac.ts";
import { mailCalendarTools } from "../../src/mcp/tools/mail-calendar.ts";
import { STABLE_CORE } from "../../src/memory/instructions.ts";

test("a local time is the user's, summer or winter; one with an offset stays that instant, with the seconds older Mac apps need", () => {
  const at = (due: string, tz: string) => macTimes({ due }, tz).due;
  expect(at("2027-02-17T15:00", "Europe/Vienna")).toBe("2027-02-17T14:00:00Z");
  expect(at("2027-07-14T15:00:00", "Europe/Vienna")).toBe("2027-07-14T13:00:00Z");
  expect(at("2027-02-17", "America/New_York")).toBe("2027-02-17T05:00:00Z");
  expect(at("2027-02-17T15:00:00-05:00", "Europe/Vienna")).toBe("2027-02-17T15:00:00-05:00");
  expect(at("2027-02-17T15:00-05:00", "Europe/Vienna")).toBe("2027-02-17T15:00:00-05:00");
  expect(macTimes({ title: "2027-02-17T15:00", query: "x" }, "Europe/Vienna")).toEqual({ title: "2027-02-17T15:00", query: "x" });
});

test("an all-day event keeps its dates, whatever the time zone", () => {
  // An all-day end is the day after the last day, as the Mac's calendar takes it (checked on a real Mac: an end of
  // the 31st is a one-day event on the 30th). Passed as given.
  expect(macTimes({ start: "2027-03-30", end: "2027-03-31" }, "Asia/Tokyo")).toEqual({ start: "2027-03-30", end: "2027-03-31" });
  expect(macTimes({ start: "2027-03-30T00:00", end: "2027-03-30T23:59", allDay: true }, "Asia/Tokyo")).toMatchObject({
    start: "2027-03-30",
    end: "2027-03-30",
  });
});

test("calendar_list takes local times as well: no offset in its example", () => {
  const any = {} as never;
  const list = mailCalendarTools(any, any, any).find((t) => t.name === "calendar_list")!;
  expect(list.description).toContain("local date-times in the user's time zone, like 2026-11-09T00:00)");
});

test("the tools' time example has no offset; creating and reading events point to changing and deleting; changing is listed, deleting found", () => {
  const any = {} as never;
  const tools = macTools(any, any, any, any, any);
  const get = (name: string) => tools.find((t) => t.name === name)!;
  const { properties } = z.toJSONSchema(z.object(get("mac_calendar_create").input), { io: "input" }) as unknown as {
    properties: Record<string, { description: string }>;
  };
  expect(properties.start!.description).toBe("Local date-time in the user's time zone, like 2026-11-07T15:00");
  expect(get("mac_calendar_create").description).toContain("use mac_calendar_update");
  expect(get("mac_calendar_events").description).toContain("mac_calendar_update, mac_calendar_delete");
  for (const name of ["mac_calendar_update", "mac_calendar_delete"]) expect(get(name)).toBeDefined();
  // Moving an event is everyday (without it listed, a model made a second event); deleting one stays found.
  expect(STABLE_CORE.has("mac_calendar_update")).toBe(true);
  expect(STABLE_CORE.has("mac_calendar_delete")).toBe(false);
});
