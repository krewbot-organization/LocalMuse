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

function server(who = { asker: "" }) {
  const clock = { now: localToInstant("2027-03-01T07:00", TZ) }; // a Monday
  const db = openDatabase(":memory:");
  db.query("INSERT OR IGNORE INTO chats (id, kind, title, created_at, last_activity_at) VALUES ('c', 'main', 'c', 0, 0)").run();
  const chats = {
    exists: () => true,
    creatorOf: () => who.asker,
    askerOf: () => who.asker,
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

test("a person has one brief: a new one replaces theirs, and the agent is told to say so", async () => {
  const s = server();
  await s.call(BRIEF);
  const r = await s.call({ ...BRIEF, title: "Early brief", cron: "30 7 * * 1-5" });
  expect(r.text).toContain('It replaced their earlier brief "Morning brief"');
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
    let refused: boolean;
    try {
      refused = !!(await s.call(args)).isError;
    } catch {
      refused = true;
    }
    expect(refused).toBe(true);
  }
  expect(s.schedules.list()).toHaveLength(0);
});

test("a brief made one-time or a watch is no longer the brief; a brief is always told", async () => {
  const s = server();
  await s.call(BRIEF);
  const id = s.schedules.list()[0]!.id;
  s.schedules.update(id, { watch: true });
  expect(s.schedules.isBrief(id)).toBe(false);
  await s.call(BRIEF);
  const again = s.schedules.list().find((x) => x.id !== id)!.id;
  s.schedules.update(again, { when: { at: "2027-03-02T08:00" } });
  expect(s.schedules.isBrief(again)).toBe(false);
  // The run ending says to tell only what a task looks for: a brief on a quiet day is told all the same.
  expect(BRIEF_RULES).toContain("always `Tell the user: yes`");
});

test("the owner's brief and a guest's are their own: neither replaces nor counts as the other's", async () => {
  const who = { asker: "" };
  const s = server(who);
  await s.call(BRIEF);
  const owners = s.schedules.list()[0]!.id;
  who.asker = "guest-1";
  expect(s.schedules.hasBrief("guest-1")).toBe(false);
  expect(s.schedules.isBriefIn(owners, "c")).toBe(false);
  const r = await s.call(BRIEF);
  expect(r.text).not.toContain("replaced");
  expect(s.schedules.list()).toHaveLength(2);
  expect(s.schedules.hasBrief("guest-1")).toBe(true);
  expect(s.schedules.hasBrief("")).toBe(true);
});
