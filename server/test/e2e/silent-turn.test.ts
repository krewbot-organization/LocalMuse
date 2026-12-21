// The silence rule (decided 2026-11-28; stuck.ts SILENT_AFTER_MS): on every machine, a model call with nothing from
// the engine and no tool running is stopped. A chat turn's is tried again up to SILENT_RETRIES times, the reply
// saying so (owner, 2026-12-04: a free model took more than 30 seconds to start a long research answer); after the
// last, the turn says to send the message again and the next queued message runs. A free model's call once hung a
// chat for 30 minutes. The test shortens 90 seconds to 5: at 1.5 a busy CI machine's engine took that long to start
// the next turn, which was stopped as silent too.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { SILENT_NOTE, SILENT_SYSTEM_NOTE, WAITING_FOR_MODEL, retryLine } from "../../src/turns/stuck.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ stuck: { silentAfterMs: 5000, checkEveryMs: 250, silentRetries: 2 } });
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

// 1x1 PNG
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64");
const agentEnded = (chatId: string) =>
  t.host.waitFor(
    (e) => e.type === "message.upserted" && e.message.chatId === chatId && e.message.author === "agent" && e.message.status !== "streaming",
    90_000,
  );

test("a model call that doesn't answer is tried again, the reply saying so, and the answer replaces the line", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Slow model" });
  t.fake.enqueue({ text: "never", hangMs: 30_000 }, { text: "Here it is." });
  const line = t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chat.id && e.text === retryLine(1, 2), 60_000);
  const ended = agentEnded(chat.id);
  await t.host.call("messages.send", { chatId: chat.id, text: "research this" });
  await line;
  const done = await ended;
  if (done.type !== "message.upserted") throw new Error("unreachable");
  expect(done.message.status).toBe("complete");
  expect(textOf(done.message)).toBe("Here it is.");
  expect(JSON.stringify(done.message.parts)).not.toContain("taking longer than expected");
}, 90_000);

test("a model call that never answers ends the turn after the retries, and the message queued behind it runs", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Hangs" });
  const hang = { text: "never", hangMs: 30_000 };
  t.fake.enqueue(hang, hang, hang, { text: "Here's the second." });
  const last = t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chat.id && e.text === retryLine(2, 2), 60_000);
  const ended = agentEnded(chat.id);
  await t.host.call("messages.send", { chatId: chat.id, text: "first" });
  await t.host.call("messages.send", { chatId: chat.id, text: "second" });
  await last;
  const first = await ended;
  if (first.type !== "message.upserted") throw new Error("unreachable");
  expect(first.message.status).toBe("error");
  expect(first.message.error).toBe(SILENT_NOTE);
  expect(JSON.stringify(first.message.parts)).not.toContain("taking longer than expected");
  await t.app.services.turns.idle(chat.id);
  const replies = (await t.host.call("messages.list", { chatId: chat.id })).messages.filter((m) => m.author === "agent");
  expect(textOf(replies.at(-1)!)).toBe("Here's the second.");
}, 120_000);

test("a tool running longer than that isn't silence", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Slow tool" });
  t.fake.enqueue({ tools: [{ name: "Bash", input: { command: "sleep 10", description: "Wait a bit" } }] }, { text: "Waited." });
  await t.ask(chat.id, "wait");
  const reply = (await t.host.call("messages.list", { chatId: chat.id })).messages.findLast((m) => m.author === "agent")!;
  expect(reply.status).toBe("complete");
  expect(textOf(reply)).toBe("Waited.");
}, 90_000);

