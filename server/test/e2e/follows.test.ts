// Replies wake the chat that owns the plan (workers D63), through the real turn runner: the chat's agent gets the
// note as others' content, a reply that matters shows and alerts the person, "Nothing to tell." never appears.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { EventEnvelope } from "../../src/protocol/events.ts";
import { until } from "../support/wait.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

test("a followed reply reaches its chat's agent; only one that matters shows and alerts the person", async () => {
  const chatId = (await t.host.call("chats.create", { title: "Saturday" })).chat.id;
  const alerts: Array<Extract<EventEnvelope, { type: "alert" }>> = [];
  const shown: string[] = [];
  const off = t.app.services.events.subscribe((e) => {
    if (e.type === "alert") alerts.push(e);
    if (e.type === "message.upserted" && e.message.chatId === chatId && e.message.author === "agent") shown.push(textOf(e.message));
    if (e.type === "part.delta" && e.chatId === chatId) shown.push(`delta: ${e.text}`);
  });
  const asker = () => t.app.services.chats.askerOf(chatId);
  const agentTexts = async () =>
    (await t.host.call("messages.list", { chatId })).messages.filter((m) => m.author === "agent").map((m) => textOf(m));
  try {
    // Nothing for the person: no message, no delta, no alert, ever.
    t.fake.enqueue(() => ({ text: "Nothing to tell." }));
    await t.app.services.turns.deliverFollow(chatId, asker(), "Reply: Saturday", "New replies … Bo: thanks!");
    await t.app.services.turns.idle(chatId);
    await Bun.sleep(300);
    expect(await agentTexts()).toEqual([]);
    expect(shown).toEqual([]);
    expect(alerts).toEqual([]);

    // Something that matters: shown once it's complete, with an alert.
    let seen = "";
    t.fake.enqueue((req) => {
      seen = req.lastUser;
      return { text: "Ana can do Saturday." };
    });
    await t.app.services.turns.deliverFollow(chatId, asker(), "Reply: Saturday", "New replies … Ana: Yes");
    await until("the alert", () => alerts.length === 1, 30_000);
    expect(seen).toContain("New replies … Ana: Yes");
    expect(alerts[0]!.title).toBe("Reply: Saturday");
    expect(await agentTexts()).toEqual(["Ana can do Saturday."]);
    expect(shown.some((s) => s.startsWith("delta:"))).toBe(false);
  } finally {
    off();
  }
}, 60_000);
