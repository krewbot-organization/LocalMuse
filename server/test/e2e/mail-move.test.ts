import { expect, test } from "bun:test";
import { startTestServer } from "../support/harness.ts";
import { FakeMailbox, connectFakeMailbox } from "../support/fake-mailbox.ts";

test("archiving, trashing or moving mail waits for approval of the exact messages and folder", async () => {
  const t = await startTestServer();
  try {
    const box = new FakeMailbox("me@example.com");
    box.add(
      {
        id: "INBOX:1",
        threadId: "t1",
        from: "deals@shop.example",
        to: box.email,
        subject: "Flash sale",
        date: "2026-12-01",
        body: "50% off",
      },
      {
        id: "INBOX:2",
        threadId: "t2",
        from: "news@paper.example",
        to: box.email,
        subject: "Weekly news",
        date: "2026-12-02",
        body: "News",
      },
    );
    connectFakeMailbox(t, box);
    const input = { ids: ["INBOX:1", "INBOX:2"], to: "trash" };
    const tools = [{ name: "mcp__krewbot__mail_move", input }];
    t.fake.enqueue({ tools }, { text: "Waiting for your OK" });
    await t.ask(t.mainChatId, "Trash the promos");
    const [card] = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    expect(card!.action).toContain("Move 2 emails in me@example.com to Trash");
    expect(card!.action).toContain("Flash sale");
    expect(box.moved).toEqual([]);
    t.fake.enqueue({ tools }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    await t.host.call("approvals.decide", { id: card!.id, decision: "approve" });
    await t.app.services.turns.idle(t.mainChatId);
    expect(box.moved).toEqual([
      { id: "INBOX:1", to: "trash" },
      { id: "INBOX:2", to: "trash" },
    ]);
    const bad = [{ name: "mcp__krewbot__mail_move", input: { ids: ["INBOX:1"], to: "Somewhere/../x" } }];
    t.fake.enqueue({ tools: bad }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    await t.ask(t.mainChatId, "Move it");
    expect(box.moved).toHaveLength(2);
  } finally {
    await t.stop();
  }
}, 60000);
