// While the model provider's known limit holds, a scheduled task's run (a watch's too) waits for it and runs once
// when it lifts, however many of its times passed meanwhile; not when its next time is within the hour (that run comes
// soon anyway). A run refused by a limit that wasn't known yet is owed too. Reminders don't use the model: on time.
import { afterEach, expect, test } from "bun:test";
import type { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { scheduleTools } from "../../src/mcp/tools/schedules.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { Schedules, type TaskTurns } from "../../src/schedules/schedules.ts";

const TZ = "Europe/Rome";
const HOUR = 3600_000;
const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).forEach((s) => s()));

function server() {
  const clock = { now: localToInstant("2027-03-01T08:30", TZ) };
  const limit: { until?: number; refuse?: number; couldNot?: number } = {};
  const db = openDatabase(":memory:");
  db.query("INSERT OR IGNORE INTO chats (id, kind, title, created_at, last_activity_at) VALUES ('c', 'main', 'c', 0, 0)").run();
  const reminders: string[] = [];
  const chats = {
    exists: () => true,
    creatorOf: () => "",
    askerOf: () => "",
    updateMessage: () => {},
    mainChatId: () => "c",
    parentOf: () => undefined,
    scheduleOf: () => undefined,
    addMessage: (_c: string, _r: string, parts: Array<{ card?: string; notice?: { text: string } }>) => {
      for (const p of parts) if (p.card === "notice") reminders.push(p.notice!.text);
      return {};
    },
  } as unknown as ChatStore;
  const runs: Array<{ title: string; at: number }> = [];
  const turns = {
    runScheduled: async (_chat: string, _id: string, title: string) => {
      runs.push({ title, at: clock.now });
      // The provider refuses this run: the limit becomes known during it.
      if (limit.refuse) {
        limit.until = clock.now + limit.refuse;
        limit.refuse = undefined;
        return { result: "failed: the plan's limit" };
      }
      // It ran to its end and says it couldn't do its task; another chat met the limit meanwhile.
      if (limit.couldNot) {
        limit.until = clock.now + limit.couldNot;
        limit.couldNot = undefined;
        return { result: "failed: login expired", state: "failed", finished: true };
      }
      return { result: "done" };
    },
  } as unknown as TaskTurns;
  const events = new EventHub(db);
  const schedules = new Schedules(
    db,
    events,
    chats,
    turns,
    () => clock.now,
    undefined,
    undefined,
    undefined,
    () => (limit.until !== undefined && limit.until > clock.now ? limit.until : undefined),
  );
  stops.push(() => schedules.stop());
  const call = (name: string, args: Record<string, unknown>) =>
    scheduleTools(schedules)
      .find((t) => t.name === name)!
      .handler({ chatId: "c", timeZone: TZ } as McpCallContext, args as never);
  const at = async (local: string) => {
    clock.now = localToInstant(local, TZ);
    await schedules.tick();
  };
  return { schedules, clock, limit, runs, reminders, call, at };
}

test("hourly-or-daily task due under a limit: put off, run once when it lifts, missed times collapse", async () => {
  const s = server();
  await s.call("create_schedule", { kind: "task", title: "Inbox", prompt: "Check mail", cron: "0 9,12 * * *" });
  s.limit.until = localToInstant("2027-03-01T14:00", TZ);
  await s.at("2027-03-01T09:00");
  await s.at("2027-03-01T12:00");
  expect(s.runs).toEqual([]);
  // Due again while it holds: still one owed run. The timer and the wake clock aim at the lift.
  expect(s.schedules.nextDueAt()).toBe(s.limit.until);
  await s.at("2027-03-01T14:00");
  expect(s.runs).toEqual([{ title: "Inbox", at: localToInstant("2027-03-01T14:00", TZ) }]);
  await s.at("2027-03-01T15:00");
  expect(s.runs).toHaveLength(1);
  // Its regular time after: as usual.
  await s.at("2027-03-02T09:00");
  expect(s.runs).toHaveLength(2);
});

test("a run that ended by itself but couldn't do its task isn't taken for one the limit refused: not run again", async () => {
  const s = server();
  await s.call("create_schedule", { kind: "task", title: "Inbox", prompt: "Check mail", cron: "0 9 * * *" });
  s.limit.couldNot = 2 * HOUR;
  await s.at("2027-03-01T09:00");
  await s.at("2027-03-01T11:30");
  expect(s.runs).toHaveLength(1);
  // It counts as failed: the list says so from the second in a row.
  s.limit.couldNot = 2 * HOUR;
  await s.at("2027-03-02T09:00");
  expect(s.runs).toHaveLength(2);
  expect(s.schedules.list()[0]!.failures).toBe(2);
});

