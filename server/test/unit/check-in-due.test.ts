// When the check-in is next due (WakeClock), across a daylight-saving change (#23 review): "tomorrow" is
// the next calendar day, not now + 24 h, which skips a day on the night before spring-forward.
import { expect, test } from "bun:test";
import { CheckIn, checkInOffsetMs, HOSTED_CHECK_IN_SPREAD_MS } from "../../src/checkin/check-in.ts";
import { openDatabase } from "../../src/db/database.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";

const NY = "America/New_York";

function checkIn(now: number, offsetMs = 0, parked = false, more: object = {}) {
  const deps = {
    offsetMs: () => offsetMs,
    parked: () => parked,
    db: openDatabase(":memory:"),
    timeZone: () => NY,
    modelReady: () => true,
    settings: () => ({ enabled: true, startHour: 7, endHour: 19, everyHours: 4 }),
    now: () => now,
    ...more,
  };
  return new CheckIn(deps as unknown as ConstructorParameters<typeof CheckIn>[0]);
}

test("the night before spring-forward, the next check-in is the next morning, not the day after", () => {
  // 2027-03-14 is a 23-hour Sunday in New York.
  const c = checkIn(localToInstant("2027-03-13T23:30", NY));
  expect(c.nextDueAt()).toBe(localToInstant("2027-03-14T07:00", NY));
});

test("the night before fall-back, too", () => {
  const c = checkIn(localToInstant("2027-11-06T23:30", NY));
  expect(c.nextDueAt()).toBe(localToInstant("2027-11-07T07:00", NY));
});

test("an ordinary evening: tomorrow's first slot", () => {
  const c = checkIn(localToInstant("2027-06-01T20:00", NY));
  expect(c.nextDueAt()).toBe(localToInstant("2027-06-02T07:00", NY));
});

test("a hosted assistant's offset is stable, within 0–60 min in whole seconds, and spread out", () => {
  const aids = Array.from({ length: 200 }, () => crypto.randomUUID());
  const offsets = aids.map(checkInOffsetMs);
  expect(offsets.every((o) => o >= 0 && o <= HOSTED_CHECK_IN_SPREAD_MS && o % 1000 === 0)).toBe(true);
  expect(new Set(offsets).size).toBeGreaterThan(150);
  // Spread over the whole hour (wider than the 10 minutes before 2026-12-08), not bunched at the start.
  expect(HOSTED_CHECK_IN_SPREAD_MS).toBe(60 * 60_000);
  expect(offsets.filter((o) => o > 30 * 60_000).length).toBeGreaterThan(60);
  expect(checkInOffsetMs(aids[0]!)).toBe(offsets[0]!);
});

test("with an offset the slots stay where they are, and each comes due that much later", async () => {
  const offset = 7 * 60_000;
  const slot = localToInstant("2027-06-01T07:00", NY);
  const before = checkIn(localToInstant("2027-06-01T06:00", NY), offset);
  expect(before.nextDueAt()).toBe(slot + offset);
  // At the slot itself, not yet: the next due time is still the slot plus the offset.
  const atSlot = checkIn(slot, offset);
  expect(atSlot.nextDueAt()).toBe(slot + offset);
  expect(await atSlot.tick()).toEqual({ ran: false, reason: "not_due" });
  // After the offset it's due (now).
  const after = checkIn(slot + offset, offset);
  expect(after.nextDueAt()).toBe(slot + offset);
  // An evening: tomorrow's first slot, plus the offset.
  expect(checkIn(localToInstant("2027-06-01T20:00", NY), offset).nextDueAt()).toBe(localToInstant("2027-06-02T07:00", NY) + offset);
});

test("parked: nothing due and no run, the morning pass included, until a use", async () => {
  const slot = localToInstant("2027-06-01T07:05", NY);
  const c = checkIn(slot, 0, true);
  expect(c.nextDueAt()).toBeUndefined();
  expect(await c.tick()).toEqual({ ran: false, reason: "parked" });
  expect(checkIn(slot).nextDueAt()).toBe(slot);
});

test("the week ahead has its own time: without a slot or a model, and a hosted assistant wakes for it", async () => {
  const sunday = localToInstant("2027-06-06T15:00", NY);
  let ticks = 0;
  let after = 0;
  const weekAhead = { tick: async () => !!++ticks, nextAt: () => sunday };
  const settings = () => ({ enabled: true, startHour: 7, endHour: 8, everyHours: 1 });
  const noon = checkIn(localToInstant("2027-06-06T12:00", NY), 60_000, false, { weekAhead, settings, afterRun: () => after++ });
  await noon.tick();
  expect(ticks).toBe(1);
  expect(after).toBe(1); // it may sleep again
  expect(noon.nextDueAt()).toBe(sunday + 60_000);
  await checkIn(sunday, 0, false, { weekAhead, settings, modelReady: () => false }).tick();
  expect(ticks).toBe(2);
  await checkIn(sunday, 0, true, { weekAhead, settings }).tick();
  expect(ticks).toBe(2);
});
