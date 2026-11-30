// A new message moves on from the chat's open request cards (decisions of 2026-11-17): each is closed as
// skipped on every device, and the agent hears so on its next turn, so it asks again only if it still needs one.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { Message } from "../../src/protocol/models.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

const cardOf = (msgs: Message[]) => msgs.flatMap((m) => m.parts).find((p) => p.type === "card" && p.card === "vault_request");

test("a new message closes an open request card as skipped, and the agent is told", async () => {
  t.fake.enqueue(
    { tools: [{ name: "mcp__krewbot__vault_request", input: { name: "openai-key", kind: "secret", reason: "For your script" } }] },
    { text: "A card is up for the key." },
  );
  await t.ask(t.mainChatId, "set up the script");
  let msgs = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages;
  expect(cardOf(msgs)).toMatchObject({ card: "vault_request" });
  expect(cardOf(msgs)).not.toHaveProperty("done");

  // The user ignores it and chats on.
  t.fake.enqueue({ text: "Doing well." });
  await t.ask(t.mainChatId, "all good, and you?");
  msgs = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages;
  expect(cardOf(msgs)).toMatchObject({ done: true, skipped: true });
  const lastRequest = JSON.stringify(t.fake.mainRequests.at(-1)!.body);
  expect(lastRequest).toContain("The user moved on without adding it to the vault");

  // Once only: the next turn has it in the history, but isn't told again.
  t.fake.enqueue({ text: "Sure." });
  await t.ask(t.mainChatId, "thanks");
  expect(JSON.stringify(t.fake.mainRequests.at(-1)!.body).split("moved on without").length - 1).toBe(1);
}, 60_000);
