// Stuck tasks on a hosted assistant (hosted awake limits, decided 2026-11-13): a task with no sign of life for
// the stuck time is stopped, the reply says what it was stuck on, and a card offers Retry (cards.retry). The
// real Claude Code runs a command that hangs; the test shortens the stuck time and reads the CPU as idle.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InProcessClock } from "../../src/core/wake-clock.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-policy-"));
  const policyFile = join(dir, "policy.json");
  writeFileSync(policyFile, JSON.stringify({ enforced: { gateway: { url: "http://127.0.0.1:9/" } } }));
  t = await startTestServer({
    onMac: false,
    policyFile,
    interfaces: { wakeClock: () => new InProcessClock() },
    stuck: { afterMs: 4000, checkEveryMs: 250, cpu: () => 0 },
  });
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

test("a hung command is stopped, the reply says where it hung, and Retry asks the agent to try again", async () => {
  t.fake.enqueue({ tools: [{ name: "Bash", input: { command: "tail -f /dev/null", description: "Follow the log" } }] });
  const { chat } = await t.host.call("chats.create", { title: "Hangs" });
  await t.host.call("messages.send", { chatId: chat.id, text: "do the long thing" });
  const stopped = await t.host.waitFor(
    (e) => e.type === "message.upserted" && e.message.chatId === chat.id && e.message.author === "agent" && e.message.status === "error",
    60_000,
  );
  if (stopped.type !== "message.upserted") throw new Error("unreachable");
  expect(stopped.message.error).toMatch(/^Stopped: nothing happened for \d+ minutes \(stuck on .*Follow the log.*\)$/);
  const card = await t.host.waitFor(
    (e) =>
      e.type === "message.upserted" && e.message.chatId === chat.id && e.message.parts.some((p) => p.type === "card" && p.card === "stuck"),
  );
  if (card.type !== "message.upserted") throw new Error("unreachable");
  const part = card.message.parts.find((p) => p.type === "card")!;
  expect(part.type === "card" && part.stuck?.on).toContain("Follow the log");

  t.fake.enqueue({ text: "Done another way." });
  const { message } = await t.host.call("cards.retry", { messageId: card.message.id });
  expect(message.parts.some((p) => p.type === "card" && p.done)).toBe(true);
  const again = await t.host.waitFor(
    (e) => e.type === "message.upserted" && e.message.chatId === chat.id && e.message.author === "agent" && e.message.status === "complete",
    60_000,
  );
  if (again.type === "message.upserted") expect(textOf(again.message)).toBe("Done another way.");
  expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("pressed Retry");
  await expect(t.host.call("cards.retry", { messageId: card.message.id })).rejects.toThrow("already done");
}, 90_000);

// Hosted turns run watched (above): the watch passes each model call on, so usage still counts it (2026-11-22).
test("a watched turn's model calls still reach Settings → Usage", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Watched" });
  t.fake.enqueue({ text: "ok", usage: { input_tokens: 700, output_tokens: 30 } });
  await t.ask(chat.id, "hi");
  const { chats } = await t.host.call("usage.get", {});
  expect(chats.find((c) => c.chatId === chat.id)?.tokens).toBe(730);
  expect(chats.find((c) => c.chatId === chat.id)?.compactAt).toBeGreaterThan(0); // its engine's point gets through too
}, 60_000);

// Per worker (workers D7): its own events only; a stuck one is stopped alone, its chat says where it hung.
test("a worker whose command hangs is stopped alone and ends failed, saying where it hung", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Worker hangs" });
  t.fake.enqueue(
    {
      tools: [
        { name: "Agent", input: { description: "Follow", prompt: "Follow the log.", subagent_type: "worker", run_in_background: true } },
      ],
    },
    { text: "Started." },
  );
  t.fake.enqueueWorker({ tools: [{ name: "Bash", input: { command: "tail -f /dev/null", description: "Follow the log" } }] });
  t.fake.fallback = () => ({ text: "Noted." });
  await t.ask(chat.id, "follow the log in the background");
  const state = async () => (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chat.id)?.state;
  for (const end = Date.now() + 60_000; (await state()) !== "failed"; await Bun.sleep(100))
    if (Date.now() > end) throw new Error(`the worker is ${await state()}`);
  const worker = (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chat.id)!;
  const last = (await t.host.call("messages.list", { chatId: worker.id, limit: 50 })).messages.at(-1)!;
  expect(last.error).toMatch(/^Stopped: nothing happened for \d+ minutes \(stuck on .*Follow the log.*\)$/);
  await t.app.services.turns.idle(chat.id);
  await t.host.call("chats.delete", { chatId: chat.id });
}, 90_000);
