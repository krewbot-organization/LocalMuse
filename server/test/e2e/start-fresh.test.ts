// Start fresh in the main chat: the assistant starts a new engine session with nothing carried over; a divider marks
// the place; the messages stay (listed and searchable); memory, workers and schedules are left alone.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { REAL_TOKEN, settle, startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ keepOpenMs: 30_000 });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
afterEach(() => settle(t), 30_000);
beforeEach(async () => {
  await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
  t.fake.reset();
  t.fake.fallback = () => ({ text: "Done." });
});

const sentToModel = () => JSON.stringify(t.fake.mainRequests.at(-1)!.body.messages);
const messagesOf = async (chatId: string) => (await t.host.call("messages.list", { chatId, limit: 200 })).messages;
const isDivider = (m: { parts: Array<{ type: string; card?: string }> }) =>
  m.parts.some((p) => p.type === "card" && p.card === "started_fresh");

describe("start fresh", () => {
  test("the next turn is a new session that knows nothing of the chat before; history, search and memory stay", async () => {
    const main = t.mainChatId;
    await t.host.call("memory.set", { page: "memory", text: "# MEMORY.md\n\n- Likes green tea\n" });
    t.fake.enqueue({ text: "Got it, locker 4417." }, { text: "Still 4417." });
    await t.ask(main, "my gym locker code is 4417");
    await t.ask(main, "remember the locker?");
    expect(sentToModel()).toContain("my gym locker code is 4417"); // the same session, before
    const before = t.app.services.chats.engineSession(main, "claude");
    expect(before).toBeDefined();

    expect(await t.host.call("chats.startFresh", {})).toEqual({ ok: true });
    expect(t.app.services.chats.engineSession(main, "claude")).toBeUndefined();

    t.fake.enqueue({ text: "I don't know your locker code." });
    await t.ask(main, "what's my locker code?");
    const fresh = sentToModel();
    expect(fresh).toContain("what's my locker code?");
    expect(fresh).not.toContain("4417");
    expect(fresh).not.toContain("This chat started before this session"); // no seed, no summary
    expect(t.app.services.chats.engineSession(main, "claude")).not.toBe(before);
    // Memory still loads and is unchanged.
    expect(JSON.stringify(t.fake.mainRequests.at(-1)!.body.messages[0])).toContain("Likes green tea");
    expect((await t.host.call("memory.get", { page: "memory" })).text).toBe("# MEMORY.md\n\n- Likes green tea\n");

    // The divider is stored between the old messages and the new, which all stay listed and searchable.
    const messages = await messagesOf(main);
    const at = messages.findIndex(isDivider);
    expect(at).toBeGreaterThan(0);
    expect(messages[at]!.author).toBe("system");
    expect(messages.slice(0, at).some((m) => textOf(m).includes("my gym locker code is 4417"))).toBe(true);
    expect(messages.slice(at + 1).some((m) => textOf(m).includes("what's my locker code?"))).toBe(true);
    const { hits } = await t.host.call("search.query", { q: "locker 4417" });
    expect(hits.some((h) => h.kind === "chat" && h.chatId === main)).toBe(true);

    // The session after the fresh start carries on as usual.
    t.fake.enqueue({ text: "ok" });
    await t.ask(main, "thanks");
    expect(sentToModel()).toContain("what's my locker code?");
    expect(sentToModel()).not.toContain("4417");
  }, 120_000);

  test("on OpenCode too, and a later switch of engine is seeded only with what came after the divider", async () => {
    const main = t.mainChatId;
    await t.host.call("settings.setModel", { provider: "anthropic", token: REAL_TOKEN });
    t.fake.enqueue({ text: "Noted: the cat is Miso." });
    await t.ask(main, "my cat is called Miso");
    await t.host.call("chats.startFresh", {});
    t.fake.enqueue({ text: "No idea." });
    await t.ask(main, "what's my cat called?");
    expect(sentToModel()).not.toContain("Miso");

    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    t.fake.enqueue({ text: "Seeded." });
    await t.ask(main, "and now?");
    const req = t.fake.mainRequests.at(-1)!;
    expect(req.lastUser).toContain("what's my cat called?");
    expect(JSON.stringify(req.body.messages)).not.toContain("Miso");
  }, 120_000);

  test("a reply under way is stopped first; the divider comes after it", async () => {
    const main = t.mainChatId;
    t.fake.enqueue({ text: "a b c d e f g h i j k l m n o p", chunkDelayMs: 500 });
    await t.host.call("messages.send", { chatId: main, text: "write me a long story" });
    const until = Date.now() + 15_000;
    while (!t.app.services.turns.isBusy(main) && Date.now() < until) await Bun.sleep(50);
    await t.host.call("chats.startFresh", {});
    expect(t.app.services.turns.isBusy(main)).toBe(false);
    const messages = await messagesOf(main);
    expect(isDivider(messages.at(-1)!)).toBe(true);
    expect(messages.at(-2)).toMatchObject({ author: "agent", status: "complete", error: "Stopped" });
  }, 60_000);

  test("refused, with words, while the chat's workers run; they're left alone", async () => {
    const main = t.mainChatId;
    t.fake.enqueue(
      {
        tools: [
          { name: "Agent", input: { description: "Slow job", prompt: "Count slowly.", subagent_type: "worker", run_in_background: true } },
        ],
      },
      { text: "Started a worker." },
    );
    t.fake.enqueueWorker({ text: "1 2 3 4 5 6 7 8", chunkDelayMs: 400 });
    const dividers = (await messagesOf(main)).filter(isDivider).length;
    await t.ask(main, "start a slow job");
    const worker = (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === main && w.state === "running");
    expect(worker).toBeDefined();
    await expect(t.host.call("chats.startFresh", {})).rejects.toThrow(/still working in this chat/);
    expect((await t.host.call("workers.list", {})).workers.find((w) => w.id === worker!.id)?.state).toBe("running");
    expect((await messagesOf(main)).filter(isDivider).length).toBe(dividers);
  }, 60_000);
});
