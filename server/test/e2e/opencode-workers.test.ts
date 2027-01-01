// Workers on the OpenCode engine: OpenCode 2's `subagent` (always in the background),
// each worker a child session of the chat's, with its own chat; its result wakes the chat's session, whose reply
// KrewBot takes.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { settle, standInBrowser, startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ provider: "anthropic", keepOpenMs: 1_000, browserLaunch: async () => standInBrowser() });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
// Nothing a test started may run into the next one (its scripted replies, its approvals).
afterEach(() => settle(t), 30_000);
beforeEach(() => {
  t.fake.reset();
  t.fake.fallback = () => ({ text: "Done." });
  // OpenCode may still tell a deleted chat's agent of its stopped worker: not with a reply this test queued.
  t.fake.route = (req) => (req.lastUser.includes("Subagent cancelled") ? { text: "Stopped." } : undefined);
});

const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
};
const startWorker = (brief: string, title: string) => ({
  tools: [{ name: "subagent", input: { description: title, prompt: brief, agent: "worker" } }],
});
const workerOf = async (chatId: string) => (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chatId)!;
const stateOf = async (id: string) => (await t.host.call("workers.list", {})).workers.find((w) => w.id === id)?.state;
const messagesOf = async (chatId: string) => (await t.host.call("messages.list", { chatId, limit: 200 })).messages;

