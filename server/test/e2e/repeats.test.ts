// A run that makes the same failing call again and again (turns/repeats.ts, owner 2026-12-23), on the real engine
// with the scripted model: from the fourth time the call isn't run and its result says why; at the eighth the run
// stops, a chat's reply ending in the model's own words; a worker's and a scheduled run's fail, the scheduled one
// told once. Calls that wait on the user (a card) never count.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { join } from "node:path";
import type { EventEnvelope } from "../../src/protocol/events.ts";
import type { Schedule, ToolPart } from "../../src/protocol/models.ts";
import type { MainRequest } from "../../src/runtime/scripted-model.ts";
import { CUT_OFF } from "../../src/turns/tool-display.ts";
import { REPEAT_LAST_WORDS, REPEAT_NOTE, REPEAT_RESULT, STOP_QUICK, STOP_SAME, WORDS_ONLY } from "../../src/turns/repeats.ts";
import { settle, startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

let t: TestServer;
/** The server's clock: scheduled runs come due when it's moved on. */
let now = Date.now();
beforeAll(async () => {
  t = await startTestServer({ clock: () => now });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(async () => {
  await settle(t);
  t.fake.reset();
});

const missing = (name: string) => ({ name: "Read", input: { file_path: join(t.home, `no-such-${name}.txt`) } });
const LAST = "I couldn't read the file, so nothing is done yet.";
/** The model: the same call over and over, until it's asked for its last words. */
const loop = (...calls: Array<{ name: string; input: Record<string, unknown> }>) => {
  let i = 0;
  return (req: MainRequest) => (req.lastUser.includes(REPEAT_LAST_WORDS) ? { text: LAST } : { tools: [calls[i++ % calls.length]!] });
};
const tools = (m: { parts: unknown[] }) => m.parts.filter((p): p is ToolPart => (p as ToolPart).type === "tool");

describe("repeated failing calls", () => {
  test("a chat: refused with the reason from the fourth, stopped at the eighth, the reply in the model's own words; the next message starts afresh", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Loop" });
    t.fake.route = loop(missing("a"));
    const reply = await t.ask(chat.id, "read my file");
    expect(reply.status).toBe("complete");
    expect(textOf(reply)).toContain(LAST);
    expect(reply.error).toBeUndefined();
    const calls = tools(reply);
    // The stop lands while the engine may already be asking for its next step: one more call can start, and is never
    // run: refused as a repeat, refused because only words are taken now (the engine hands it on in the last-words
    // request), or cut off by the stop before it runs (shown as not finished; the engine's own "rejected" result for
    // it may come after, and is shown then).
    expect(calls.length).toBeGreaterThanOrEqual(STOP_SAME);
    expect(calls.length).toBeLessThanOrEqual(STOP_SAME + 1);
    const refused = (c: ToolPart) => String(c.output).includes("Not run: you've made this exact call");
    const rejected = (c: ToolPart) => String(c.output).startsWith("The user doesn't want to proceed with this tool use.");
    const notRun = (c: ToolPart) =>
      refused(c) || (c.status === "error" && (c.output === CUT_OFF || String(c.output).includes(WORDS_ONLY) || rejected(c)));
    expect(calls.slice(3, STOP_SAME).every(refused)).toBe(true);
    expect(
      calls
        .slice(STOP_SAME)
        .filter((c) => !notRun(c))
        .map((c) => ({ status: c.status, output: c.output })),
    ).toEqual([]);
    expect(t.fake.mainRequests.filter((r) => r.lastUser.includes(REPEAT_LAST_WORDS)).length).toBe(1);

    t.fake.route = undefined;
    t.fake.enqueue({ tools: [missing("a")] }, { text: "Still not there." });
    const next = await t.ask(chat.id, "try once more");
    expect(textOf(next)).toBe("Still not there.");
    expect(String(tools(next)[0]!.output)).not.toContain("Not run");
  }, 120_000);

  test("two failing calls taking turns stop the turn too", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Two loops" });
    t.fake.route = loop(missing("a"), missing("b"));
    const reply = await t.ask(chat.id, "read both");
    expect(textOf(reply)).toContain(LAST);
    expect(tools(reply).length).toBeLessThanOrEqual(2 * STOP_SAME);
  }, 120_000);

  test("the same answer again and again within seconds: a line from the fifth, the turn stopped at twenty", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Same page" });
    t.fake.route = loop({ name: "Bash", input: { command: "echo still the same page", description: "Look again" } });
    const reply = await t.ask(chat.id, "watch the page");
    expect(textOf(reply)).toContain(LAST);
    const calls = tools(reply);
    expect(calls.length).toBeGreaterThanOrEqual(STOP_QUICK + 1);
    expect(calls.length).toBeLessThanOrEqual(STOP_QUICK + 2);
    // Every look ran; from the fifth the model was told nothing had changed.
    expect(calls.every((c) => !String(c.output ?? "").includes("Not run"))).toBe(true);
    // Claude Code passes the line on after the call's result.
    const told = t.fake.mainRequests.map((r) => JSON.stringify(r.body.messages.slice(-2)).includes("nothing has changed"));
    expect(told.slice(0, 4)).toEqual([false, false, false, false]);
    expect(told[5]).toBe(true);
  }, 120_000);

  test("a call that waits on a card, five times, isn't counted: it runs each time and the turn ends as usual", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Cards" });
    const push = { name: "Bash", input: { command: "git push origin main" } };
    t.fake.enqueue(
      { tools: [push] },
      { tools: [push] },
      { tools: [push] },
      { tools: [push] },
      { tools: [push] },
      { text: "Waiting for you." },
    );
    const reply = await t.ask(chat.id, "push it");
    expect(textOf(reply)).toBe("Waiting for you.");
    expect(reply.error).toBeUndefined();
    expect(tools(reply).every((c) => !String(c.output ?? "").includes("Not run"))).toBe(true);
  }, 120_000);

  test("a worker that repeats a failing call fails with the note", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Worker loop" });
    t.fake.enqueue(
      {
        tools: [
          { name: "Agent", input: { description: "Read it", prompt: "Read the file.", subagent_type: "worker", run_in_background: true } },
        ],
      },
      { text: "Started." },
    );
    const w = loop(missing("w"));
    t.fake.enqueueWorker(...Array.from({ length: 2 * STOP_SAME }, () => w));
    t.fake.fallback = () => ({ text: "Noted." });
    await t.ask(chat.id, "have a worker read it");
    const worker = await until(
      "the worker's end",
      () => t.app.services.chats.workers().find((w) => w.chatId === chat.id && w.state !== "running"),
      60_000,
    );
    expect(worker.state).toBe("failed");
    const run = t.app.services.chats.workerRun(worker.id)!;
    expect(run.error).toBe(REPEAT_NOTE);
  }, 120_000);

  test("a scheduled run stopped for repeating is told once, not on every run; Run now is told", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Scheduled loop" });
    t.fake.enqueue({
      tools: [
        { name: "mcp__krewbot__create_schedule", input: { kind: "task", title: "Daily read", prompt: "Read the file", cron: "0 9 * * *" } },
      ],
    });
    const created = t.host.waitFor((e) => e.type === "schedule.upserted" && e.schedule.title === "Daily read", 60_000);
    await t.ask(chat.id, "every day, read the file");
    const s = ((await created) as Extract<EventEnvelope, { type: "schedule.upserted" }>).schedule as Schedule;
    const told = () => t.fake.mainRequests.filter((r) => r.lastUser.includes('The scheduled task "Daily read"')).length;
    // Its first run, the next one when it's due, then the person's Run now.
    for (const [run, tells] of [
      ["due", 1],
      ["due", 0],
      ["now", 1],
    ] as const) {
      t.fake.reset();
      const step = loop(missing("s"));
      t.fake.enqueueWorker(...Array.from({ length: 2 * STOP_SAME }, () => step));
      const before = told();
      if (run === "now") await t.host.call("schedules.runNow", { id: s.id });
      else {
        const due = t.app.services.db.query("SELECT next_run_at FROM schedules WHERE id = ?").get(s.id) as { next_run_at: number };
        now = due.next_run_at + 1_000;
        await t.app.services.schedules.tick();
      }
      await until("the run's end", () => !t.app.services.chats.workers().some((w) => w.state === "running"), 60_000);
      await t.app.services.turns.idle(chat.id);
      await Bun.sleep(500);
      await t.app.services.turns.idle(chat.id);
      const row = t.app.services.db.query("SELECT last_result FROM schedules WHERE id = ?").get(s.id) as { last_result: string };
      expect(row.last_result).toBe(REPEAT_RESULT);
      expect(told() - before).toBe(tells);
    }
  }, 180_000);
});
