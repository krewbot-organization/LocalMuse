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