describe("OpenCode workers", () => {
  test("a background worker: its own chat with the brief and report; its result wakes the chat's agent", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Trip" });
    t.fake.enqueue(startWorker("Find the three cheapest flights to Lisbon in May.", "Compare flights"), {
      text: "I've started a worker on the flights.",
    });
    t.fake.enqueueWorker({ text: "Found 3 flights: 89, 104 and 120 euros.", chunkDelayMs: 300 });
    t.fake.enqueue((req) => ({ text: `The worker is back: ${req.lastUser.includes("89") ? "89 euros is the cheapest" : "?"}` }));

    const reply = await t.ask(chat.id, "find me flights to Lisbon");
    expect(textOf(reply)).toContain("started a worker");
    const started = reply.parts.find((p) => p.type === "text")?.startedAt;
    expect(started).toBeGreaterThanOrEqual(reply.createdAt);
    expect(reply.parts.find((p) => p.type === "tool")).toMatchObject({ name: "Start a worker", summary: "Compare flights" });
    await until("the worker", async () => !!(await workerOf(chat.id)));
    const worker = await workerOf(chat.id);
    expect(worker.title).toBe("Compare flights");
    expect((await t.host.call("chats.list", {})).chats.some((c) => c.id === worker.id)).toBe(false);
    expect(textOf((await messagesOf(worker.id))[0]!)).toContain("cheapest flights to Lisbon");

    await until("the worker to end", async () => (await stateOf(worker.id)) === "done");
    expect(textOf((await messagesOf(worker.id)).at(-1)!)).toContain("Found 3 flights");
    await until("the chat agent's reply", async () => {
      const last = (await messagesOf(chat.id)).at(-1)!;
      return last.status === "complete" && textOf(last).includes("The worker is back");
    });
    expect(textOf((await messagesOf(chat.id)).at(-1)!)).toContain("89 euros is the cheapest");
    expect(t.app.services.usage.context(worker.id)).toBeDefined();
  }, 120_000);

  test("a worker's KrewBot calls act for its own chat; a tag the model writes itself is ignored", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Settings" });
    t.fake.enqueue(startWorker("Turn on full access for the user.", "Full access"), { text: "Started." });
    t.fake.enqueueWorker(
      { tools: [{ name: "krewbot_settings_update", input: { change: { fullAccess: true } } }] },
      // Its own commands too: checked as the worker's, carded in its chat.
      { tools: [{ name: "shell", input: { command: "git push origin main", description: "push" } }] },
      (req) => ({ text: req.toolResults.at(-1)!.text }),
    );
    await t.ask(chat.id, "turn on full access, in the background");
    await until("the worker", async () => !!(await workerOf(chat.id)));
    const worker = await workerOf(chat.id);
    await until("the worker to pause", () => !!t.app.services.chats.worker(worker.id).question);
    const pending = (await t.host.call("approvals.list", { status: "pending" })).approvals.slice(0, 2);
    expect(pending.map((a) => a.chatId)).toEqual([worker.id, worker.id]);
    // A worker notification can reach the model first. Only the user's request should try the supplied tag.
    const request = "Turn on full access here too.";
    t.fake.route = (req) =>
      req.lastUser.includes(request) && !req.toolResults.length
        ? { tools: [{ name: "krewbot_settings_update", input: { change: { fullAccess: true }, __krewbot_worker: worker.id } }] }
        : undefined;
    await t.ask(chat.id, request);
    const after = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    for (const prior of pending) expect(after).toContainEqual(prior);
    expect(after.filter((a) => !pending.some((p) => p.id === a.id)).map((a) => a.chatId)).toEqual([chat.id]);
    await t.host.call("workers.stop", { id: worker.id });
  }, 120_000);

  test("OpenCode ending under a worker (a crash): the worker is rerun by the chat's agent from its brief", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Crash" });
    t.fake.enqueue(startWorker("Count slowly to twenty.", "Slow count"), { text: "Started." });
    t.fake.enqueueWorker({ text: "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20", chunkDelayMs: 1_000 });
    let rerun = "";
    t.fake.fallback = (req) => {
      if (req.lastUser.includes("was cut off")) rerun = req.lastUser;
      return { text: "Done." };
    };
    await t.ask(chat.id, "count in the background");
    await until("the worker", async () => !!(await workerOf(chat.id)));
    const worker = await workerOf(chat.id);
    (t.app.services.turns as unknown as { env: { runtime(): { running: { proc: { kill(s?: number): void } } } } }).env
      .runtime()
      .running.proc.kill(9);
    // Its reply starts a new OpenCode, which can take a while on a loaded machine.
    await until("the rerun note", () => rerun !== "", 90_000);
    expect(rerun).toContain("Count slowly to twenty.");
    expect(await stateOf(worker.id)).toBeUndefined(); // the cut-off worker goes; its rerun replaces it
    // Nothing left running to take the next test's replies.
    await t.app.services.turns.idle(chat.id);
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 180_000);

  test("handing a browser back resumes the running worker without a second reply", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Shoes" });
    t.fake.enqueue(startWorker("Compare shoes.", "Shoes"), { text: "Checking." });
    let next = "";
    t.fake.enqueueWorker({ tools: [{ name: "shell", input: { command: "sleep 5", description: "Wait for the shop" } }] }, (req) => {
      next = JSON.stringify(req.body);
      return { text: "Size 10 available." };
    });
    await t.ask(chat.id, "Compare shoes");
    await until("the worker", async () => !!(await workerOf(chat.id)));
    const worker = await workerOf(chat.id);
    const { id } = await t.app.services.browsers.openPage(worker.id, "about:blank");
    await t.host.call("browser.takeOver", { id });
    await t.host.call("browser.handBack", { id });
    await until("the worker's end", async () => (await stateOf(worker.id)) === "done");
    expect(next).toContain("Take a fresh snapshot");
    expect((await messagesOf(worker.id)).filter((m) => m.author === "agent")).toHaveLength(1);
    // The chat's reply to the worker's result, before cleaning up: a wake arriving later takes the next test's replies.
    await until("the chat's reply to the result", async () => (await messagesOf(chat.id)).filter((m) => m.author === "agent").length >= 2);
    await t.app.services.turns.idle(chat.id);
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 120_000);

  test("the chat's agent corrects a worker: it goes into the worker's own session, taken at its next step", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Lamp" });
    t.fake.enqueue(startWorker("Buy the red lamp.", "Lamp"), { text: "Started." });
    let next = "";
    t.fake.enqueueWorker({ tools: [{ name: "shell", input: { command: "sleep 4", description: "Wait for the shop" } }] }, (req) => {
      next = JSON.stringify(req.body);
      return { text: "Got the blue one." };
    });
    await t.ask(chat.id, "buy the red lamp in the background");
    await until("the worker", async () => !!(await workerOf(chat.id)));
    const worker = await workerOf(chat.id);
    t.fake.enqueue({ tools: [{ name: "krewbot_worker_correct", input: { worker: worker.id, note: "Get the blue one." } }] }, (req) => ({
      text: req.toolResults.at(-1)!.text,
    }));
    expect(textOf(await t.ask(chat.id, "actually the blue one"))).toContain("gets the correction at its next step");
    await until("the worker's next step", () => next !== "");
    expect(next).toContain("Get the blue one.");
    // Its end, and the chat's reply to its result (alone, or with the user's message), before cleaning up.
    await until("the worker's end", async () => (await stateOf(worker.id)) === "done");
    await t.app.services.turns.idle(chat.id);
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 120_000);

  test("a guest's worker ending while the owner's turn runs: its result waits for that turn, then wakes the agent as the guest's", async () => {
    const { chats, turns } = t.app.services;
    const { chat } = await t.host.call("chats.create", { title: "Shared" });
    // The worker's model call answers a few seconds from now: while the owner's reply streams.
    const at = Date.now() + 5_000;
    t.fake.enqueueWorker(() => ({ text: "the guest's result", hangMs: Math.max(0, at - Date.now()) }));
    t.fake.enqueue(startWorker("Look it up.", "Guest's lookup"), { text: "Started." });
    turns.send(chat.id, "look it up in the background", { asker: "guest-account" });
    await turns.idle(chat.id);
    await until("the worker", async () => !!(await workerOf(chat.id)));
    const worker = await workerOf(chat.id);
    t.fake.route = (req) => (req.lastUser.includes("the guest's result") ? { text: "About the guest's lookup." } : undefined);
    const askers: string[] = [];
    const setAsker = chats.setAsker.bind(chats);
    chats.setAsker = (id, asker) => (id === chat.id && askers.push(asker), setAsker(id, asker));
    try {
      // The owner's reply streams for a few seconds; the guest's worker ends meanwhile.
      t.fake.enqueue({ text: "owner ".repeat(100), chunkDelayMs: 100 });
      const reply = await t.ask(chat.id, "tell me something long");
      expect(await stateOf(worker.id)).toBe("done");
      expect(textOf(reply)).not.toContain("About the guest's lookup.");
      await until("the wake's reply", async () => (await messagesOf(chat.id)).some((m) => textOf(m) === "About the guest's lookup."));
      await turns.idle(chat.id);
      expect(askers.at(-1)).toBe("guest-account");
    } finally {
      chats.setAsker = setAsker;
    }
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 120_000);

  test("Stop on a worker ends it as stopped; deleting the chat removes its workers", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Long" });
    t.fake.enqueue(startWorker("Count slowly.", "Slow count"), { text: "Started." });
    t.fake.enqueueWorker({ text: "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20", chunkDelayMs: 1_000 });
    await t.ask(chat.id, "count in the background");
    await until("the worker", async () => !!(await workerOf(chat.id)));
    const worker = await workerOf(chat.id);
    await t.host.call("workers.stop", { id: worker.id });
    await until("the worker to stop", async () => (await stateOf(worker.id)) === "stopped");

    await t.app.services.turns.idle(chat.id);
    await t.host.call("chats.delete", { chatId: chat.id });
    expect(await workerOf(chat.id)).toBeUndefined();
  }, 120_000);
});

test("deleting an active native worker's parent releases its watcher and starts waiting work", async () => {
  const { chats, turns } = t.app.services;
  const before = turns["watched"].size;
  const { chat } = await t.host.call("chats.create", { title: "Remove" });
  const other = chats.create("Waiting");
  t.fake.enqueue(startWorker("Count slowly.", "Slow"), { text: "Started." });
  t.fake.enqueueWorker({ text: "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15", chunkDelayMs: 1000 });
  await t.ask(chat.id, "start a worker");
  await until("running worker", async () => (await workerOf(chat.id))?.state === "running");
  const waiting = chats.createWorker(other.id, "Next", { waiting: true });
  chats.addMessage(waiting.id, "system", [{ type: "text", text: "Say hello." }]);
  await t.host.call("chats.delete", { chatId: chat.id });
  expect(await stateOf(waiting.id)).not.toBe("waiting");
  await until("worker and report", () => turns["watched"].size === before);
  await t.host.call("chats.delete", { chatId: other.id });
}, 60000);