test("a turn KrewBot started that never answers doesn't say to send a message again: a stuck card offers Retry", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Approved, then hung" });
  const hang = { text: "never", hangMs: 30_000 };
  t.fake.enqueue(hang, hang, hang, { text: "Done it now." });
  const ended = agentEnded(chat.id);
  t.app.services.turns.sendSystem(chat.id, "#1 approved, do it now", { hidden: true });
  const first = await ended;
  if (first.type !== "message.upserted") throw new Error("unreachable");
  expect(first.message.error).toBe(SILENT_SYSTEM_NOTE);
  await t.app.services.turns.idle(chat.id);
  const card = (await t.host.call("messages.list", { chatId: chat.id })).messages.findLast((m) => m.parts[0]?.type === "card")!;
  const part = card.parts[0]!;
  if (part.type !== "card") throw new Error("unreachable");
  expect(part.card).toBe("stuck");
  expect(part.stuck?.on).toBe(WAITING_FOR_MODEL);
  await t.host.call("cards.retry", { messageId: card.id });
  await t.app.services.turns.idle(chat.id);
  const replies = (await t.host.call("messages.list", { chatId: chat.id })).messages.filter((m) => m.author === "agent");
  expect(textOf(replies.at(-1)!)).toBe("Done it now.");
}, 120_000);

// A worker's result is answered by a reply the agent starts on its own; a message that comes meanwhile waits behind it.
const until = async (what: string, ok: () => boolean) => {
  const end = Date.now() + 30_000;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
};
const startWorker = {
  tools: [{ name: "Agent", input: { description: "Count", prompt: "Count.", subagent_type: "worker", run_in_background: true } }],
};
const agentSaid = async (chatId: string) =>
  (await t.host.call("messages.list", { chatId, limit: 200 })).messages.filter((m) => m.author === "agent");
const never = { text: "never", hangMs: 30_000 };
/** A message queued while the reply that started the worker still runs; the worker's result comes right after it. */
const queuedBehind = async (chatId: string, attachmentIds?: string[]) => {
  t.fake.enqueueWorker({ text: "Three.", hangMs: 500 });
  await t.host.call("messages.send", { chatId, text: "count in the background" });
  await until("the reply's last model call", () => t.fake.mainRequests.length === 2);
  await t.host.call("messages.send", { chatId, text: "and this?", ...(attachmentIds ? { attachmentIds } : {}) });
  await until("the result reaching the model", () => t.fake.mainRequests.length === 3);
};

test("a message behind a worker's result that's never answered is sent itself, not \"continue\"", async () => {
  t.fake.reset();
  const { chat } = await t.host.call("chats.create", { title: "Behind a silent one" });
  t.fake.enqueue(startWorker, { text: "Counting.", hangMs: 2_000 }, never, { text: "Mine." });
  await queuedBehind(chat.id);
  await t.app.services.turns.idle(chat.id);
  expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("and this?");
  expect(textOf((await agentSaid(chat.id)).at(-1)!)).toBe("Mine.");
}, 90_000);

test("a message stopped behind a worker's result: the next one tells the agent of it", async () => {
  t.fake.reset();
  const { chat } = await t.host.call("chats.create", { title: "Stopped behind one" });
  t.fake.enqueue(startWorker, { text: "Counting.", hangMs: 2_000 }, never, { text: "Both." }, { text: "Both." });
  await queuedBehind(chat.id);
  await Bun.sleep(300);
  t.app.services.turns.cancel(chat.id);
  await t.app.services.turns.idle(chat.id);
  await t.ask(chat.id, "go on");
  expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("and this?");
  expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("go on");
}, 90_000);

test("a picture and a file stopped behind a worker's result go with the next message, once", async () => {
  t.fake.reset();
  const picture = await t.app.services.attachments.save(new Blob([PNG]), "photo.png", "image/png");
  const file = await t.app.services.attachments.save(new Blob(["quarterly numbers"]), "Q3 report.txt", "text/plain");
  const { chat } = await t.host.call("chats.create", { title: "Picture stopped behind one" });
  t.fake.enqueue(startWorker, { text: "Counting.", hangMs: 2_000 }, never, { text: "Seen." }, { text: "Done." });
  await queuedBehind(chat.id, [picture.id, file.id]);
  await Bun.sleep(300);
  t.app.services.turns.cancel(chat.id);
  await t.app.services.turns.idle(chat.id);
  expect(t.fake.mainRequests.at(-1)!.hasImage).toBe(false);
  await t.ask(chat.id, "go on");
  const next = t.fake.mainRequests.at(-1)!;
  expect(next.hasImage).toBe(true);
  expect(next.lastUser).toContain("and this?");
  expect(next.lastUser).toContain("[Attached image: photo.png]");
  expect(next.lastUser).toContain("[Attached file: Q3 report.txt, saved at ");
  expect(next.lastUser).toContain("go on");
  // What they say came from outside, as when they're sent.
  expect(t.app.services.approvals.afterUntrusted(chat.id)).toBe(true);
  await t.ask(chat.id, "thanks");
  expect(t.fake.mainRequests.at(-1)!.lastUser).not.toContain("photo.png");
}, 90_000);

