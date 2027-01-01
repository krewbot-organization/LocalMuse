// After a check-in that didn't finish (a model error, a throw, the Mac going to sleep, a restart mid-run), the next one
// covers the changes since the last one that finished, for mail and calendar apps as for accounts, at most a day back;
// and what the person already dealt with isn't alerted again. Each run takes a few minutes on the clock.
import { expect, test } from "bun:test";
import { CheckIn, MAX_CATCH_UP_MS } from "../../src/checkin/check-in.ts";
import { type Db, kvSet, openDatabase } from "../../src/db/database.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { Tracking } from "../../src/tracking/tracking.ts";
import type { HiddenTurn, HiddenTurnResult } from "../../src/turns/turn-runner.ts";

const NY = "America/New_York";
const at = (local: string) => localToInstant(local, NY);
const MIN = 60_000;
const OK: HiddenTurnResult = { ok: true, text: "Nothing urgent.", toolCalls: [] };
const FAILED: HiddenTurnResult = { ok: false, text: "", error: "output limit", toolCalls: [] };
type Turn = (t: HiddenTurn) => HiddenTurnResult | Promise<HiddenTurnResult>;

/** A check-in with Gmail connected as an app; `turns` answers each run in order, each taking 3 minutes. */
function setup(turns: Turn[], db: Db = openDatabase(":memory:")) {
  const clock = { now: at("2027-06-01T07:00") };
  const chats = {
    mainChatId: () => "main",
    addMessage: () => ({ id: "m" }),
    exists: () => true,
    parentOf: () => undefined,
    get: () => ({ archived: false }),
  };
  const tracking = new Tracking(db, { publish() {} } as never, chats as never, () => clock.now);
  const sinces: number[] = [];
  const prompts: string[] = [];
  const alerts: string[] = [];
  const deps = {
    db,
    settings: () => ({ enabled: true, startHour: 7, endHour: 22, everyHours: 2 }),
    modelReady: () => true,
    fastModel: () => undefined,
    timeZone: () => NY,
    accounts: { list: () => [] },
    api: {},
    tracking,
    feed: { recent: () => [], activeBySources: () => [], signals: () => [], countForPass: () => 0 },
    systemPrompt: () => "",
    commitMemory: async () => {},
    chats,
    runHidden: async (t: HiddenTurn) => {
      prompts.push(t.prompt);
      clock.now += 3 * MIN;
      const next = turns.shift();
      if (!next) throw new Error("no turn scripted");
      return next(t);
    },
    readableRoots: [],
    apps: {
      feedApps: () => [{ slug: "gmail", name: "Gmail", mailOrCalendar: true }],
      backgroundRefusal: () => undefined,
      mailOrCalendarChanged: async (since: number) => (sinces.push(since), "changed" as const),
    },
    now: () => clock.now,
    alert: (_chat: string, _message: string, _body: string, i?: { title: string }) => void alerts.push(i!.title),
  };
  const c = new CheckIn(deps as unknown as ConstructorParameters<typeof CheckIn>[0]);
  const runAt = async (local: string) => {
    clock.now = at(local);
    return c.tick();
  };
  return { c, db, tracking, sinces, prompts, alerts, runAt, clock };
}

/** The check-in's own To-do call, as the track tool makes it (with its turn). */
const urgent = { title: "Sign the lease", status: "Due today", urgent: true, sourceRef: "gmail:t1" };
const trackIn = (s: { tracking: Tracking }, t: HiddenTurn) => s.tracking.track("main", urgent, { turnId: t.passId });

