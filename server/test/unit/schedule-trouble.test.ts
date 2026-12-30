// A task that keeps failing or didn't run is said by the server itself: at the third failure in a row, or when a run came
// hours late; then at most weekly, one notice a day for all of a chat's tasks, in the person's day. Its runs are its history.
import { afterEach, expect, test } from "bun:test";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import type { Worker } from "../../src/protocol/models.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { type RunContext, Schedules, type TaskTurns } from "../../src/schedules/schedules.ts";

const TZ = "Europe/Vienna";
const HOUR = 3600_000;
const DAY = 24 * HOUR;
const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).forEach((s) => s()));

function server(o: { awake?: boolean } = {}) {
  const clock = { now: localToInstant("2027-03-01T07:30", TZ) };
  const db = openDatabase(":memory:");
  const events = new EventHub(db);
  const chats = new ChatStore(db, events, () => clock.now);
  const main = chats.mainChatId();
  const run: { state: Worker["state"]; result: string; limit?: number } = { state: "done", result: "done" };
  const contexts: RunContext[] = [];
  const turns = {
    runScheduled: async (chatId: string, scheduleId: string, title: string, ...rest: unknown[]) => {
      const context = rest[5] as RunContext;
      contexts.push(context);
      const w = chats.createWorker(chatId, title, { scheduleId, dueAt: context.dueAt, missed: context.missed });
      chats.endWorker(w.id);
      return { result: run.result, state: run.state };
    },
  } as unknown as TaskTurns;
  const alerts: string[] = [];
  events.subscribe((e) => {
    if (e.type === "alert") alerts.push(e.title);
  });
  const day = () => ({ startHour: 7, endHour: 22, timeZone: TZ });
  const schedules = new Schedules(
    db,
    events,
    chats,
    turns,
    () => clock.now,
    undefined,
    undefined,
    undefined,
    () => run.limit,
    day,
    () => !!o.awake,
  );
  stops.push(() => schedules.stop());
  const task = (title: string, cron = "0 8 * * *", chatId = main) =>
    schedules.create({ kind: "task", title, prompt: "Do it", chatId, timeZone: TZ, when: { cron } }).id;
  const notices = (chatId = main) =>
    chats
      .listMessages(chatId, { limit: 100 })
      .messages.flatMap((m) => m.parts.flatMap((p) => (p.type === "card" && p.card === "notice" ? [p.notice!] : [])));
  /** Runs everything due at this local time. */
  const at = async (local: string) => {
    clock.now = localToInstant(local, TZ);
    await schedules.tick();
  };
  const fail = (result = "failed: couldn't sign in") => Object.assign(run, { state: "failed", result });
  const work = () => Object.assign(run, { state: "done", result: "done" });
  return { clock, db, chats, schedules, run, contexts, alerts, main, task, notices, at, fail, work };
}
const march = (d: number, time = "08:00") => `2027-03-${String(d).padStart(2, "0")}T${time}`;

test("the third failure in a row is said once, then weekly while it goes on; a run that works starts again", async () => {
  const s = server();
  const id = s.task("Flat search");
  s.fail();
  for (const d of [1, 2]) await s.at(march(d));
  expect(s.notices()).toHaveLength(0);
  expect(s.schedules.get(id).failures).toBe(2);
  await s.at(march(3));
  expect(s.notices()).toEqual([
    {
      text: "“Flat search” failed 3 times in a row. Last: couldn't sign in.\nI'll keep trying. Ask me to look into it, or see Schedules.",
      level: "info",
    },
  ]);
  expect(s.alerts).toEqual(["A scheduled task keeps failing"]);
  // What the runs were told: only the first failure is reported by the run itself.
  expect(s.contexts.map((c) => c.fails)).toEqual([0, 1, 2]);
  for (let d = 4; d <= 9; d++) await s.at(march(d));
  expect(s.notices()).toHaveLength(1);
  await s.at(march(10));
  expect(s.notices()).toHaveLength(2);
  expect(s.notices()[1]!.text).toContain("failed 10 times in a row");
  s.work();
  await s.at(march(11));
  expect(s.schedules.get(id).failures).toBeUndefined();
  s.fail();
  for (const d of [12, 13]) await s.at(march(d));
  expect(s.notices()).toHaveLength(2);
  await s.at(march(14));
  expect(s.notices()).toHaveLength(3);
});

test("a stopped run and one refused by the provider's limit count neither way; new instructions start again", async () => {
  const s = server();
  const id = s.task("Report");
  s.fail();
  for (const d of [1, 2]) await s.at(march(d));
  Object.assign(s.run, { state: "stopped", result: "stopped" });
  await s.at(march(3));
  expect(s.schedules.get(id).failures).toBe(2);
  s.schedules.update(id, { prompt: "Do it another way" });
  expect(s.schedules.get(id).failures).toBeUndefined();
  s.fail();
  for (const d of [4, 5]) await s.at(march(d));
  expect(s.notices()).toHaveLength(0);
});