test("a worker's result the agent never answers: its report is shown, with Retry", async () => {
  t.fake.reset();
  const { chat } = await t.host.call("chats.create", { title: "Silent wake" });
  t.fake.enqueue(startWorker, { text: "Counting." }, never);
  t.fake.enqueueWorker({ text: "Three.", hangMs: 800 });
  await t.ask(chat.id, "count in the background");
  await until("the result reaching the model", () => t.fake.mainRequests.length === 3);
  await t.app.services.turns.idle(chat.id);
  const reply = (await agentSaid(chat.id)).at(-1)!;
  expect(textOf(reply)).toBe("Three.");
  expect(reply.error).toBe(SILENT_SYSTEM_NOTE);
  const last = (await t.host.call("messages.list", { chatId: chat.id })).messages.at(-1)!;
  expect(last.parts[0]).toMatchObject({ type: "card", card: "stuck" });
}, 90_000);

test("a scheduled run under way in the chat doesn't hold back a worker's report the agent never answers", async () => {
  t.fake.reset();
  const { chat } = await t.host.call("chats.create", { title: "Silent wake, a scheduled run" });
  const run = t.app.services.chats.createWorker(chat.id, "Daily", { scheduleId: "daily" });
  t.fake.enqueue(startWorker, { text: "Counting." }, never);
  t.fake.enqueueWorker({ text: "Three.", hangMs: 800 });
  await t.ask(chat.id, "count in the background");
  await until("the result reaching the model", () => t.fake.mainRequests.length === 3);
  const from = Date.now();
  await t.app.services.turns.idle(chat.id);
  expect(Date.now() - from).toBeLessThan(10_000);
  expect(textOf((await agentSaid(chat.id)).at(-1)!)).toBe("Three.");
  expect(t.app.services.chats.unendedWorkers().some((w) => w.id === run.id)).toBe(true);
  await t.host.call("chats.delete", { chatId: chat.id });
}, 60_000);

test("a worker's result slow to be answered doesn't cut off the chat's other workers", async () => {
  t.fake.reset();
  const { chat } = await t.host.call("chats.create", { title: "Two workers" });
  t.fake.enqueue({ tools: [...startWorker.tools, ...startWorker.tools] }, { text: "Counting." });
  // The first result's reply is silent past the limit (5 s) while the other worker still runs.
  t.fake.enqueue({ text: "First.", hangMs: 9_000 }, { text: "Second." });
  const busy = { tools: [{ name: "Bash", input: { command: "sleep 12", description: "Count slowly" } }] };
  t.fake.enqueueWorker({ text: "Three.", hangMs: 500 }, busy, { text: "Four." });
  await t.ask(chat.id, "count twice in the background");
  await until("the first result reaching the model", () => t.fake.mainRequests.length === 3);
  await until("both workers' end", () => !t.app.services.chats.unendedWorkers().some((w) => w.chatId === chat.id));
  await until("the second result reaching the model", () => t.fake.mainRequests.length === 4);
  await t.app.services.turns.idle(chat.id);
  expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("Four.");
  expect((await agentSaid(chat.id)).map(textOf)).toEqual(["Counting.", "First.", "Second."]);
}, 90_000);

