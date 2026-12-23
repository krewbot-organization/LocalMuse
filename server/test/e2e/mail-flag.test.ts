import { expect, test } from "bun:test";
import { startTestServer } from "../support/harness.ts";
import { FakeMailbox, connectFakeMailbox } from "../support/fake-mailbox.ts";

// Flagging is small and undoable (owner, 2026-12-22): no card by default, said with how to undo it; a person who set
// the move permission to Ask gets the card for the exact messages, as before.
test("flagging mail runs at once and says how to undo; set to Ask, it waits for approval of the exact messages", async () => {
  const t = await startTestServer();
  try {
    const box = new FakeMailbox("me@example.com");
    box.add({
      id: "INBOX:1",
      threadId: "t1",
      from: "billing@power.example",
      to: box.email,
      subject: "Overdue: your bill",
      date: "2026-12-01",
      body: "Please pay",
    });
    connectFakeMailbox(t, box);
    const tools = [{ name: "mcp__krewbot__mail_flag", input: { ids: ["INBOX:1"] } }];
    let said = "";
    t.fake.enqueue({ tools }, (req) => ((said = req.toolResults.at(-1)!.text), { text: "Flagged" }));
    await t.ask(t.mainChatId, "Flag the overdue bill");
    expect(box.flagged).toEqual([{ id: "INBOX:1", flagged: true }]);
    expect(said).toBe("Flagged 1 of 1. Tell the user; to undo, call mail_flag with flagged: false.");
    expect((await t.host.call("approvals.list", { status: "pending" })).approvals).toEqual([]);

    await t.host.call("connections.setPermission", { id: "imap", permission: "organize", value: "ask" });
    const off = [{ name: "mcp__krewbot__mail_flag", input: { ids: ["INBOX:1"], flagged: false } }];
    t.fake.enqueue({ tools: off }, { text: "Waiting for your OK" });
    await t.ask(t.mainChatId, "Unflag it");
    const [card] = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    expect(card!.action).toContain("Unflag 1 email in me@example.com: “Overdue: your bill” from billing@power.example");
    expect(card!.kind).toBe("connection");
    expect(card!.scope).toContain("/organize");
    expect(box.flagged).toEqual([{ id: "INBOX:1", flagged: true }]);
    t.fake.enqueue({ tools: off }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    await t.host.call("approvals.decide", { id: card!.id, decision: "approve" });
    await t.app.services.turns.idle(t.mainChatId);
    expect(box.flagged.at(-1)).toEqual({ id: "INBOX:1", flagged: false });
  } finally {
    await t.stop();
  }
}, 60000);