test("after a failed check-in, the next covers the apps' changes since the last one that finished", async () => {
  const s = setup([() => OK, () => OK, () => FAILED, () => OK, () => OK]);
  await s.runAt("2027-06-01T07:00"); // the morning pass
  await s.runAt("2027-06-01T09:00");
  expect(await s.runAt("2027-06-01T11:00")).toMatchObject({ ran: true, ok: false });
  await s.runAt("2027-06-01T13:00");
  // Back to when the 09:00 one started, not to the failed 11:00 one.
  expect(s.sinces.at(-1)).toBe(at("2027-06-01T09:00"));
  expect(s.prompts.at(-1)).toContain("Cover everything since Jun 1, 2027, 9:00 AM: the check-ins since then didn't finish.");
  // Once that one finished, the next is an ordinary one again.
  await s.runAt("2027-06-01T15:00");
  expect(s.sinces.at(-1)).toBe(at("2027-06-01T13:00"));
  expect(s.prompts.at(-1)).toContain("Previous check-in: Jun 1, 2027, 1:00 PM");
  expect(s.prompts.at(-1)).not.toContain("didn't finish");
});

test("a check-in that throws is a failed one: the window stays, and the slot isn't run again every minute", async () => {
  const s = setup([
    () => OK,
    () => OK,
    () => {
      throw new Error("engine went away");
    },
    () => OK,
  ]);
  await s.runAt("2027-06-01T07:00");
  await s.runAt("2027-06-01T09:00");
  expect(await s.runAt("2027-06-01T11:00")).toMatchObject({ ran: true, ok: false });
  expect(await s.runAt("2027-06-01T11:05")).toEqual({ ran: false, reason: "not_due" });
  await s.runAt("2027-06-01T13:00");
  expect(s.sinces.at(-1)).toBe(at("2027-06-01T09:00"));
});

test("a check-in stopped by the Mac going to sleep doesn't move the window either", async () => {
  const s = setup([() => OK, () => OK, () => (s.c.stopping(), OK), () => OK]);
  await s.runAt("2027-06-01T07:00");
  await s.runAt("2027-06-01T09:00");
  await s.runAt("2027-06-01T11:00");
  await s.runAt("2027-06-01T13:00");
  expect(s.sinces.at(-1)).toBe(at("2027-06-01T09:00"));
});

test("a restart in the middle of a check-in: the next one, after the restart, covers its window", async () => {
  const db = openDatabase(":memory:");
  const before = setup([() => OK, () => OK, () => new Promise<HiddenTurnResult>(() => {})], db);
  await before.runAt("2027-06-01T07:00");
  await before.runAt("2027-06-01T09:00");
  void before.runAt("2027-06-01T11:00"); // never finishes: the server goes away
  await Bun.sleep(10);
  const after = setup([() => OK], db);
  await after.runAt("2027-06-01T13:00");
  expect(after.sinces.at(-1)).toBe(at("2027-06-01T09:00"));
  expect(after.prompts.at(-1)).toContain("the check-ins since then didn't finish");
});

test("after a day of failures the window is a day, not since the last that finished", async () => {
  const s = setup([() => OK, ...Array.from({ length: 12 }, () => () => FAILED)]);
  await s.runAt("2027-06-01T07:00");
  for (const t of ["09", "11", "13", "15", "17", "19", "21"]) await s.runAt(`2027-06-01T${t}:00`);
  for (const t of ["07", "09", "11"]) await s.runAt(`2027-06-02T${t}:00`);
  // Failing since 09:00 yesterday: at 09:00 still the whole window (back to the 07:00 one that finished), after
  // more than a day only a day back.
  expect(s.sinces.at(-2)).toBe(at("2027-06-01T07:00"));
  expect(s.sinces.at(-1)).toBe(at("2027-06-02T11:00") - MAX_CATCH_UP_MS);
  expect(s.prompts.at(-1)).toContain("Check-ins have been failing for over a day");
});

test("a long gap without failures (the Mac off over a weekend) isn't cut to a day", async () => {
  const s = setup([() => OK, () => OK, () => OK]);
  await s.runAt("2027-06-04T07:00");
  await s.runAt("2027-06-04T09:00");
  await s.runAt("2027-06-07T07:00"); // Monday's morning pass
  expect(s.prompts.at(-1)).toContain("Previous check-in: Jun 4, 2027, 9:00 AM");
  expect(s.prompts.at(-1)).not.toContain("didn't finish");
});