test("its next time within the hour of the lift: no catch-up, the regular run comes", async () => {
  const s = server();
  await s.call("create_schedule", { kind: "task", title: "Prices", prompt: "Check", cron: "0 9,12 * * *", watch: true });
  s.limit.until = localToInstant("2027-03-01T11:30", TZ);
  await s.at("2027-03-01T09:00");
  await s.at("2027-03-01T11:30");
  expect(s.runs).toEqual([]);
  await s.at("2027-03-01T12:00");
  expect(s.runs.map((r) => r.at)).toEqual([localToInstant("2027-03-01T12:00", TZ)]);
});

test("a one-time task put off runs once the limit lifts, then is gone", async () => {
  const s = server();
  await s.call("create_schedule", { kind: "task", title: "Once", prompt: "Do it", at: "2027-03-01T09:00" });
  s.limit.until = localToInstant("2027-03-01T10:00", TZ);
  await s.at("2027-03-01T09:00");
  expect(s.runs).toEqual([]);
  expect(s.schedules.list()).toHaveLength(1);
  await s.at("2027-03-01T10:00");
  expect(s.runs).toHaveLength(1);
  expect(s.schedules.list()).toHaveLength(0);
});

test("a run refused by a limit not yet known is owed too", async () => {
  const s = server();
  await s.call("create_schedule", { kind: "task", title: "Daily", prompt: "Do it", cron: "0 9 * * *" });
  s.limit.refuse = 3 * HOUR;
  await s.at("2027-03-01T09:00");
  expect(s.runs).toHaveLength(1);
  await s.at("2027-03-01T11:00");
  expect(s.runs).toHaveLength(1);
  await s.at("2027-03-01T12:00");
  expect(s.runs).toHaveLength(2);
  await s.at("2027-03-01T13:00");
  expect(s.runs).toHaveLength(2);
});

test("reminders come on time under a limit; a paused or changed task owes nothing", async () => {
  const s = server();
  await s.call("create_schedule", { kind: "reminder", title: "Call Ada", cron: "0 9 * * *" });
  await s.call("create_schedule", { kind: "task", title: "Edited", prompt: "Do it", cron: "0 9 * * *" });
  s.limit.until = localToInstant("2027-03-01T15:00", TZ);
  await s.at("2027-03-01T09:00");
  expect(s.reminders).toEqual(["Reminder: Call Ada"]);
  const id = s.schedules.list().find((x) => x.title === "Edited")!.id;
  await s.call("update_schedule", { id, prompt: "Do something else" });
  await s.at("2027-03-01T15:00");
  expect(s.runs).toEqual([]);
});

test("two tasks due together in one chat, the first refused: the second waits for the limit too, nothing lost", async () => {
  const s = server();
  await s.call("create_schedule", { kind: "task", title: "First", prompt: "Do it", cron: "0 9 * * *" });
  await s.call("create_schedule", { kind: "task", title: "Once", prompt: "Do it", at: "2027-03-01T09:00" });
  s.limit.refuse = 3 * HOUR;
  await s.at("2027-03-01T09:00");
  // The second started after the limit was known: not run, not removed.
  expect(s.runs.map((r) => r.title)).toEqual(["First"]);
  expect(s.schedules.list().map((x) => x.title)).toEqual(["First", "Once"]);
  await s.at("2027-03-01T12:00");
  expect(s.runs.map((r) => r.title).sort()).toEqual(["First", "First", "Once"]);
  expect(s.schedules.list().map((x) => x.title)).toEqual(["First"]);
});

test("the limit lifts at the task's own time: it runs once, not again as a catch-up", async () => {
  const s = server();
  await s.call("create_schedule", { kind: "task", title: "Every 3 h", prompt: "Do it", cron: "0 9,12,15 * * *" });
  s.limit.refuse = 3 * HOUR;
  await s.at("2027-03-01T09:00");
  await s.at("2027-03-01T12:00");
  await s.at("2027-03-01T12:01");
  await s.at("2027-03-01T13:00");
  expect(s.runs.map((r) => r.at)).toEqual([localToInstant("2027-03-01T09:00", TZ), localToInstant("2027-03-01T12:00", TZ)]);
});

test("Run now runs under a limit and isn't caught up later", async () => {
  const s = server();
  await s.call("create_schedule", { kind: "task", title: "Daily", prompt: "Do it", cron: "0 18 * * *" });
  s.limit.until = localToInstant("2027-03-01T10:00", TZ);
  s.schedules.runNow(s.schedules.list()[0]!.id);
  await Bun.sleep(20);
  expect(s.runs).toHaveLength(1);
  await s.at("2027-03-01T10:00");
  await s.at("2027-03-01T11:00");
  expect(s.runs).toHaveLength(1);
});
