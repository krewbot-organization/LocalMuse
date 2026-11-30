// The silence rule (decided 2026-11-28; stuck.ts SILENT_AFTER_MS): on every machine, a turn with nothing from the
// engine and no tool running is stopped, says to send the message again, and the next queued message runs. A free
// model's call once hung a chat for 30 minutes. The test shortens 30 seconds to 5: at 1.5 a busy CI machine's
// engine took that long to start the next turn, which was stopped as silent too.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { SILENT_NOTE } from "../../src/turns/stuck.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ stuck: { silentAfterMs: 5000, checkEveryMs: 250 } });
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

const agentEnded = (chatId: string) =>
  t.host.waitFor(
    (e) => e.type === "message.upserted" && e.message.chatId === chatId && e.message.author === "agent" && e.message.status !== "streaming",
    60_000,
  );

test("a model call that never answers ends the turn, and the message queued behind it runs", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Hangs" });
  t.fake.enqueue({ text: "never", hangMs: 30_000 }, { text: "Here's the second." });
  const ended = agentEnded(chat.id);
  await t.host.call("messages.send", { chatId: chat.id, text: "first" });
  await t.host.call("messages.send", { chatId: chat.id, text: "second" });
  const first = await ended;
  if (first.type !== "message.upserted") throw new Error("unreachable");
  expect(first.message.status).toBe("error");
  expect(first.message.error).toBe(SILENT_NOTE);
  await t.app.services.turns.idle(chat.id);
  const replies = (await t.host.call("messages.list", { chatId: chat.id })).messages.filter((m) => m.author === "agent");
  expect(textOf(replies.at(-1)!)).toBe("Here's the second.");
}, 90_000);

test("a tool running longer than that isn't silence", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Slow tool" });
  t.fake.enqueue({ tools: [{ name: "Bash", input: { command: "sleep 10", description: "Wait a bit" } }] }, { text: "Waited." });
  await t.ask(chat.id, "wait");
  const reply = (await t.host.call("messages.list", { chatId: chat.id })).messages.findLast((m) => m.author === "agent")!;
  expect(reply.status).toBe("complete");
  expect(textOf(reply)).toBe("Waited.");
}, 90_000);