test("one failure after a long gap still covers the whole gap", async () => {
  const s = setup([() => OK, () => OK, () => FAILED, () => OK]);
  await s.runAt("2027-06-04T07:00");
  await s.runAt("2027-06-04T09:00");
  await s.runAt("2027-06-07T07:00"); // Monday's morning pass fails
  await s.runAt("2027-06-07T09:00");
  expect(s.sinces.at(-1)).toBe(at("2027-06-04T09:00"));
});

test("upgraded from a version that kept only the last run: a failed first run still leaves the window where it was", async () => {
  const db = openDatabase(":memory:");
  kvSet(db, "checkIn.lastRunAt", String(at("2027-06-01T09:03")));
  kvSet(db, "checkIn.lastDay", "2027-06-01");
  const s = setup([() => FAILED, () => OK], db);
  await s.runAt("2027-06-01T11:00");
  expect(s.sinces.at(-1)).toBe(at("2027-06-01T09:03"));
  await s.runAt("2027-06-01T13:00");
  expect(s.sinces.at(-1)).toBe(at("2027-06-01T09:03"));
});

test("going over a failed check-in's mail again doesn't alert twice for what the person already closed", async () => {
  const s = setup([
    () => OK,
    () => OK,
    // Alerted, then the run fails.
    (t) => (trackIn(s, t), FAILED),
    // The next run sees the same mail again.
    (t) => (trackIn(s, t), OK),
    // An ordinary run later: a new urgent item for the same source alerts as usual.
    (t) => (trackIn(s, t), OK),
  ]);
  await s.runAt("2027-06-01T07:00");
  await s.runAt("2027-06-01T09:00");
  await s.runAt("2027-06-01T11:00");
  expect(s.alerts).toEqual(["Sign the lease"]);
  s.clock.now = at("2027-06-01T12:00");
  s.tracking.setDone(s.tracking.list()[0]!.id, true);
  await s.runAt("2027-06-01T13:00");
  expect(s.alerts).toEqual(["Sign the lease"]);
  expect(s.tracking.list().filter((i) => i.state === "open")).toEqual([]);
  await s.runAt("2027-06-01T15:00");
  expect(s.alerts).toEqual(["Sign the lease", "Sign the lease"]);
});

test("while a check-in catches up, the person's own To-do actions aren't held back", async () => {
  const s = setup([
    () => OK,
    () => OK,
    (t) => (trackIn(s, t), FAILED),
    () => {
      // The person tracks the same mail themselves while the catch-up runs (a Feed tap, a chat).
      s.tracking.track("main", urgent);
      return OK;
    },
  ]);
  await s.runAt("2027-06-01T07:00");
  await s.runAt("2027-06-01T09:00");
  await s.runAt("2027-06-01T11:00");
  s.tracking.setDone(s.tracking.list()[0]!.id, true);
  await s.runAt("2027-06-01T13:00");
  expect(
    s.tracking
      .list()
      .filter((i) => i.state === "open")
      .map((i) => i.title),
  ).toEqual(["Sign the lease"]);
});

test("an item already on the list that the failed check-in made urgent doesn't alert again once closed", async () => {
  const s = setup([() => OK, () => OK, (t) => (trackIn(s, t), FAILED), (t) => (trackIn(s, t), OK)]);
  await s.runAt("2027-06-01T07:00");
  s.tracking.track("main", { ...urgent, urgent: false }); // on the list before, not urgent
  await s.runAt("2027-06-01T09:00");
  await s.runAt("2027-06-01T11:00"); // made urgent (alerted), then failed
  expect(s.alerts).toEqual(["Sign the lease"]);
  s.clock.now = at("2027-06-01T12:00");
  s.tracking.setDone(s.tracking.list()[0]!.id, true);
  await s.runAt("2027-06-01T13:00");
  expect(s.alerts).toEqual(["Sign the lease"]);
});
