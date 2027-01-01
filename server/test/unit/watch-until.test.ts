// A watch the user gave an end (`until`): once it passes, the watch is removed without another run and without a
// message, across a restart too. Its runs and the server's clock are played here.
import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase, SCHEMA, type Db } from "../../src/db/database.ts";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { scheduleTools } from "../../src/mcp/tools/schedules.ts";
import { endInstant, localToInstant } from "../../src/schedules/recurrence.ts";
import { Schedules, type TaskTurns } from "../../src/schedules/schedules.ts";

const TZ = "Europe/Vienna";
const at = (local: string) => localToInstant(local, TZ);
const cards: Array<{ schedule: { runs: number[] } }> = [];
const chats = {
  exists: () => true,
  askerOf: () => "",
  creatorOf: () => "",
  mainChatId: () => "c",
  parentOf: () => undefined,
  scheduleOf: () => undefined,
  addMessage: (_c: string, _r: string, parts: never[]) => (cards.push(...(parts.length ? parts : [{} as never])), {}),
  updateMessage: () => {},
} as unknown as ChatStore;

const stops: Array<() => void> = [];
afterEach(() => stops.splice(0).forEach((s) => s()));

function server(clock: { now: number }, db: Db = openDatabase(":memory:"), run: () => Promise<void> = async () => {}) {
  db.query("INSERT OR IGNORE INTO chats (id, kind, title, created_at, last_activity_at) VALUES ('c', 'main', 'c', 0, 0)").run();
  const runs: string[] = [];
  const told: string[] = [];
  const briefs: string[] = [];
  const reply = { report: "News" };
  const turns = {
    runScheduled: async (_chat: string, _id: string, title: string, brief: string) => {
      runs.push(title);
      briefs.push(brief);
      await run();
      return { result: "seen", reported: reply.report, accept: () => void told.push(title) };
    },
  } as unknown as TaskTurns;
  const events = new EventHub(db);
  const gone: string[] = [];
  events.subscribe((e) => {
    if (e.type === "schedule.deleted") gone.push(e.scheduleId);
  });
  const schedules = new Schedules(db, events, chats, turns, () => clock.now);
  stops.push(() => schedules.stop());
  const call = async (name: string, args: Record<string, unknown>) => {
    const tool = scheduleTools(schedules).find((t) => t.name === name)!;
    try {
      return (await tool.handler({ chatId: "c", timeZone: TZ } as McpCallContext, args as never)).text;
    } catch (err) {
      return String((err as Error).message);
    }
  };
  const watch = (more: Record<string, unknown> = {}) =>
    call("create_schedule", { kind: "task", title: "Low tide", prompt: "Tell me", cron: "0 9 * * *", watch: true, ...more });
  return { schedules, db, runs, told, briefs, reply, gone, call, watch, id: () => schedules.list()[0]!.id };
}

test("a date's whole day counts, a date-time's whole minute, in the user's time zone (clock changes too)", () => {
  expect(endInstant("2027-02-17", TZ)).toBe(at("2027-02-18T00:00") - 1);
  expect(endInstant("2027-03-28", TZ) - at("2027-03-28T00:00")).toBe(23 * 3600_000 - 1);
  expect(endInstant("2027-02-17T16:45", TZ)).toBe(at("2027-02-17T16:46") - 1);
  expect(() => endInstant("2027-02-30", TZ)).toThrow();
});

test("it runs through its last day, then goes by itself: no run, no message; a paused one too", async () => {
  const clock = { now: at("2027-02-15T12:00") };
  const s = server(clock);
  expect(await s.watch({ until: "2027-02-17" })).toContain("ends by itself after Feb 17, 2027, 11:59 PM");
  // The card's next runs stop at the end (the 16th and the 17th, not the 18th).
  expect(cards.at(-1)!.schedule.runs).toEqual([at("2027-02-16T09:00"), at("2027-02-17T09:00")]);
  await s.watch({ title: "Paused", until: "2027-02-17T10:00" });
  const paused = s.schedules.list()[1]!.id;
  await s.call("update_schedule", { id: paused, paused: true });
  const id = s.id();
  clock.now = at("2027-02-17T09:00") + 5;
  await s.schedules.tick();
  expect(s.runs).toEqual(["Low tide"]);
  expect(await s.call("list_schedules", {})).toContain("no more runs before its end");
  clock.now = at("2027-02-17T23:59");
  await s.schedules.tick();
  expect(s.gone).toEqual([paused]);
  clock.now = at("2027-02-18T09:00") + 5;
  await s.schedules.tick();
  expect(s.gone).toEqual([paused, id]);
  expect(s.runs).toHaveLength(1);
  expect(s.told).toHaveLength(1);
});

