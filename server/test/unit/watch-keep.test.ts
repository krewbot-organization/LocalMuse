// An ongoing watch that has told the user nothing for 30 days says so once, with a notification, and goes on unless
// they say stop; asked again only after as long. Watches that reported, are paused, gone or have an end don't ask.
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
  const notes: string[] = [];
  const chats = {
    exists: () => true,
    creatorOf: () => "",
    askerOf: () => "",
    updateMessage: () => {},
    mainChatId: () => "c",
    parentOf: () => undefined,
    scheduleOf: () => undefined,
    addMessage: (_c: string, _r: string, parts: Array<{ card?: string; notice?: { text: string } }>) => {
      for (const p of parts) if (p.card === "notice") notes.push(p.notice!.text);
      return {};
    },
  } as unknown as ChatStore;
  const reply: { report?: string } = {};
  const turns = {
    runScheduled: async () => ({ result: "seen", ...(reply.report ? { reported: reply.report } : {}) }),
  } as unknown as TaskTurns;
  const events = new EventHub(db);
  const alerts: string[] = [];
  events.subscribe((e) => {
    if (e.type === "alert") alerts.push(e.body);
  });
  const schedules = new Schedules(db, events, chats, turns, () => clock.now);
  stops.push(() => schedules.stop());
  const call = (name: string, args: Record<string, unknown>) =>
    scheduleTools(schedules)
      .find((t) => t.name === name)!
      .handler({ chatId: "c", timeZone: TZ } as McpCallContext, args as never);
  const watch = async (title: string, more: Record<string, unknown> = {}) => {
    await call("create_schedule", { kind: "task", title, prompt: "Tell me", cron: "0 9 * * *", watch: true, ...more });
    return schedules.list().find((s) => s.title === title)!.id;
  };
  /** Days pass, a run each morning. */
  const days = async (n: number) => {
    for (let i = 0; i < n; i++) {
      clock.now += DAY;
      await schedules.tick();
    }
  };
  return { schedules, notes, alerts, reply, call, watch, days };
}

test("a quiet watch asks once after 30 days, with a notification, and again only 30 days later", async () => {
  const s = await server();
  await s.watch("Desk price");
  await s.days(29);
  expect(s.notes).toHaveLength(0);
  await s.days(2);
  expect(s.notes).toEqual([
    "Still watching “Desk price”: nothing to report in 30 days. It keeps checking until you say stop (or remove it in Schedules).",
  ]);
  expect(s.alerts).toEqual(s.notes);
  expect(s.schedules.list()).toHaveLength(1); // it goes on
  await s.days(28);
  expect(s.notes).toHaveLength(1);
  await s.days(2);
  expect(s.notes).toHaveLength(2);
});

test("a watch that reported starts its 30 days again", async () => {
  const s = await server();
  await s.watch("Desk price");
  await s.days(20);
  s.reply.report = "The desk is $40 now.";
  await s.days(1);
  s.reply.report = undefined;
  await s.days(15);
  expect(s.notes).toHaveLength(0);
  await s.days(16);
  expect(s.notes).toHaveLength(1);
});

test("a paused or removed watch, one with an end and one that ends once found never ask", async () => {
  const s = await server();
  const paused = await s.watch("Paused");
  await s.call("update_schedule", { id: paused, paused: true });
  const gone = await s.watch("Removed");
  await s.call("delete_schedule", { id: gone });
  await s.watch("Until summer", { until: "2027-08-31" });
  await s.watch("Their reply", { endsWhenFound: true });
  await s.days(40);
  await s.schedules.runNow(paused);
  expect(s.notes).toHaveLength(0);
  expect(s.alerts).toHaveLength(0);
});
