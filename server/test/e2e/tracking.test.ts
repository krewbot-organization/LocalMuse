import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import type { EventEnvelope } from "../../src/protocol/events.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let now = Date.parse("2026-11-07T15:00:00Z");
let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ clock: () => now });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const track = (input: Record<string, unknown>) => ({ tools: [{ name: "mcp__krewbot__track", input }] });

describe("tracking", () => {
  test("the agent adds items; the same source updates the open item instead of adding a second", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Taxes" });
    t.fake.enqueue(
      track({
        title: "Send W-9 to Acme",
        status: "They asked by email; due Friday",
        dueDate: "2026-11-13",
        sourceRef: "gmail:thread-1",
        sourceLabel: "Acme AP",
      }),
      () => track({ title: "Send W-9 to Acme", status: "Second reminder from Acme", sourceRef: "gmail:thread-1" }),
      (req) => ({ text: req.toolResults[0]!.text }),
    );
    const reply = await t.ask(chat.id, "check my mail");
    expect(textOf(reply)).toContain("Updated");
    const { items } = await t.host.call("tracking.list", {});
    expect(items.length).toBe(1);
    expect(items[0]).toMatchObject({
      title: "Send W-9 to Acme",
      status: "Second reminder from Acme",
      dueDate: "2026-11-13",
      sourceRef: "gmail:thread-1",
      sourceLabel: "Acme AP",
      chatId: chat.id,
      state: "open",
      urgent: false,
    });
  }, 90_000);

  test("ticking done and dismissing are told to the agent on its next turn in that chat, once", async () => {
    const item = (await t.host.call("tracking.list", {})).items[0]!;
    const chatId = item.chatId;
    t.fake.enqueue(track({ title: "Renew passport", status: "Expires in March" }), { text: "Added." });
    await t.ask(chatId, "track my passport renewal");
    const passport = (await t.host.call("tracking.list", {})).items.find((i) => i.title === "Renew passport")!;

    const { item: done } = await t.host.call("tracking.setDone", { id: item.id, done: true });
    expect(done.state).toBe("done");
    expect(done.closedAt).toBe(now);
    await t.host.call("tracking.dismiss", { id: passport.id });

    t.fake.enqueue({ text: "Noted." });
    await t.ask(chatId, "anything else?");
    const prompt = t.fake.mainRequests.at(-1)!.lastUser;
    expect(prompt).toContain(`The user marked done Tracking item "Send W-9 to Acme" [${item.id}]`);
    expect(prompt).toContain(`The user dismissed (don't re-add it) Tracking item "Renew passport"`);

    t.fake.enqueue({ text: "Hi." });
    await t.ask(chatId, "hello");
    expect(t.fake.mainRequests.at(-1)!.lastUser).not.toContain("Tracking updates");

    // Closed items stay listed for a day so a tick can be undone, then only open ones show.
    const { item: reopened } = await t.host.call("tracking.setDone", { id: item.id, done: false });
    expect(reopened.state).toBe("open");
    now += 2 * 86_400_000;
    expect((await t.host.call("tracking.list", {})).items.map((i) => i.title)).toEqual(["Send W-9 to Acme"]);
  }, 90_000);

  test("urgent items alert; snooze is stored; closed items are pruned after 30 days", async () => {
    const alert = t.host.waitFor((e) => e.type === "alert" && e.title === "Reply to landlord", 60_000);
    t.fake.enqueue(track({ title: "Reply to landlord", status: "Needs an answer today about the leak", urgent: true }), {
      text: "Flagged.",
    });
    await t.ask(t.mainChatId, "urgent thing");
    const a = (await alert) as Extract<EventEnvelope, { type: "alert" }>;
    expect(a.body).toBe("Needs an answer today about the leak");
    expect(a.chatId).toBe(t.mainChatId);

    const id = a.trackingItemId!;
    const until = now + 86_400_000;
    const { item } = await t.host.call("tracking.snooze", { id, until });
    expect(item.snoozedUntil).toBe(until);

    // The agent closes it itself; that isn't echoed back to it as a user action.
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__update_tracking", input: { id, state: "done", status: "Replied" } }] },
      { text: "Done." },
    );
    await t.ask(t.mainChatId, "I replied to the landlord, close it");
    t.fake.enqueue({ text: "ok" });
    await t.ask(t.mainChatId, "thanks");
    expect(t.fake.mainRequests.at(-1)!.lastUser).not.toContain("Reply to landlord");

    const deleted = t.host.waitFor((e) => e.type === "tracking.deleted" && e.itemId === id, 10_000);
    now += 31 * 86_400_000;
    t.app.services.tracking.prune();
    await deleted;
  }, 90_000);

  test("bad due dates are explained to the agent", async () => {
    t.fake.enqueue(track({ title: "X", status: "y", dueDate: "next friday" }), (req) => ({ text: req.toolResults[0]!.text }));
    const reply = await t.ask(t.mainChatId, "track X");
    expect(textOf(reply)).toContain("Due date must look like 2026-11-14");
  }, 60_000);
});