test("a run at the end's own minute still goes; one under way when the end passes finishes and reports, then the watch goes", async () => {
  const clock = { now: at("2027-02-16T12:00") };
  let finish = () => {};
  const s = server(clock, undefined, () => new Promise<void>((r) => (finish = r)));
  await s.watch({ until: "2027-02-17T09:00" });
  clock.now = at("2027-02-17T09:00") + 5;
  const run = s.schedules.tick();
  await Bun.sleep(5);
  expect(s.runs).toHaveLength(1);
  clock.now = at("2027-02-17T09:10");
  await s.schedules.tick();
  expect(s.gone).toHaveLength(0);
  finish();
  await run;
  expect(s.told).toEqual(["Low tide"]);
  expect(s.gone).toHaveLength(1);
});

test("a run still waiting for the chat's other task when the end passes doesn't start", async () => {
  const clock = { now: at("2027-02-16T12:00") };
  let finish = () => {};
  const s = server(clock, undefined, () => new Promise<void>((r) => (finish = r)));
  await s.watch({ title: "Long", watch: false });
  await s.watch({ until: "2027-02-17T09:00" });
  clock.now = at("2027-02-17T09:00") + 5;
  const run = s.schedules.tick();
  await Bun.sleep(5);
  clock.now = at("2027-02-17T09:10");
  finish();
  await run;
  expect(s.runs).toEqual(["Long"]);
  expect(s.schedules.list().map((x) => x.title)).toEqual(["Long"]);
});

test("a restart after the end: neither the missed run nor the one cut off goes, and the watch is gone; before it, both do", async () => {
  for (const [back, runs] of [
    ["2027-02-18T08:00", 0],
    ["2027-02-17T12:00", 1],
  ] as const) {
    const clock = { now: at("2027-02-16T12:00") };
    const first = server(clock);
    await first.watch({ until: "2027-02-17" });
    await first.watch({ title: "Cut off", cron: "30 9 * * *", until: "2027-02-17" });
    first.db.run("UPDATE schedules SET owed_at = ? WHERE title = 'Cut off'", [at("2027-02-16T09:30")]);
    first.schedules.stop();
    clock.now = at(back);
    // Cut off as often as it may be: past the end, that isn't said either.
    if (!runs) first.db.run("UPDATE schedules SET owed_tries = 2 WHERE title = 'Cut off'");
    const messages = cards.length;
    const again = server(clock, first.db);
    await again.schedules.resumeOwed();
    await again.schedules.tick();
    expect(again.runs.filter((r) => r === "Low tide")).toHaveLength(runs);
    expect(again.runs.includes("Cut off")).toBe(runs > 0);
    expect(again.schedules.list()).toHaveLength(runs * 2);
    // Before it, one notice: the cut-off run came a day late.
    const said = cards.slice(messages) as unknown as Array<{ notice: { text: string } }>;
    expect(said.map((c) => c.notice.text)).toEqual(runs ? [expect.stringContaining("“Cut off” was due Feb 16")] : []);
  }
});

test("a change moves or clears the end; other changes keep it; making it no watch, or a one-time one, drops it", async () => {
  const clock = { now: at("2027-02-15T12:00") };
  const s = server(clock);
  await s.watch({ until: "2027-02-17" });
  const id = s.id();
  expect(await s.call("update_schedule", { id, title: "Tide", cron: "0 10 * * *" })).toContain("after Feb 17");
  expect(await s.call("update_schedule", { id, until: "2027-02-20" })).toContain("after Feb 20");
  clock.now = at("2027-02-18T10:00") + 5;
  await s.schedules.tick();
  expect(s.runs).toHaveLength(1);
  // Copied from another tool's result, with its offset.
  expect(await s.call("update_schedule", { id, until: "2027-02-20T09:00Z" })).toContain("after Feb 20, 2027, 10:00 AM");
  expect(await s.call("update_schedule", { id, until: "" })).toContain("ongoing");
  clock.now = at("2027-03-30T12:00");
  await s.schedules.tick();
  expect(s.schedules.list()).toHaveLength(1);
  for (const change of [{ watch: false }, { at: "2027-05-21T16:45" }]) {
    await s.call("update_schedule", { id, watch: true, cron: "0 10 * * *", until: "2027-04-02" });
    expect(s.schedules.endsAt(id)).toBeDefined();
    await s.call("update_schedule", { id, ...change });
    expect(s.schedules.endsAt(id)).toBeUndefined();
  }
});

