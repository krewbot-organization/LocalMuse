import { expect, test } from "bun:test";
import { startTestServer, type TestServer } from "../support/harness.ts";

for (const [provider, tool] of [
  ["claude-subscription", "mcp__krewbot__vault_request"],
  ["anthropic", "krewbot_vault_request"],
] as const) {
  function requestKey(t: TestServer) {
    t.fake.enqueue(
      { tools: [{ name: tool, input: { name: "openai-key", kind: "secret", reason: "For your script" } }] },
      { text: "A card is up for the key." },
    );
  }
  const note = "The user moved on without adding it to the vault";
  test(`only a newly accepted message skips the open request once (${provider})`, async () => {
    const t = await startTestServer({ provider });
    const chatId = t.mainChatId;
    const card = async () =>
      (await t.host.call("messages.list", { chatId })).messages
        .flatMap((m) => m.parts)
        .find((p) => p.type === "card" && p.card === "vault_request");
    try {
      requestKey(t);
      const original = { chatId, text: "set up the script", clientMsgId: "first" };
      const { message } = await t.host.call("messages.send", original);
      await t.app.services.turns.idle(chatId);
      expect(await card()).toMatchObject({ card: "vault_request" });
      expect((await t.host.call("messages.send", original)).message.id).toBe(message.id);
      expect(await card()).not.toHaveProperty("done");

      await expect(t.host.call("messages.send", { chatId, text: "see file", attachmentIds: ["missing-attachment"] })).rejects.toThrow(
        "Attachment not found",
      );
      expect(await card()).not.toHaveProperty("done");

      t.fake.enqueue({ text: "Doing well." }, { text: "Sure." });
      await t.ask(chatId, "all good, and you?");
      expect(await card()).toMatchObject({ done: true, skipped: true });
      expect(t.fake.mainRequests.at(-1)!.lastUser).toContain(note);
      await t.ask(chatId, "thanks");
      expect(t.fake.mainRequests.at(-1)!.lastUser).not.toContain(note);
    } finally {
      await t.stop();
    }
  }, 60_000);

  test(`starting fresh drops both the queued idea and its skipped-card notice (${provider})`, async () => {
    const t = await startTestServer({ provider });
    try {
      await t.host.call("settings.setAlpha", { id: "ideas", enabled: true });
      const chatId = t.mainChatId;
      requestKey(t);
      await t.ask(chatId, "set up the script");
      t.fake.enqueue({ text: "a long answer that is still in progress", chunkDelayMs: 500 });
      const streaming = t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chatId);
      t.app.services.turns.sendSystem(chatId, "Background update");
      await streaming;
      await t.host.call("ideas.start", { id: "catalog:about-me" });
      await t.host.call("chats.startFresh", {});
      await t.ask(chatId, "hello");
      const last = t.fake.mainRequests.at(-1)!.lastUser;
      expect(last).toContain("hello");
      expect(last).not.toContain("From Ideas:");
      expect(last).not.toContain(note);
    } finally {
      await t.stop();
    }
  }, 60_000);
}
