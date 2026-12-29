// The morning brief: a repeating task marked as the person's brief (create_schedule `brief`), so other unasked
// messages can tell it apart. Its runs are told to keep it short whatever its prompt says, a person has one at a
// time, and only a repeating task can be one.
import { afterEach, expect, test } from "bun:test";
import type { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { scheduleTools } from "../../src/mcp/tools/schedules.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { BRIEF_RULES, Schedules, type TaskTurns } from "../../src/schedules/schedules.ts";

const TZ = "Europe/Vienna";
const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).forEach((s) => s()));

function server() {
  const clock = { now: localToInstant("2027-03-01T07:00", TZ) }; // a Monday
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
  const briefs: string[] = [];
  const turns = {
    runScheduled: async (...a: unknown[]) => {
      briefs.push(a[3] as string);
      return { result: "done" };
    },
  } as unknown as TaskTurns;
  const schedules = new Schedules(db, new EventHub(db), chats, turns, () => clock.now);
  stops.push(() => schedules.stop());
  const call = (args: Record<string, unknown>) =>
    scheduleTools(schedules)
      .find((t) => t.name === "create_schedule")!
      .handler({ chatId: "c", timeZone: TZ } as McpCallContext, args as never);
  const morning = async () => {
    clock.now += 2 * 3600_000;
    await schedules.tick();
  };
  return { schedules, briefs, call, morning };
}

const BRIEF = { kind: "task", title: "Morning brief", prompt: "Today's calendar, new mail, what's due.", cron: "0 8 * * 1-5", brief: true };

test("the brief's runs are kept short whatever its prompt says; another task's aren't told so", async () => {
  const s = server();
  await s.call(BRIEF);
  await s.call({ kind: "task", title: "Shop check", prompt: "Look at the shop", cron: "0 8 * * *" });
  const [brief, other] = s.schedules.list();
  expect(s.schedules.isBrief(brief!.id)).toBe(true);
  expect(s.schedules.isBrief(other!.id)).toBe(false);
  await s.morning();
  expect(s.briefs.filter((b) => b.includes(BRIEF_RULES))).toHaveLength(1);
  expect(s.briefs.find((b) => b.includes("Look at the shop"))).not.toContain(BRIEF_RULES);
});

test("a person has one brief: a new one replaces theirs", async () => {
  const s = server();
  await s.call(BRIEF);
  await s.call({ ...BRIEF, cron: "30 7 * * 1-5" });
  const list = s.schedules.list();
  expect(list).toHaveLength(1);
  expect(s.schedules.isBrief(list[0]!.id)).toBe(true);
});

test("only a repeating task can be the brief", async () => {
  const s = server();
  for (const args of [
    { ...BRIEF, cron: undefined, at: "2027-03-02T08:00" },
    { kind: "reminder", title: "Brief", cron: "0 8 * * 1-5", brief: true },
    { ...BRIEF, watch: true },
  ]) {
    let refused = false;
    try {
      refused = !!(await s.call(args)).isError;
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
  }
  expect(s.schedules.list()).toHaveLength(0);
});
