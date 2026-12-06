// Switching engines (design §6): Claude ↔ OpenCode in the same chats, each seeded with what it missed.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { REAL_TOKEN, startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
const useProvider = (provider: "claude-subscription" | "anthropic") => t.host.call("settings.setModel", { provider, token: REAL_TOKEN });
// Each test starts on Claude, even when the one before failed half-way through a switch.
beforeEach(async () => {
  await useProvider("claude-subscription");
  t.fake.reset();
});
const lastRequest = () => JSON.stringify(t.fake.mainRequests.at(-1)!.body.messages);

describe("switching engines", () => {
  test("a new engine is seeded with the chat so far; switching back resumes the old session plus what it missed", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Trip" });
    t.fake.enqueue({ text: "Lisbon in May sounds great." }, { text: "Noted: aisle seat." });
    await t.ask(chat.id, "I'm planning a trip to Lisbon in May");
    await t.ask(chat.id, "I prefer an aisle seat");

    // To OpenCode: its first session gets the conversation so far, as context without a reply.
    await useProvider("anthropic");
    t.fake.enqueue({ text: "Booking for Lisbon, aisle seat." });
    const onOpenCode = await t.ask(chat.id, "book it");
    expect(textOf(onOpenCode)).toBe("Booking for Lisbon, aisle seat.");
    const ocMessages = lastRequest();
    expect(ocMessages).toContain("This chat started before this session");
    expect(ocMessages).toContain("planning a trip to Lisbon in May");
    expect(ocMessages).toContain("Noted: aisle seat.");
    expect(t.fake.mainRequests.length).toBe(3); // seeding made no model call

    t.fake.enqueue({ text: "Window seats are gone anyway." });
    await t.ask(chat.id, "what about window seats?");
    expect(lastRequest()).not.toContain("While you were away"); // OpenCode saw its own turns

    // Back to Claude: its session resumes natively and hears only what happened on OpenCode.
    await useProvider("claude-subscription");
    t.fake.enqueue({ text: "Back on Claude." });
    await t.ask(chat.id, "status?");
    const claudeReq = t.fake.mainRequests.at(-1)!;
    expect(claudeReq.lastUser).toContain("While you were away from this chat");
    expect(claudeReq.lastUser).toContain("what about window seats?");
    expect(claudeReq.lastUser).toContain("Window seats are gone anyway.");
    expect(claudeReq.lastUser).not.toContain("I prefer an aisle seat"); // already in its own session
    expect(JSON.stringify(claudeReq.body.messages)).toContain("I prefer an aisle seat"); // ...which it resumed

    t.fake.enqueue({ text: "ok" });
    await t.ask(chat.id, "thanks");
    expect(t.fake.mainRequests.at(-1)!.lastUser).not.toContain("While you were away");
  }, 120_000);

  test("a new session after a checkpoint gets the summary and only the messages since", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Long" });
    t.fake.enqueue({ text: "Early answer." });
    await t.ask(chat.id, "an early question about gardening");
    t.app.services.chats.addCheckpoint(chat.id, "claude", "SUMMARY: the user grows tomatoes on a balcony.");
    t.fake.enqueue({ text: "Later answer." });
    await t.ask(chat.id, "a later question about watering");

    await useProvider("anthropic");
    t.fake.enqueue({ text: "Seeded." });
    await t.ask(chat.id, "continue");
    const seeded = lastRequest();
    expect(seeded).toContain("SUMMARY: the user grows tomatoes on a balcony.");
    expect(seeded).toContain("a later question about watering");
    expect(seeded).not.toContain("an early question about gardening");
    await useProvider("claude-subscription");
  }, 120_000);
  test("after a switch, the old engine's open process closing doesn't cut off the new one's KrewBot tools", async () => {
    // Claude's process closes when idle, half-way through OpenCode's reply: their tokens are separate.
    const s = await startTestServer({ keepOpenMs: 1_500 });
    try {
      const { chat } = await s.host.call("chats.create", { title: "Switch mid-reply" });
      s.fake.enqueue({ text: "On Claude." });
      await s.ask(chat.id, "hi");
      await s.host.call("settings.setModel", { provider: "anthropic", token: REAL_TOKEN });
      s.fake.enqueue(
        { text: "Looking a b c d e f g", chunkDelayMs: 400, tools: [{ name: "krewbot_list_schedules", input: {} }] },
        (req) => ({ text: `Result: ${req.toolResults.at(-1)?.text}` }),
      );
      expect(textOf(await s.ask(chat.id, "list my schedules"))).toContain("Result: No schedules.");
    } finally {
      await s.stop();
    }
  }, 120_000);
});
