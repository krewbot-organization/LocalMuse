import { expect, test } from "bun:test";
import { startTestServer } from "../support/harness.ts";
import { FakeMailbox, connectFakeMailbox } from "../support/fake-mailbox.ts";

// mail_move and mail_flag take message ids. The model only has the ids that mail_search and
// mail_read show it, so both must show them, and the ids they show must work.
test("message ids from mail_search and mail_read are the ids mail_flag and mail_move act on", async () => {
  const t = await startTestServer();
  try {
    const box = new FakeMailbox("me@example.com");
    box.add({
      id: "INBOX:7",
      threadId: "<bill-7@power.example>",
      from: "billing@power.example",
      to: box.email,
      subject: "Overdue: your bill",
      date: "2026-12-01",
      body: "Please pay",
    });
    connectFakeMailbox(t, box);
    const idIn = (text: string, pattern: RegExp) => {
      const id = pattern.exec(text)?.[1];
      if (!id) throw new Error(`No message id in: ${text}`);
      return id;
    };

    // The ids are what's checked here: with the person's own Ask, each step waits on its card as before.
    await t.host.call("connections.setPermission", { id: "imap", permission: "organize", value: "ask" });
    // Search, then flag the message by the id the search showed.
    let fromSearch = "";
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_search", input: { query: "from:billing@power.example" } }] }, (req) => {
      fromSearch = idIn(req.toolResults.at(-1)!.text, /\bmessage (\S+)/);
      return { tools: [{ name: "mcp__krewbot__mail_flag", input: { ids: [fromSearch] } }] };
    });
    await t.ask(t.mainChatId, "Flag the overdue bill");
    expect(fromSearch).toBe("INBOX:7");
    const [flagCard] = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_flag", input: { ids: [fromSearch] } }] }, (req) => ({
      text: req.toolResults.at(-1)!.text,
    }));
    await t.host.call("approvals.decide", { id: flagCard!.id, decision: "approve" });
    await t.app.services.turns.idle(t.mainChatId);
    expect(box.flagged).toEqual([{ id: "INBOX:7", flagged: true }]);

    // Read the thread, then archive the message by the id the read showed.
    let fromRead = "";
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_read", input: { threadId: "<bill-7@power.example>" } }] }, (req) => {
      fromRead = idIn(req.toolResults.at(-1)!.text, /^Message ID: (\S+)$/m);
      return { tools: [{ name: "mcp__krewbot__mail_move", input: { ids: [fromRead], to: "archive" } }] };
    });
    await t.ask(t.mainChatId, "Archive it");
    expect(fromRead).toBe("INBOX:7");
    const [moveCard] = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__mail_move", input: { ids: [fromRead], to: "archive" } }] }, (req) => ({
      text: req.toolResults.at(-1)!.text,
    }));
    await t.host.call("approvals.decide", { id: moveCard!.id, decision: "approve" });
    await t.app.services.turns.idle(t.mainChatId);
    expect(box.moved).toEqual([{ id: "INBOX:7", to: "archive" }]);
  } finally {
    await t.stop();
  }
}, 60000);
