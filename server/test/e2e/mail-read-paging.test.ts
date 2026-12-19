import { expect, test } from "bun:test";
import { startTestServer } from "../support/harness.ts";
import { FakeMailbox, connectFakeMailbox } from "../support/fake-mailbox.ts";

// mail_read shows up to 20,000 characters of each body. A longer body must say it was cut and how to read
// on, and reading on with messageId and from must return the rest, so a clause late in a long email isn't lost.
test("mail_read marks a long body as cut and reads on from an offset", async () => {
  const t = await startTestServer();
  try {
    const box = new FakeMailbox("me@example.com");
    const clause = "CLAUSE-41: the deposit is refundable until March 1.";
    const body = "x".repeat(22_000) + clause + "y".repeat(32_851 - 22_000 - clause.length);
    box.add({
      id: "INBOX:9",
      threadId: "<quote-9@builder.example>",
      from: "quotes@builder.example",
      to: box.email,
      subject: "Your quote",
      date: "2026-12-01",
      body,
    });
    connectFakeMailbox(t, box);

    let first = "";
    let rest = "";
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_read", input: { threadId: "<quote-9@builder.example>" } }] }, (req) => {
      first = req.toolResults.at(-1)!.text;
      return {
        tools: [{ name: "mcp__krewbot__mail_read", input: { threadId: "<quote-9@builder.example>", messageId: "INBOX:9", from: 20000 } }],
      };
    });
    t.fake.enqueue((req) => {
      rest = req.toolResults.at(-1)!.text;
      return { text: "done" };
    });
    await t.ask(t.mainChatId, "What does the quote say about the deposit?");

    expect(first).not.toContain(clause);
    expect(first).toContain(
      '[Showing characters 1–20,000 of 32,851. Call mail_read with threadId "<quote-9@builder.example>", messageId "INBOX:9" and from: 20000 for more.]',
    );
    expect(rest).toContain(clause);
    expect(rest).toContain("[Showing characters 20,001–32,851 of 32,851.]");
    expect(rest).toContain("y".repeat(32_851 - 22_000 - clause.length));
  } finally {
    await t.stop();
  }
}, 60000);
