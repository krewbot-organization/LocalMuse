// offer_setup `connection` (design §17): one card per built-in connection. A mail card names its service,
// is never "already done" up front, and is finished by an account added after it; the agent is told.
// Gmail, Google Calendar/Drive and Outlook are apps through Composio now (R4): older cards for them are
// done, and new ones can't be offered.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { setupDone } from "../../src/mcp/tools/setup.ts";
import { connectFakeMailbox, FakeMailbox } from "../support/fake-mailbox.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({});
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

/** The agent calls offer_setup; its reply is what the tool answered. */
async function offer(input: Record<string, unknown>): Promise<string> {
  t.fake.enqueue({ tools: [{ name: "mcp__krewbot__offer_setup", input }] }, (req) => ({ text: req.toolResults[0]!.text }));
  return textOf(await t.ask(t.mainChatId, "can you read my mail?"));
}

const setupCards = async () => {
  const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
  return messages.flatMap((m) =>
    m.parts.flatMap((p) => (p.type === "card" && p.card === "setup" ? [{ ...p.setup!, done: !!p.done }] : [])),
  );
};

describe("connection cards", () => {
  test("a mail card names its service and is never 'already done' up front", async () => {
    expect(await offer({ what: "connection", connections: ["imap"], reason: "Your iCloud mail" })).toContain("Say which mail service");
    expect(await offer({ what: "connection", connections: ["apple_calendar"], provider: "icloud", reason: "Your mail" })).toContain(
      "`provider` goes only with imap",
    );
    expect(await offer({ what: "connection", connections: ["imap"], provider: "icloud", reason: "Your iCloud mail" })).toBe(
      "A card offering to connect iCloud Mail is showing in the chat.",
    );
    expect((await setupCards()).at(-1)).toEqual({
      what: "connection",
      connections: ["imap"],
      provider: "icloud",
      reason: "Your iCloud mail",
      done: false,
    });
    const done = setupDone(t.app.services);
    expect(done({ what: "connection", connections: ["imap"], provider: "icloud", since: 0 })).toBe(false); // no mail account yet
  }, 30_000);

  test("adding a mail account after the card finishes it, and the agent is told", async () => {
    t.fake.enqueue({ text: "Your mail is connected." });
    const told = t.host.waitFor(
      (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message) === "Your mail is connected.",
      30_000,
    );
    connectFakeMailbox(t, new FakeMailbox("me@icloud.com"));
    await told;
    expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("The user finished the setup your card offered (connect iCloud Mail)");
    expect((await setupCards()).at(-1)!.done).toBe(true);
  }, 60_000);

  test("one connection per card; Google and Outlook aren't built-in connections any more", async () => {
    expect(await offer({ what: "connection", connections: ["imap", "apple_calendar"], provider: "icloud", reason: "Mail" })).toContain(
      "one connection per card",
    );
    expect(await offer({ what: "connection", connections: ["gmail"], reason: "Your mail" })).toMatch(/invalid|expected/i);
  }, 30_000);

  test("older Google and Outlook cards have nothing left to do", () => {
    const done = setupDone(t.app.services);
    expect(done({ what: "google" })).toBe(true);
    expect(done({ what: "microsoft" })).toBe(true);
    expect(done({ what: "connection", connections: ["outlook"] })).toBe(true);
    expect(done({ what: "connection", connections: ["gmail", "google_calendar"] })).toBe(true);
  });
});
