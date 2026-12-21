import { expect, test } from "bun:test";
import { startTestServer } from "../support/harness.ts";
import { FakeMailbox, connectFakeMailbox } from "../support/fake-mailbox.ts";

test("flagging or unflagging mail waits for approval of the exact messages, on the move permission", async () => {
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
    t.fake.enqueue({ tools }, { text: "Waiting for your OK" });
    await t.ask(t.mainChatId, "Flag the overdue bill");
    const [card] = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    expect(card!.action).toContain("Flag 1 email in me@example.com: “Overdue: your bill” from billing@power.example");
    expect(card!.kind).toBe("connection");
    expect(card!.scope).toContain("/organize");
    expect(box.flagged).toEqual([]);
    t.fake.enqueue({ tools }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    await t.host.call("approvals.decide", { id: card!.id, decision: "approve" });
    await t.app.services.turns.idle(t.mainChatId);
    expect(box.flagged).toEqual([{ id: "INBOX:1", flagged: true }]);
    // Unflagging is its own card.
    const off = [{ name: "mcp__krewbot__mail_flag", input: { ids: ["INBOX:1"], flagged: false } }];
    t.fake.enqueue({ tools: off }, { text: "Waiting for your OK" });
    await t.ask(t.mainChatId, "Unflag it");
    const [second] = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    expect(second!.action).toContain("Unflag 1 email");
  } finally {
    await t.stop();
  }
}, 60000);
