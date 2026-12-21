import { describe, expect, test } from "bun:test";
import {
  localTime,
  localToInstant,
  nextCron,
  nextRun,
  parseCron,
  shortestGapMs,
  upcoming,
  validateWhen,
} from "../../src/schedules/recurrence.ts";

const NY = "America/New_York";
const iso = (ms: number | undefined) => (ms === undefined ? undefined : new Date(ms).toISOString());

describe("recurrence", () => {
  test("local times convert both ways", () => {
    const t = localToInstant("2026-11-08T09:30", NY); // EST, UTC-5
    expect(iso(t)).toBe("2026-11-08T14:30:00.000Z");
    expect(localTime(t, NY)).toMatchObject({ year: 2026, month: 11, day: 8, hour: 9, minute: 30, weekday: 0 });
    expect(iso(localToInstant("2026-07-01T09:30", NY))).toBe("2026-07-01T13:30:00.000Z"); // EDT
  });

  test("DST gap moves forward; overlap takes the first", () => {
    expect(iso(localToInstant("2027-03-14T02:30", NY))).toBe("2027-03-14T07:30:00.000Z"); // 03:30 EDT
    expect(iso(localToInstant("2026-11-01T01:30", NY))).toBe("2026-11-01T05:30:00.000Z"); // first 01:30 (EDT)
  });

  test("cron: daily, weekdays, steps and lists", () => {
    const from = localToInstant("2026-11-06T10:00", NY); // Friday
    expect(iso(nextCron("0 9 * * *", from, NY))).toBe("2026-11-07T14:00:00.000Z");
    expect(iso(nextCron("30 8 * * 1-5", from, NY))).toBe("2026-11-09T13:30:00.000Z"); // Monday
    expect(iso(nextCron("*/15 * * * *", from, NY))).toBe("2026-11-06T15:15:00.000Z");
    expect(iso(nextCron("0 7,19 * * *", from, NY))).toBe("2026-11-07T00:00:00.000Z"); // 19:00 local
    expect(iso(nextCron("0 9 1 * *", from, NY))).toBe("2026-12-01T14:00:00.000Z");
    expect(iso(nextCron("0 9 * * 7", from, NY))).toBe("2026-11-08T14:00:00.000Z"); // 7 = Sunday
  });

  test("cron keeps local wall time across DST", () => {
    const before = localToInstant("2026-10-31T10:00", NY);
    const runs = upcoming({ cron: "0 9 * * *" }, NY, before, 3).map(iso);
    expect(runs).toEqual(["2026-11-01T14:00:00.000Z", "2026-11-02T14:00:00.000Z", "2026-11-03T14:00:00.000Z"]);
    const sat = localToInstant("2026-10-31T08:00", NY);
    expect(iso(nextCron("0 9 * * *", sat, NY))).toBe("2026-10-31T13:00:00.000Z"); // still EDT
  });

  test("both day fields restricted means either", () => {
    const from = localToInstant("2026-11-06T10:00", NY);
    expect(iso(nextCron("0 9 13 * 1", from, NY))).toBe("2026-11-09T14:00:00.000Z"); // Monday the 9th
  });

  test("one-time schedules fire once", () => {
    const at = { at: "2026-11-08T09:30" };
    const before = localToInstant("2026-11-08T09:00", NY);
    expect(upcoming(at, NY, before, 5).length).toBe(1);
    expect(nextRun(at, NY, before + 3600_000)).toBeUndefined();
  });

  test("validation", () => {
    expect(validateWhen({ cron: "0 9 * *" }, NY)).toContain("5 fields");
    expect(validateWhen({ cron: "0 25 * * *" }, NY)).toContain("hour");
    expect(validateWhen({ cron: "0 9 31 2 *" }, NY)).toContain("never");
    expect(validateWhen({ at: "tomorrow" }, NY)).toContain("Expected");
    expect(validateWhen({ cron: "0 9 * * *" }, "Mars/Base")).toContain("time zone");
    expect(() => parseCron("0 9 * * 1-5")).not.toThrow();
  });
});

test("the shortest gap between runs of a recurring schedule (the hosted 15-minute minimum)", () => {
  const at = Date.UTC(2026, 10, 13, 8, 0);
  expect(shortestGapMs({ cron: "*/5 * * * *" }, "UTC", at)).toBe(5 * 60_000);
  expect(shortestGapMs({ cron: "*/15 * * * *" }, "UTC", at)).toBe(15 * 60_000);
  expect(shortestGapMs({ cron: "0,10 9 * * 1" }, "UTC", at)).toBe(10 * 60_000); // weekly, two runs close together
  expect(shortestGapMs({ cron: "0 9 * * *" }, "Europe/Rome", at)).toBe(86_400_000);
  expect(shortestGapMs({ at: "2026-11-20T09:00" }, "UTC", at)).toBeUndefined();
});

test("midnight still fires on the Monday after the spring clock change", () => {
  const zone = "America/New_York";
  expect(nextCron("0 0 * * 1", localToInstant("2027-03-08T00:00", zone), zone)).toBe(localToInstant("2027-03-15T00:00", zone));
});

test("calendar overflow is not a daylight-saving gap", () => {
  expect(validateWhen({ at: "2027-02-29T09:00" }, "UTC")).toBeDefined();
  expect(validateWhen({ at: "2028-02-29T09:00" }, "UTC")).toBeUndefined();
  expect(validateWhen({ at: "2027-02-28T24:00" }, "UTC")).toBeDefined();
});

test("a recurring schedule skips its skip dates and date ranges, in its own time zone", () => {
  const at = localToInstant("2026-12-10T12:00", NY); // a Thursday
  const when = { cron: "0 7 * * 1", skip: ["2026-12-21/2026-12-31", "2027-01-11"] };
  const local = (ms: number) => new Date(ms).toLocaleString("sv-SE", { timeZone: NY }).slice(0, 16).replace(" ", "T");
  expect(upcoming(when, NY, at, 4).map(local)).toEqual(["2026-12-14T07:00", "2027-01-04T07:00", "2027-01-18T07:00", "2027-01-25T07:00"]);
  expect(validateWhen({ cron: "0 7 * * 1", skip: ["21 Dec"] }, NY)).toContain("YYYY-MM-DD");
  expect(validateWhen({ cron: "0 7 * * 1", skip: ["2026-12-31/2026-12-21"] }, NY)).toContain("YYYY-MM-DD");
  expect(validateWhen({ cron: "0 7 * * 1", skip: ["2026-12-21/2026-12-31"] }, NY)).toBeUndefined();
});
