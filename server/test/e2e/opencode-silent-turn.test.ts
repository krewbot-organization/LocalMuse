// The silence rule on OpenCode, with a message waiting behind a reply the agent starts on its own (a worker's result):
// the message itself reaches the model, however that reply ends.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({
    provider: "anthropic",
    keepOpenMs: 60_000,
    stuck: { silentAfterMs: 5000, checkEveryMs: 250, silentRetries: 2 },
  });
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => {
  t.fake.reset();
  t.fake.fallback = () => ({ text: "Done." });
});

const until = async (what: string, ok: () => boolean) => {
  const end = Date.now() + 30_000;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
};
const startWorker = { tools: [{ name: "subagent", input: { description: "Count", prompt: "Count.", agent: "worker" } }] };
const never = { text: "never", hangMs: 30_000 };
/** A message whose turn is still being set up when a worker's result comes in: it waits behind the reply to that result. */
const queuedBehind = async (chatId: string) => {
  t.fake.enqueueWorker({ text: "Three.", hangMs: 1_500 });
  await t.ask(chatId, "count in the background");
  const engine = (t.app.services.turns as unknown as { env: { runtime(): object } }).env.runtime() as {
    guardOn(oc: unknown): Promise<boolean>;
    chats: Map<string, { chatId: string; wake?: unknown }>;
  };
  const guardOn = engine.guardOn;
  engine.guardOn = async (oc) => {
    engine.guardOn = guardOn;
    await until("the result waking the agent", () => [...engine.chats.values()].some((c) => c.chatId === chatId && !!c.wake));
    return guardOn.call(engine, oc);
  };
  await t.host.call("messages.send", { chatId, text: "and this?" });
  await until("the result reaching the model", () => t.fake.mainRequests.length === 3);
};

test("a message behind a worker's result that's never answered is sent itself, not \"continue\"", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Behind a silent one" });
  t.fake.enqueue(startWorker, { text: "Counting." }, never, { text: "Mine." });
  await queuedBehind(chat.id);
  await t.app.services.turns.idle(chat.id);
  expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("and this?");
  const reply = (await t.host.call("messages.list", { chatId: chat.id })).messages.at(-1)!;
  expect(textOf(reply)).toBe("Mine.");
}, 90_000);

test("a message stopped behind a worker's result: the next one tells the agent of it", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Stopped behind one" });
  t.fake.enqueue(startWorker, { text: "Counting." }, never, { text: "Both." });
  await queuedBehind(chat.id);
  await Bun.sleep(300);
  t.app.services.turns.cancel(chat.id);
  await t.app.services.turns.idle(chat.id);
  await t.ask(chat.id, "go on");
  // OpenCode keeps what was missed as its own message, before this one.
  expect(JSON.stringify(t.fake.mainRequests.at(-1))).toContain("and this?");
  expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("go on");
}, 90_000);

const runtime = () =>
  (t.app.services.turns as unknown as { env: { runtime(): object } }).env.runtime() as {
    guardOn(oc: unknown): Promise<boolean>;
    running: {
      client: {
        session: { switchModel(o: unknown): Promise<unknown> };
      };
    };
  };

test("a message stopped while its turn is set up: the next one tells the agent of it", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Stopped in setup" });
  await t.ask(chat.id, "hi there");
  const engine = runtime();
  const guardOn = engine.guardOn;
  engine.guardOn = async (oc) => {
    engine.guardOn = guardOn;
    t.app.services.turns.cancel(chat.id);
    return guardOn.call(engine, oc);
  };
  await t.host.call("messages.send", { chatId: chat.id, text: "and this?" });
  await t.app.services.turns.idle(chat.id);
  expect(t.fake.mainRequests).toHaveLength(1);
  await t.ask(chat.id, "go on");
  expect(JSON.stringify(t.fake.mainRequests.at(-1))).toContain("and this?");
}, 60_000);

test("a message stopped as its new session is set up: the next one tells of it and of the chat before", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Stopped in a new session" });
  await t.ask(chat.id, "hi there");
  t.app.services.chats.clearEngineSession(chat.id, "opencode");
  const { session } = runtime().running.client;
  const switchModel = session.switchModel;
  session.switchModel = async (o) => {
    session.switchModel = switchModel;
    t.app.services.turns.cancel(chat.id);
    return switchModel.call(session, o);
  };
  await t.host.call("messages.send", { chatId: chat.id, text: "and this?" });
  await t.app.services.turns.idle(chat.id);
  expect(t.fake.mainRequests).toHaveLength(1);
  await t.ask(chat.id, "go on");
  const last = JSON.stringify(t.fake.mainRequests.at(-1));
  expect(last).toContain("hi there");
  expect(last).toContain("and this?");
}, 60_000);

test("a message stopped as a lost session is replaced: the next one tells of it and of the chat before", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Stopped as its session is replaced" });
  await t.ask(chat.id, "hi there");
  const { session } = runtime().running.client;
  // One OpenCode doesn't have (any more).
  const real = t.app.services.chats.engineSession(chat.id, "opencode")!;
  t.app.services.chats.setEngineSession(chat.id, "opencode", real.slice(0, -4) + "gone");
  const switchModel = session.switchModel;
  session.switchModel = async (o) => {
    session.switchModel = switchModel;
    t.app.services.turns.cancel(chat.id);
    return switchModel.call(session, o);
  };
  await t.host.call("messages.send", { chatId: chat.id, text: "and this?" });
  await t.app.services.turns.idle(chat.id);
  expect(t.fake.mainRequests).toHaveLength(1);
  await t.ask(chat.id, "go on");
  const last = JSON.stringify(t.fake.mainRequests.at(-1));
  expect(last).toContain("hi there");
  expect(last).toContain("and this?");
}, 60_000);

test("a message stopped as OpenCode restarts for its guard: it says Stopped, and the next one tells of it", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Stopped as OpenCode restarts" });
  await t.ask(chat.id, "hi there");
  const engine = runtime();
  const guardOn = engine.guardOn;
  engine.guardOn = async () => {
    engine.guardOn = guardOn;
    t.app.services.turns.cancel(chat.id);
    return false;
  };
  await t.host.call("messages.send", { chatId: chat.id, text: "and this?" });
  await t.app.services.turns.idle(chat.id);
  const { messages } = await t.host.call("messages.list", { chatId: chat.id, limit: 50 });
  expect(messages.at(-1)!.error).toBe("Stopped");
  await t.ask(chat.id, "go on");
  expect(JSON.stringify(t.fake.mainRequests.at(-1))).toContain("and this?");
}, 60_000);
