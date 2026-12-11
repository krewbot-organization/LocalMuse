// The stable context (settings.json model.stableContext) on the Claude engine: the memory message the model proxy adds
// to a chat's own requests only, a snapshot taken again once the provider's cache is gone anyway, and a forget that
// reaches every snapshot.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY } from "../../src/memory/wiki.ts";
import { MEMORY_HEADING, SUMMARY_NOTE } from "../../src/runtime/stable-request.ts";
import { REAL_TOKEN, startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  const home = mkdtempSync(join(tmpdir(), "krewbot-stable-"));
  mkdirSync(join(home, "Library/Application Support/KrewBot"), { recursive: true });
  writeFileSync(join(home, "Library/Application Support/KrewBot/settings.json"), JSON.stringify({ model: { stableContext: true } }));
  t = await startTestServer({ home });
  await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
}, 30_000);
afterAll(() => t?.stop(), 30_000);

const wiki = () => t.app.services.wiki;
const addLine = (line: string) => wiki().write(MEMORY, `${wiki().read(MEMORY)}${line}\n`, "test");
/** The last request of a chat's turn: its memory message, and the message it ends with. */
const last = () => {
  const body = t.fake.mainRequests.at(-1)!.body as { system: unknown; messages: Array<{ content: unknown }> };
  return { body, memory: JSON.stringify(body.messages[0]!.content), end: JSON.stringify(body.messages.at(-1)!.content) };
};
const ask = async (chatId: string, text: string) => {
  t.fake.enqueue({ text: "Ok." });
  const m = await t.ask(chatId, text);
  if (!t.fake.mainRequests.length) throw new Error(`no request: ${JSON.stringify(m)}`);
  return last();
};

test("a chat's own requests carry its memory; Claude Code's side requests in its process (other instructions) don't", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Side" });
  const own = await ask(chat.id, "hello");
  expect(own.memory).toContain(MEMORY_HEADING);
  const { baseUrl, token } = t.app.services.modelAccess.endpoint();
  const side = async (system: unknown, messages: unknown[] = [{ role: "user", content: "hi" }]) => {
    await fetch(`${baseUrl}/v1/messages`, {
      method: "POST",
      headers: { "x-api-key": token, "content-type": "application/json", "anthropic-version": "2023-06-01", "x-krewbot-chat": chat.id },
      body: JSON.stringify({
        model: "claude-haiku-4-5",
        max_tokens: 10,
        system,
        tools: [{ name: "t", description: "d", input_schema: { type: "object" } }],
        messages,
      }),
    });
    return last().body.messages;
  };
  expect(await side("KrewBot: summarize this conversation")).toHaveLength(1);
  expect(await side(own.body.system)).toHaveLength(2);
  // Claude Code's compaction (the chat's own instructions, its summary prompt last): it starts as the turns do (memory
  // message included, so their cache is read) and the summary note comes at its end.
  const prompt = "Your task is to create a detailed summary of the conversation so far, paying close attention to…";
  const summary = await side(own.body.system, [
    { role: "user", content: "hi" },
    { role: "user", content: prompt },
  ]);
  expect(JSON.stringify(summary[0])).toContain(MEMORY_HEADING);
  expect(summary.at(-1)!.content).toBe(`${prompt}\n\n${SUMMARY_NOTE}`);
  expect(JSON.stringify(await side(own.body.system))).not.toContain(SUMMARY_NOTE);
}, 60_000);

test("idle past the engine's cache life (1 hour on the Claude engine), a chat's snapshot is taken again; within it, a change comes as a note", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Idle" });
  await ask(chat.id, "hello");
  await addLine("- Moved to Rome");
  const soon = await ask(chat.id, "anything new?");
  expect(soon.memory).not.toContain("Rome");
  expect(soon.end).toContain("Moved to Rome");
  await addLine("- Likes tea");
  const idleFor = (ms: number) =>
    t.app.services.db.query("UPDATE chat_context SET updated_at = updated_at - ? WHERE chat_id = ?").run(ms, chat.id);
  // The Claude engine asks for the 1-hour cache: 6 minutes idle, the cache is still warm and the snapshot stays.
  idleFor(6 * 60_000);
  const warm = await ask(chat.id, "still there?");
  expect(warm.memory).not.toContain("Likes tea");
  expect(warm.end).toContain("Likes tea");
  idleFor(61 * 60_000);
  const later = await ask(chat.id, "and now?");
  expect(later.memory).toContain("Likes tea");
  expect(later.end).not.toContain("Memory updated");
}, 60_000);

test("after a forget, no chat's next request holds the forgotten words, not even as a removed line", async () => {
  await addLine("- Sees Dr Zorbel for the knee");
  const { chat } = await t.host.call("chats.create", { title: "Other" });
  expect((await ask(chat.id, "hello")).memory).toContain("Zorbel");

  const forget = { name: "mcp__krewbot__memory_forget", input: { subject: "zorbel" } };
  t.fake.enqueue({ tools: [forget] }, (req) => ({ text: req.toolResults[0]!.text }));
  const reply = textOf(await t.ask(t.mainChatId, "forget that doctor"));
  const id = Number(reply.match(/#(\d+)/)![1]);
  t.fake.enqueue({ tools: [forget] }, (req) => ({ text: req.toolResults[0]!.text }));
  const done = t.host.waitFor(
    (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).startsWith("Forgotten"),
    60_000,
  );
  await t.host.call("approvals.decide", { id, decision: "approve" });
  await done;

  expect(JSON.stringify((await ask(chat.id, "what's next?")).body.messages).toLowerCase()).not.toContain("zorbel");
}, 90_000);