test("a message stopped behind a worker's result is still told after another result is answered", async () => {
  t.fake.reset();
  const { chat } = await t.host.call("chats.create", { title: "Stopped, then a result" });
  const command = { name: "Bash", input: { command: "sleep 6; echo done", description: "Wait", run_in_background: true } };
  t.fake.enqueue(
    { tools: [...startWorker.tools, command] },
    { text: "Counting.", hangMs: 2_000 },
    never,
    { text: "It ended." },
    { text: "Both." },
  );
  await queuedBehind(chat.id);
  await Bun.sleep(300);
  t.app.services.turns.cancel(chat.id);
  await t.app.services.turns.idle(chat.id);
  await until("the command's result reaching the model", () => t.fake.mainRequests.length === 4);
  await t.app.services.turns.idle(chat.id);
  expect(textOf((await agentSaid(chat.id)).at(-1)!)).toBe("It ended.");
  await t.ask(chat.id, "go on");
  expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("and this?");
  expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("go on");
}, 90_000);

/** The message is handed over just as Claude Code starts its reply to the result, before it says so. */
const handedOver = async (chatId: string, attachmentIds: string[] = []) => {
  t.fake.enqueueWorker({ text: "Three.", hangMs: 800 });
  await t.ask(chatId, "count in the background");
  const runtime = (t.app.services.turns as unknown as { env: { runtime(): { lives: Map<string, object> } } }).env.runtime();
  const live = runtime.lives.get(chatId)! as { tasks(m: { subtype: string }): void; send(m: unknown): void };
  const tasks = live.tasks.bind(live);
  live.tasks = (m) => void (m.subtype !== "status" && tasks(m));
  const send = live.send.bind(live);
  let sent = 0;
  live.send = (m) => void (sent++, send(m));
  await until("the result reaching the model", () => t.fake.mainRequests.length === 3);
  await t.host.call("messages.send", { chatId, text: "and this?", attachmentIds });
  await until("the message's hand-over", () => sent === 1);
  await Bun.sleep(300);
};

/** How many times the model's last call has these words. */
const timesSeen = (words: string) => JSON.stringify(t.fake.mainRequests.at(-1)!.body).split(words).length - 1;

test("Stop also stops a message Claude Code holds behind its own reply: no answer comes, the next message tells of it", async () => {
  t.fake.reset();
  const { chat } = await t.host.call("chats.create", { title: "Stopped inside" });
  t.fake.enqueue(startWorker, { text: "Counting." }, never);
  t.fake.fallback = (q) => ({ text: q.lastUser.includes("go on") ? "Both." : "Answered after Stop." });
  const picture = await t.app.services.attachments.save(new Blob([PNG]), "photo.png", "image/png");
  await handedOver(chat.id, [picture.id]);
  t.app.services.turns.cancel(chat.id);
  await t.app.services.turns.idle(chat.id);
  await Bun.sleep(1_500);
  await t.app.services.turns.idle(chat.id);
  expect(t.fake.mainRequests).toHaveLength(3);
  await t.ask(chat.id, "go on");
  expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("and this?");
  expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("go on");
  // The picture was taken back with its message, and comes with it.
  expect(t.fake.mainRequests.slice(0, 3).some((q) => q.hasImage)).toBe(false);
  expect(t.fake.mainRequests.at(-1)!.hasImage).toBe(true);
  expect((await agentSaid(chat.id)).map(textOf)).not.toContain("Answered after Stop.");
  // Told once: not again with the message after that.
  await t.ask(chat.id, "go on, please");
  expect(timesSeen("and this?")).toBe(1);
}, 90_000);

test('a message Claude Code holds behind its own silent reply is sent itself, not "continue"', async () => {
  t.fake.reset();
  const { chat } = await t.host.call("chats.create", { title: "Silent inside" });
  t.fake.enqueue(startWorker, { text: "Counting." }, never);
  t.fake.fallback = () => ({ text: "Mine." });
  await handedOver(chat.id);
  await t.app.services.turns.idle(chat.id);
  expect(t.fake.mainRequests).toHaveLength(4);
  expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("and this?");
  expect(textOf((await agentSaid(chat.id)).at(-1)!)).toBe("Mine.");
}, 90_000);

