// One lifecycle for every chat (workers D33, decided 2026-11-21): a chat's Claude engine process stays open
// between replies and closes after model.keepOpenMinutes idle; Stop ends the reply, not the process; a turn
// that needs something else (new instructions, memory, model, sandbox) gets a new process on the same session.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

// Open long enough that a slow machine (CI) never sees a process close between two steps of a test; the test of the
// idle close runs its own server with a short time (KEEP_OPEN_MS).
const KEEP_OPEN_MS = 1_500;
let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ keepOpenMs: 30_000 });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

type Lives = Map<string, { sessionId?: string }>;
const lives = (s = t) => (s.app.services.turns as unknown as { env: { runtime(): { lives: Lives } } }).env.runtime().lives;
const open = (s = t) => (s.app.services.turns as unknown as { open: Map<string, { token: string }> }).open;
const until = async (what: string, ok: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
};
const systemOf = (body: any) => (Array.isArray(body.system) ? body.system.map((b: any) => b.text).join("\n") : String(body.system ?? ""));

describe("a chat's engine process", () => {
  test("stays open between replies: the second reply runs in the same process and session", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Warm" });
    t.fake.enqueue({ text: "one" }, { text: "two" });
    await t.ask(chat.id, "first");
    const first = lives().get(chat.id);
    expect(first).toBeDefined();
    const token = open().get(`claude ${chat.id}`)!.token;
    expect(t.app.services.mcp.turnOf(token)).toBeDefined(); // kept for the next reply
    const turnBefore = t.app.services.mcp.turnOf(token);

    const reply = await t.ask(chat.id, "second");
    expect(reply.parts.some((p) => p.type === "text" && p.text.includes("two"))).toBe(true);
    expect(lives().get(chat.id)).toBe(first);
    expect(open().get(`claude ${chat.id}`)!.token).toBe(token);
    expect(t.app.services.mcp.turnOf(token)).not.toBe(turnBefore); // each reply is its own turn
  }, 60_000);

  test("closes after keepOpen idle; its token goes with it; the next reply opens a new one", async () => {
    const s = await startTestServer({ keepOpenMs: KEEP_OPEN_MS });
    try {
      const { chat } = await s.host.call("chats.create", { title: "Idle" });
      s.fake.enqueue({ text: "one" }, { text: "two" });
      await s.ask(chat.id, "first");
      const first = lives(s).get(chat.id)!;
      const token = open(s).get(`claude ${chat.id}`)!.token;
      // Open, it counts as work (hosted: the machine stays up until it closes).
      expect((s.app.services.clock as unknown as { busy(): string[] }).busy()).toContain(`chat ${chat.id} open`);
      await until("the process to close", () => !lives(s).has(chat.id), KEEP_OPEN_MS + 8_000);
      expect((s.app.services.clock as unknown as { busy(): string[] }).busy()).not.toContain(`chat ${chat.id} open`);
      expect(open(s).has(`claude ${chat.id}`)).toBe(false);
      expect(s.app.services.mcp.turnOf(token)).toBeUndefined();

      const reply = await s.ask(chat.id, "second");
      expect(reply.status).toBe("complete");
      const again = lives(s).get(chat.id)!;
      expect(again).not.toBe(first);
      expect(again.sessionId).toBe(first.sessionId); // the same conversation, resumed
    } finally {
      await s.stop();
    }
  }, 60_000);

  test("Stop ends the reply, not the process; the next reply runs in it", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Stop" });
    t.fake.enqueue({ text: "warm" });
    await t.ask(chat.id, "warm up");
    const live = lives().get(chat.id);

    t.fake.enqueue(
      { text: "A long answer that streams out slowly, word by word, so it can be stopped.", chunkDelayMs: 300 },
      { text: "after" },
    );
    await t.host.call("messages.send", { chatId: chat.id, text: "go slow" });
    await until("the reply to start", () => t.app.services.turns.isBusy(chat.id));
    await Bun.sleep(600);
    t.app.services.turns.cancel(chat.id);
    await t.app.services.turns.idle(chat.id);
    expect(lives().get(chat.id)).toBe(live);

    const reply = await t.ask(chat.id, "and now?");
    expect(reply.parts.some((p) => p.type === "text" && p.text.includes("after"))).toBe(true);
    expect(lives().get(chat.id)).toBe(live);
  }, 60_000);

  test("a new MEMORY.md: the next reply gets a new process, on the same session, with it in its instructions", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Prompt" });
    t.fake.enqueue({ text: "one" });
    await t.ask(chat.id, "first");
    const first = lives().get(chat.id)!;

    writeFileSync(join(t.app.services.paths.memory, "MEMORY.md"), "# MEMORY.md\n\n- My dog is called Pepper.\n");
    let saw = "";
    t.fake.enqueue((req) => {
      saw = systemOf(req.body);
      return { text: "two" };
    });
    await t.ask(chat.id, "second");
    expect(saw).toContain("Pepper");
    const again = lives().get(chat.id)!;
    expect(again).not.toBe(first);
    expect(again.sessionId).toBe(first.sessionId);
  }, 60_000);

  test("a skill added between replies: the next reply gets a new process that has it", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Skill" });
    t.fake.enqueue({ text: "one" });
    await t.ask(chat.id, "first");
    const first = lives().get(chat.id)!;

    const dir = join(t.app.services.paths.skills, "pepper-walks");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: pepper-walks\ndescription: Plans Pepper's walks\n---\nPlan the walk.\n");
    let saw = "";
    t.fake.enqueue((req) => {
      saw = JSON.stringify(req.body);
      return { text: "two" };
    });
    await t.ask(chat.id, "second");
    expect(saw).toContain("pepper-walks");
    expect(lives().get(chat.id)).not.toBe(first);
  }, 60_000);

  test("a reply that starts while the chat's process is closing gets a new one, and KrewBot's tools work then and after", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Closing" });
    t.fake.enqueue({ text: "warm" });
    await t.ask(chat.id, "warm up");
    const calls = () =>
      t.fake.enqueue({ tools: [{ name: "mcp__krewbot__settings_get", input: {} }] }, (req) => ({ text: req.toolResults.at(-1)!.text }));

    // Closing (as when full access is turned off), and a reply right behind it.
    (t.app.services.turns as unknown as { env: { runtime(): { closeAll(): void } } }).env.runtime().closeAll();
    calls();
    const during = await t.ask(chat.id, "settings?");
    expect(textOf(during)).toContain("assistant");
    // The old process is gone by now; the new one's token must still work.
    await Bun.sleep(6_000);
    calls();
    expect(textOf(await t.ask(chat.id, "settings again?"))).toContain("assistant");
  }, 60_000);

  test("a test client's wait still pending when it closes never fails a later test (2026-11-22)", async () => {
    const c = await t.connect(t.baseUrl, readFileSync(t.app.hostTokenPath, "utf8"));
    let settled = false;
    c.waitFor(() => false, 200).then(
      () => (settled = true),
      () => (settled = true),
    );
    c.close();
    await Bun.sleep(500);
    expect(settled).toBe(false);
  });
});
