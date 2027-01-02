// Replies wake the chat that owns the plan, through the real turn runner: the chat's agent gets the
// note as others' content, a reply that matters shows and alerts the person, "Nothing to tell." never appears.
import { afterAll, beforeAll, expect, spyOn, test } from "bun:test";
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
    const activity = () => t.app.services.chats.get(chatId).lastActivityAt;
    const before = activity();
    await Bun.sleep(5);
    // Nothing for the person: no message, no delta, no alert, nothing in search, ever.
    t.fake.enqueue(() => ({ text: "Nothing to tell." }));
    await t.app.services.turns.deliverFollow(chatId, asker(), "Reply: Saturday", "New replies … Bo: thanks!");
    await t.app.services.turns.idle(chatId);
    await Bun.sleep(300);
    expect(await agentTexts()).toEqual([]);
    expect(shown).toEqual([]);
    expect(alerts).toEqual([]);
    expect(t.app.services.chats.search("Nothing to tell")).toEqual([]);
    expect(activity()).toBe(before);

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
    // Shown as any reply: searchable, and its chat moves up.
    expect(t.app.services.chats.search("Ana can do Saturday").map((h) => h.chatId)).toContain(chatId);
    expect(activity()).toBeGreaterThan(before);
  } finally {
    off();
  }
}, 60_000);

test("a held reply cut off by a restart is never shown; its wake runs again, still held", async () => {
  const chats = t.app.services.chats;
  const chatId = (await t.host.call("chats.create", { title: "Restart" })).chat.id;
  const asker = chats.askerOf(chatId);
  chats.queueReport(`follow:${chatId}`, chatId, asker, "Reply: Restart", "New replies … Bo: see you then", true);
  const batch = chats.takeReports(chatId, asker, false)!;
  expect(batch.follows).toBe(true);
  const draft = chats.addHeldReply(chatId);
  draft.parts.push({ type: "text", text: "Bo con" });
  chats.updateMessage(draft, { held: true });
  const seen: EventEnvelope[] = [];
  const off = t.app.services.events.subscribe((e) => seen.push(e));
  try {
    chats.failInterruptedMessages();
    expect(seen.filter((e) => e.type === "message.upserted" && e.message.id === draft.id)).toEqual([]);
    expect(chats.unansweredMessages(chatId).map((m) => m.message.id)).toEqual([batch.message.id]);
    // Resumed: held again, so "Nothing to tell." still shows nothing.
    t.fake.enqueue(() => ({ text: "Nothing to tell." }));
    await t.app.services.turns.resumeQueued();
    await until("the resumed turn", () => chats.unansweredMessages(chatId).length === 0, 30_000);
    await t.app.services.turns.idle(chatId);
    expect((await t.host.call("messages.list", { chatId })).messages.filter((m) => m.author === "agent")).toEqual([]);
  } finally {
    off();
  }
}, 60_000);

test("a server that stops leaves no look at the follows behind", async () => {
  const own = await startTestServer();
  const { db, follows } = own.app.services;
  const at = Date.now();
  db.query(
    "INSERT INTO follows (id, chat_id, asker, kind, people, about, expects, opened_at, last_activity, next_check) VALUES ('f', ?, 'owner', 'mail', '[]', 'x', 1, ?, ?, ?)",
  ).run(own.mainChatId, at, at, at + 1000);
  follows.start();
  const looked = spyOn(follows, "tick");
  await own.stop();
  await Bun.sleep(1500);
  expect(looked).not.toHaveBeenCalled();
}, 30_000);