for (const [when, reply] of [
  ["before its first words", { text: "Never said.", hangMs: 30_000 }],
  ["while it's being said", { text: "one two three four five six seven eight nine ten", chunkDelayMs: 1_000 }],
] as const)
  test(`Stop ends the answer Claude Code has started on, and its message isn't told again: ${when}`, async () => {
    t.fake.reset();
    const { chat } = await t.host.call("chats.create", { title: "Stopped under way" });
    t.fake.enqueue({ text: "Hello." }, reply);
    t.fake.fallback = () => ({ text: "Going on." });
    await t.ask(chat.id, "hi");
    await t.host.call("messages.send", { chatId: chat.id, text: "and this?" });
    await until("its model call", () => t.fake.mainRequests.length === 2);
    if ("chunkDelayMs" in reply) await Bun.sleep(1_500);
    t.app.services.turns.cancel(chat.id);
    const stopped = Date.now();
    await t.app.services.turns.idle(chat.id);
    expect(Date.now() - stopped).toBeLessThan(3_000);
    expect((await agentSaid(chat.id)).at(-1)!.error).toBe("Stopped");
    await Bun.sleep(1_000);
    expect(t.fake.mainRequests).toHaveLength(2);
    await t.ask(chat.id, "go on");
    expect(t.fake.mainRequests.at(-1)!.lastUser).not.toContain("While you were away");
    expect(timesSeen("and this?")).toBe(1);
  }, 60_000);

test("Stop the instant a message is handed over: it ends at once, the process stays, the next message tells of it", async () => {
  t.fake.reset();
  t.fake.fallback = () => ({ text: "Going on." });
  const { chat } = await t.host.call("chats.create", { title: "Stopped at once" });
  await t.ask(chat.id, "hi");
  const runtime = (t.app.services.turns as unknown as { env: { runtime(): { lives: Map<string, object> } } }).env.runtime();
  const live = runtime.lives.get(chat.id)! as { ended: unknown[]; send(m: unknown): void };
  const send = live.send.bind(live);
  // Several times: Claude Code drops it, or has it waiting, by the moment.
  for (const text of ["first one", "second one", "third one"]) {
    let stopped = 0;
    live.ended = [{ taskId: "none", person: "" }]; // as when a result has just come in
    live.send = (m) => {
      live.send = send;
      send(m);
      stopped = Date.now();
      t.app.services.turns.cancel(chat.id);
    };
    await t.host.call("messages.send", { chatId: chat.id, text });
    await until("the stopped reply", () => stopped > 0);
    await t.app.services.turns.idle(chat.id);
    expect(Date.now() - stopped).toBeLessThan(3_000);
    expect((await agentSaid(chat.id)).at(-1)!.error).toBe("Stopped");
    await Bun.sleep(700);
    await t.app.services.turns.idle(chat.id);
    expect((await agentSaid(chat.id)).at(-1)!.error).toBe("Stopped");
    expect(runtime.lives.get(chat.id)).toBe(live);
    await t.ask(chat.id, "go on");
    expect(timesSeen(text)).toBe(1);
  }
}, 60_000);

test("a message stopped while its process is set up: the next one tells the agent of it", async () => {
  t.fake.reset();
  const { chat } = await t.host.call("chats.create", { title: "Stopped in setup" });
  await t.ask(chat.id, "hi there");
  const { turns } = t.app.services;
  const engine = (turns as unknown as { env: { runtime(): object } }).env.runtime() as {
    options(req: unknown): Promise<unknown>;
    closeChat(id: string): void;
  };
  engine.closeChat(chat.id);
  const options = engine.options;
  engine.options = async (req) => {
    engine.options = options;
    turns.cancel(chat.id);
    return options.call(engine, req);
  };
  await t.host.call("messages.send", { chatId: chat.id, text: "and this?" });
  await turns.idle(chat.id);
  expect(t.fake.mainRequests).toHaveLength(1);
  await t.ask(chat.id, "go on");
  expect(JSON.stringify(t.fake.mainRequests.at(-1))).toContain("and this?");
  await t.host.call("chats.delete", { chatId: chat.id });
}, 60_000);