test("an end in the past, before the first run, unreadable, or on anything but a repeating watch is refused", async () => {
  const s = server({ now: at("2027-02-15T12:00") });
  expect(await s.watch({ until: "2027-02-14" })).toContain("already passed");
  expect(await s.watch({ until: "2027-02-15" })).toContain("before its first run");
  expect(await s.watch({ until: "next week" })).toContain("a local date like");
  expect(await s.watch({ until: "2027-02-20", watch: false })).toContain("Only a repeating watch");
  expect(await s.watch({ until: "2027-02-20", cron: undefined, at: "2027-02-16T09:00" })).toContain("Only a repeating watch");
  expect(s.schedules.list()).toHaveLength(0);
  expect(await s.watch({ until: "" })).toContain("ongoing");
  expect(await s.call("update_schedule", { id: s.id(), until: "2027-02-14" })).toContain("already passed");
});

test("a database from before: its watches stay as they were, with no end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "until-"));
  try {
    const path = join(dir, "db");
    const clock = { now: at("2027-02-15T12:00") };
    const old = server(clock, openDatabase(path));
    await old.watch();
    const before = old.schedules.list();
    old.schedules.stop();
    // Before ends_at (and quiet_since, limit_owed_at, the follows table, the facts' dates, the untrusted mark, the
    // unasked messages, the brief mark, the runs' history, and To-do's urgent day, answers and account notices, added after it).
    old.db.run("DROP TABLE promises");
    old.db.run("DROP TABLE account_notices");
    for (const c of ["urgent_day", "kind", "added_by", "kept", "said", "answered_at"])
      old.db.run(`ALTER TABLE tracking_items DROP COLUMN ${c}`);
    old.db.run("DROP INDEX chats_schedule");
    for (const c of ["due_at", "missed"]) old.db.run(`ALTER TABLE chats DROP COLUMN ${c}`);
    for (const c of ["fails", "fail_told_at", "late_told_at", "late_due_at", "late_ran_at", "late_missed", "late_off", "delayed_from"])
      old.db.run(`ALTER TABLE schedules DROP COLUMN ${c}`);
    old.db.run("ALTER TABLE schedules DROP COLUMN brief");
    old.db.run("DROP TABLE unasked_messages");
    old.db.run("ALTER TABLE schedules DROP COLUMN untrusted");
    for (const c of ["on_day", "yearly", "told_for", "quiet", "asker"]) old.db.run(`ALTER TABLE facts DROP COLUMN ${c}`);
    old.db.run("DROP TABLE follows");
    old.db.run("ALTER TABLE schedules DROP COLUMN limit_owed_at");
    old.db.run("ALTER TABLE schedules DROP COLUMN quiet_since");
    old.db.run("ALTER TABLE schedules DROP COLUMN ends_at");
    for (const i of ["messages_at", "messages_chat_at"]) old.db.run(`DROP INDEX ${i}`);
    old.db.run("ALTER TABLE feed_posts DROP COLUMN owner_only");
    for (const x of ["feed_topic_mentions", "feed_topics"]) old.db.run(`DROP TABLE ${x}`);
    old.db.run("ALTER TABLE schedules DROP COLUMN not_reached");
    old.db.run(`PRAGMA user_version = ${SCHEMA - 17}`);
    old.db.close();
    const now = server(clock, openDatabase(path));
    expect(now.schedules.list()).toEqual(before);
    expect(await now.call("list_schedules", {})).toContain("ongoing");
    clock.now = at("2030-01-01T00:00");
    await now.schedules.tick();
    expect(now.schedules.list()).toHaveLength(1);
    now.db.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("after many long reports a run's brief carries the last five, 800 characters each at most", async () => {
  const s = server({ now: at("2027-02-15T12:00") });
  await s.watch();
  for (let n = 1; n <= 9; n++) {
    s.reply.report = Array.from({ length: 16 }, (_, i) => `- Report ${n}, tide ${i + 1}: ${"low water by the pier ".repeat(20)}`).join(
      "\n",
    );
    s.schedules.runNow(s.id());
    while (s.told.length < n) await Bun.sleep(1);
  }
  const kept = s.briefs.at(-1)!.split("Already reported by this watch")[1]!.split("\n").slice(1);
  // The ninth run is shown the reports of the fourth to the eighth.
  expect(kept.map((l) => /Report \d+/.exec(l)![0])).toEqual([4, 5, 6, 7, 8].map((n) => `Report ${n}`));
  for (const line of kept) {
    expect(line.length).toBeLessThanOrEqual("- ".length + 800);
    expect(line).toEndWith(" and 6 more");
  }
});
