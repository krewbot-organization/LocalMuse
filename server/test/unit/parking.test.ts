// A hosted assistant's side of parking (core/parking.ts): the last use it reports, the
// day-before notice from the park date the gateway answers with (once per date, moved by new use), and the
// parked state from the up report's answer, cleared by the first use, which runs the missed morning pass.
import { expect, test } from "bun:test";
import { PARK_NOTICE, Parking } from "../../src/core/parking.ts";
import { openDatabase } from "../../src/db/database.ts";

const DAY = 86_400;

function parking() {
  let now = 1_800_000_000_000;
  const notices: { title: string; body: string }[] = [];
  let mornings = 0;
  let runs = 0;
  let checkIns = true;
  const p = new Parking({
    db: openDatabase(":memory:"),
    runMissedMorning: async () => void mornings++,
    notify: (n) => notices.push(n),
    checkInsOn: () => checkIns,
    afterRun: () => void runs++,
    now: () => now,
  });
  const sec = () => Math.floor(now / 1000);
  return {
    p,
    notices,
    sec,
    mornings: () => mornings,
    runs: () => runs,
    checkIns: (on: boolean) => void (checkIns = on),
    at: (s: number) => void (now = s * 1000),
  };
}

test("No use yet, then each message moves the last use", () => {
  const { p, sec, at } = parking();
  expect(p.lastUseAt()).toBeUndefined();
  p.used();
  expect(p.lastUseAt()).toBe(sec());
  at(sec() + 3600);
  p.used();
  expect(p.lastUseAt()).toBe(sec());
});

test("The notice goes out at the time the gateway named, once per park date, and use moves the date", () => {
  const { p, notices, sec, at, runs } = parking();
  p.used();
  const parksAt = sec() + 14 * DAY;
  p.idleAnswered({ state: "suspending", parksAt, parkNoticeAt: parksAt - DAY });
  expect(p.noticeDueAt()).toBe((parksAt - DAY) * 1000);
  expect(p.tick()).toBe(false); // not yet
  at(parksAt - DAY);
  expect(p.tick()).toBe(true);
  expect(notices).toEqual([PARK_NOTICE]);
  expect(PARK_NOTICE).toEqual({ title: "Check-ins will pause tomorrow", body: "Open KrewBot to keep them." });
  expect(runs()).toBe(1);
  // The same date again (the next idle answer): said already.
  p.idleAnswered({ state: "suspending", parksAt, parkNoticeAt: parksAt - DAY });
  expect(p.noticeDueAt()).toBeUndefined();
  expect(p.tick()).toBe(false);
  // The person comes back: the date moves (unknown until the next answer), and the new one gets its own notice.
  p.used();
  expect(p.noticeDueAt()).toBeUndefined();
  const later = sec() + 14 * DAY;
  p.idleAnswered({ state: "suspending", parksAt: later, parkNoticeAt: later - DAY });
  at(later - DAY);
  expect(p.tick()).toBe(true);
  expect(notices).toHaveLength(2);
});

test("With check-ins off nothing says they'll pause; turned on again in time, it does", () => {
  const { p, notices, sec, at, checkIns } = parking();
  p.used();
  const parksAt = sec() + 14 * DAY;
  p.idleAnswered({ state: "suspending", parksAt, parkNoticeAt: parksAt - DAY });
  checkIns(false);
  at(parksAt - DAY);
  expect(p.noticeDueAt()).toBeUndefined();
  expect(p.tick()).toBe(false);
  expect(notices).toEqual([]);
  checkIns(true);
  expect(p.tick()).toBe(true);
  expect(notices).toEqual([PARK_NOTICE]);
});

test("An ended subscription's park date comes in the up report's answer; one without it changes nothing", () => {
  const { p, notices, sec, at } = parking();
  const parksAt = sec() + 2 * DAY;
  p.upReported({ devices: 1 }); // an older cloud: no date, no notice
  expect(p.noticeDueAt()).toBeUndefined();
  p.upReported({ devices: 1, parksAt, parkNoticeAt: parksAt - DAY });
  expect(p.noticeDueAt()).toBe((parksAt - DAY) * 1000);
  // Woken for the notice: the up report goes out again, with or without the date; the notice is said once.
  at(parksAt - DAY);
  p.upReported({ devices: 1 });
  expect(p.tick()).toBe(true);
  p.upReported({ devices: 1, parksAt, parkNoticeAt: parksAt - DAY });
  expect(p.tick()).toBe(false);
  expect(notices).toEqual([PARK_NOTICE]);
});

test("No notice with parking off, past the park date, or while parked", () => {
  const { p, sec, at } = parking();
  p.used();
  const parksAt = sec() + 14 * DAY;
  p.idleAnswered({ state: "suspending", parksAt, parkNoticeAt: parksAt - DAY });
  p.idleAnswered({ state: "suspending" }); // switched off
  expect(p.noticeDueAt()).toBeUndefined();
  p.idleAnswered({ state: "suspending", parksAt, parkNoticeAt: parksAt - DAY });
  at(parksAt); // woken only after the park date: too late for "tomorrow"
  expect(p.tick()).toBe(false);
  at(parksAt - DAY);
  p.upReported({ devices: 1, parkedSince: sec() });
  expect(p.tick()).toBe(false);
});

test("Parked from the up report's answer until the first use, which runs the missed morning pass once", async () => {
  const { p, sec, at, mornings } = parking();
  p.used();
  const used = sec();
  at(used + 15 * DAY);
  p.upReported({ devices: 1 });
  expect(p.parked()).toBe(false);
  p.upReported({ devices: 1, parkedSince: sec() });
  expect(p.parked()).toBe(true);
  at(sec() + 3600);
  p.used();
  expect(p.parked()).toBe(false);
  await Bun.sleep(0);
  expect(mornings()).toBe(1);
  // The cloud clears the park at the next idle hand-over; a report before that still names the old one, which a
  // use since outdates.
  p.upReported({ devices: 1, parkedSince: used + 15 * DAY });
  expect(p.parked()).toBe(false);
  p.used();
  await Bun.sleep(0);
  expect(mornings()).toBe(1);
});

test("A use that comes before the up report's answer (placed again by a knock, the report slow or retried) still runs the missed morning pass, once", async () => {
  const { p, sec, at, mornings } = parking();
  p.used();
  const parkedAt = sec() + 14 * DAY;
  at(sec() + 15 * DAY);
  // The app that knocked is in and opened before the gateway answered the up report.
  p.used();
  await Bun.sleep(0);
  expect(mornings()).toBe(0);
  p.upReported({ devices: 1, parkedSince: parkedAt });
  expect(p.parked()).toBe(false);
  await Bun.sleep(0);
  expect(mornings()).toBe(1);
  // Later answers before the next idle hand-over still name the same park: nothing more.
  p.upReported({ devices: 2, parkedSince: parkedAt });
  p.used();
  await Bun.sleep(0);
  expect(mornings()).toBe(1);
  // Cleared at the idle hand-over; parked again two weeks on: a new park, a new missed pass.
  p.upReported({ devices: 2 });
  at(sec() + 15 * DAY);
  p.used();
  p.upReported({ devices: 2, parkedSince: sec() - DAY });
  await Bun.sleep(0);
  expect(mornings()).toBe(2);
});
