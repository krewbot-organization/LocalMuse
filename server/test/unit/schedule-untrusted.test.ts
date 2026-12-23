// A scheduled task written right after its chat read something from outside ran later as if the person had written
// it: its runs start as having read it, until the person rewrites it. An ongoing watch's runs that read something from
// outside mark the reports later runs are shown.
import { afterEach, expect, test } from "bun:test";
import type { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { scheduleTools } from "../../src/mcp/tools/schedules.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { Schedules, type TaskTurns } from "../../src/schedules/schedules.ts";

const TZ = "Europe/Vienna";
const DAY = 24 * 3600_000;
const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).forEach((s) => s()));

function server() {
  const clock = { now: localToInstant("2027-03-01T08:00", TZ) };
  const db = openDatabase(":memory:");
  db.query("INSERT OR IGNORE INTO chats (id, kind, title, created_at, last_activity_at) VALUES ('c', 'main', 'c', 0, 0)").run();
  const chats = {
    exists: () => true,
    creatorOf: () => "",
    askerOf: () => "",
    updateMessage: () => {},
    mainChatId: () => "c",
    parentOf: () => undefined,
    scheduleOf: () => undefined,
    addMessage: () => ({}),
  } as unknown as ChatStore;
  const runs: boolean[] = [];
  const next = { readsOutside: false, report: "", history: true };
  const turns = {
    // As the turn runner: a repeating task's next run is shown what its earlier runs did.
    earlierRuns: () => (next.history && runs.length ? "\n\nEarlier runs: done." : ""),
    runScheduled: async (...a: unknown[]) => {
      runs.push(a[7] === true);
      return { result: "done", untrusted: next.readsOutside || a[7] === true, ...(next.report ? { reported: next.report } : {}) };
    },
  } as unknown as TaskTurns;
  const schedules = new Schedules(db, new EventHub(db), chats, turns, () => clock.now);
  stops.push(() => schedules.stop());
  const outside = { read: false };
  const call = (name: string, args: Record<string, unknown>) =>
    scheduleTools(schedules, () => outside.read)
      .find((t) => t.name === name)!
      .handler({ chatId: "c", timeZone: TZ } as McpCallContext, args as never);
  const day = async () => {
    clock.now += DAY;
    await schedules.tick();
  };
  return { schedules, runs, next, outside, call, day };
}

test("a task written after its chat read something from outside runs as having read it, until the person rewrites it", async () => {
  const s = server();
  s.next.history = false; // its earlier runs aren't shown (their mark is the next test's)
  s.outside.read = true;
  await s.call("create_schedule", { kind: "task", title: "Morning check", prompt: "Look at the shop", cron: "0 9 * * *" });
  const id = s.schedules.list()[0]!.id;
  await s.day();
  expect(s.runs).toEqual([true]);
  // Its timing changed in a clean turn: the words are still the ones written then.
  s.outside.read = false;
  await s.call("update_schedule", { id, cron: "0 10 * * *" });
  await s.day();
  expect(s.runs).toEqual([true, true]);
  // The person's own rewrite (in Schedules, or a clean turn): clean again.
  s.schedules.update(id, { prompt: "Look at the shop's prices" });
  await s.day();
  expect(s.runs).toEqual([true, true, false]);
  // Reworded after reading something again: marked again.
  s.outside.read = true;
  await s.call("update_schedule", { id, title: "Price check" });
  await s.day();
  expect(s.runs.at(-1)).toBe(true);
});

test("a task written in a clean turn runs clean; a watch is shown reports of runs that read outside as such", async () => {
  const s = server();
  await s.call("create_schedule", {
    kind: "task",
    title: "Desk price",
    prompt: "Tell me if the desk is cheaper",
    cron: "0 9 * * *",
    watch: true,
  });
  await s.day();
  expect(s.runs).toEqual([false]);
  // A run that read a web page reports: the next run is shown that report.
  s.next.readsOutside = true;
  s.next.report = "The desk is 20 less.";
  await s.day();
  s.next.readsOutside = false;
  s.next.report = "";
  await s.day();
  expect(s.runs).toEqual([false, false, true]);
});

// A repeating task's next run is shown its earlier runs' results: one that read something from outside marks it.
test("a repeating task's run that read something from outside marks the runs after it", async () => {
  const s = server();
  await s.call("create_schedule", { kind: "task", title: "Inbox summary", prompt: "Summarise my inbox", cron: "0 9 * * *" });
  s.next.readsOutside = true;
  await s.day();
  s.next.readsOutside = false;
  await s.day();
  expect(s.runs).toEqual([false, true]);
});
