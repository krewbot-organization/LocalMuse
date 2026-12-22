// Replies wake the chat that owns the plan (workers D63), through the real turn runner: the chat's agent gets the
// note as others' content, a reply that matters alerts the person, "Nothing to tell." doesn't.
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

test("a followed reply reaches its chat's agent; only one that matters alerts the person", async () => {
  const chatId = (await t.host.call("chats.create", { title: "Saturday" })).chat.id;
  const alerts: Array<Extract<EventEnvelope, { type: "alert" }>> = [];
  const off = t.app.services.events.subscribe((e) => void (e.type === "alert" && alerts.push(e)));
  try {
    let seen = "";
    t.fake.enqueue((req) => {
      seen = req.lastUser;
      return { text: "Ana can do Saturday." };
    });
    await t.app.services.turns.deliverFollow(chatId, t.app.services.chats.askerOf(chatId), "Reply: Saturday", "New replies … Ana: Yes");
    await until("the agent answered", () => seen !== "", 30_000);
    await until("the alert", () => alerts.length === 1, 30_000);
    expect(seen).toContain("New replies … Ana: Yes");
    expect(alerts[0]!.title).toBe("Reply: Saturday");

    t.fake.enqueue(() => ({ text: "Nothing to tell." }));
    await t.app.services.turns.deliverFollow(chatId, t.app.services.chats.askerOf(chatId), "Reply: Saturday", "New replies … Bo: thanks!");
    await t.app.services.turns.idle(chatId);
    await Bun.sleep(300);
    expect(alerts).toHaveLength(1);
    const last = (await t.host.call("messages.list", { chatId })).messages.at(-1)!;
    expect(textOf(last)).toBe("Nothing to tell.");
  } finally {
    off();
  }
}, 60_000);