test("tasks failing on one day share a notice; at night it waits for the morning, and the wake clock knows", async () => {
  const s = server();
  s.task("One", "0 3 * * *");
  s.task("Two", "5 3 * * *");
  s.fail("failed");
  for (const d of [2, 3, 4]) await s.at(march(d, "03:10"));
  expect(s.notices()).toHaveLength(0);
  expect(s.schedules.nextDueAt()).toBe(localToInstant(march(4, "07:00"), TZ));
  await s.at(march(4, "07:00"));
  expect(s.notices().map((n) => n.text)).toEqual([
    "“One” failed 3 times in a row.\n“Two” failed 3 times in a row.\nI'll keep trying. Ask me to look into it, or see Schedules.",
  ]);
  // Another one in trouble the same day waits for the next.
  s.db.query("UPDATE schedules SET fail_told_at = NULL WHERE title = 'Two'").run();
  await s.at(march(4, "12:00"));
  expect(s.notices()).toHaveLength(1);
  expect(s.schedules.nextDueAt()).toBe(localToInstant(march(5, "03:00"), TZ));
  await s.at(march(5, "07:00"));
  expect(s.notices()).toHaveLength(2);
});

test("a run over 3 hours late is said, at most weekly, with keeping the Mac awake where it can sleep", async () => {
  const s = server({ awake: true });
  const id = s.task("Morning summary");
  await s.at(march(1, "10:59")); // 2 h 59 min: only in its history
  expect(s.notices()).toHaveLength(0);
  await s.at(march(4, "11:40")); // Tuesday's; Wednesday's and Thursday's passed too
  expect(s.notices()).toHaveLength(1);
  const [n] = s.notices();
  expect(n!.action).toBeUndefined(); // an iPhone hides a notice with that button
  expect(n!.text).toContain("Your Mac has to be awake");
  expect(n!.text).toMatch(
    /^“Morning summary” was due Mar 2, 2027.* 8:00 AM and ran Mar 4, 2027.* 11:40 AM: I wasn't running then\. It missed 2 more times\./,
  );
  await s.at(march(6, "12:00"));
  expect(s.notices()).toHaveLength(1);
  await s.at(march(12, "12:00"));
  expect(s.notices()).toHaveLength(2);
  const { runs } = s.chats.history(id, 30);
  expect(runs.map((r) => r.missed)).toEqual([5, 1, 2, undefined]);
  expect(runs[2]!.dueAt).toBe(localToInstant(march(2), TZ));
  expect(runs[3]!.dueAt).toBe(localToInstant(march(1), TZ));
});

test("a task that runs several times a day is said only when none ran for a day", async () => {
  const s = server();
  s.task("Mail check", "0 * * * *");
  await s.at(march(1));
  await s.at(march(2, "07:30")); // a night's sleep
  expect(s.notices()).toHaveLength(0);
  await s.at(march(3, "12:00"));
  expect(s.notices()).toHaveLength(1);
  expect(s.notices()[0]!.text).not.toContain("Your Mac");
});

test("nothing is said of paused tasks, skipped dates, on-time runs or runs that waited for the provider's limit", async () => {
  const s = server();
  const paused = s.task("Paused");
  s.schedules.update(paused, { paused: true });
  s.schedules.create({
    kind: "task",
    title: "Skips",
    prompt: "Do it",
    chatId: s.main,
    timeZone: TZ,
    when: { cron: "0 8 * * *", skip: ["2027-03-01/2027-03-04"] },
  });
  await s.at(march(5));
  s.schedules.update(paused, { paused: false });
  await s.at(march(6));
  s.run.limit = localToInstant(march(7, "15:00"), TZ);
  await s.at(march(7));
  s.run.limit = undefined;
  await s.at(march(7, "15:00"));
  expect(s.contexts.at(-1)!.dueAt).toBe(localToInstant(march(7), TZ)); // it ran, late, for that reason
  expect(s.notices()).toHaveLength(0);
});

test("a one-time task that came late says so in its own report, with no notice", async () => {
  const s = server();
  s.schedules.create({ kind: "task", title: "Once", prompt: "Do it", chatId: s.main, timeZone: TZ, when: { at: march(1) } });
  await s.at(march(1, "14:00"));
  expect(s.contexts[0]!.late).toContain("8:00 AM and ran late: say so.");
  expect(s.notices()).toHaveLength(0);
});

test("a watch that keeps failing isn't said to have nothing to report", async () => {
  const s = server();
  const id = s.task("Desk price");
  s.db.query("UPDATE schedules SET watch = 1, created_at = 0 WHERE id = ?").run(id);
  s.fail();
  await s.at(march(1));
  expect(s.notices()).toHaveLength(0);
  s.work();
  await s.at(march(2));
  expect(s.notices().map((n) => n.text)).toEqual([expect.stringContaining("Still watching “Desk price”")]);
});

test("a task's history comes a page at a time, newest first, long after Workers dropped its runs", async () => {
  const s = server();
  const id = s.task("Weekly", "0 8 * * 1");
  const other = s.task("Other", "0 9 * * 1");
  for (const d of [1, 8, 15, 22]) await s.at(march(d, "09:00"));
  s.clock.now += 60 * DAY;
  expect(s.chats.workers()).toHaveLength(0);
  const first = s.chats.history(id, 3);
  expect(first.hasMore).toBe(true);
  const rest = s.chats.history(id, 3, first.runs.at(-1)!.id);
  expect(rest.hasMore).toBe(false);
  const days = [...first.runs, ...rest.runs].map((r) => new Date(r.startedAt).getUTCDate());
  expect(days).toEqual([22, 15, 8, 1]);
  expect(s.chats.history(other, 30).runs).toHaveLength(4);
});
