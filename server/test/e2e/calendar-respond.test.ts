import { expect, test } from "bun:test";
import { startTestServer, textOf } from "../support/harness.ts";
import { FakeMailbox, connectFakeMailbox } from "../support/fake-mailbox.ts";

const NY = { timeZone: "America/New_York" };

function inviteBox() {
  const box = new FakeMailbox("me@example.com");
  for (const [id, summary, start] of [
    ["review", "Design review", "2026-12-18T15:00:00.000Z"],
    ["sync", "Weekly sync", "2026-12-21T14:00:00.000Z"],
  ] as const)
    box.addEvent({
      id,
      summary,
      start,
      end: start.replace("T1", "T2"),
      organizer: "anna@acme.com",
      attendees: [
        { email: "anna@acme.com", responseStatus: "accepted" },
        { email: box.email, self: true, responseStatus: "needs-action" },
      ],
    });
  box.addEvent({
    id: "mine",
    summary: "Planning",
    start: "2026-12-19T15:00:00.000Z",
    end: "2026-12-19T16:00:00.000Z",
    organizer: box.email,
    attendees: [{ email: box.email, self: true, responseStatus: "accepted" }, { email: "bob@acme.com" }],
  });
  return box;
}

test("answering an invite shows a card naming the event and the answer, then answers once approved", async () => {
  const t = await startTestServer();
  try {
    const box = inviteBox();
    connectFakeMailbox(t, box);
    const call = (input: Record<string, unknown>) => ({ tools: [{ name: "mcp__krewbot__calendar_respond", input }] });
    const echo = (req: { toolResults: Array<{ text: string }> }) => ({ text: req.toolResults.at(-1)!.text });

    // The list shows where each invite stands; own events show no answer.
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__calendar_list", input: { from: "2026-12-18T00:00:00Z", to: "2026-12-22T00:00:00Z" } }] },
      echo,
    );
    const list = textOf(await t.ask(t.mainChatId, "any invites?", NY));
    expect(list).toContain("“Design review”");
    expect(list.match(/\[invite: needs-action\]/g)).toHaveLength(2);

    // Not an invite: refused without a card.
    t.fake.enqueue(call({ eventId: "mine", answer: "decline" }), echo);
    expect(textOf(await t.ask(t.mainChatId, "decline planning", NY))).toContain("isn't an invite");
    expect((await t.host.call("approvals.list", { status: "pending" })).approvals).toEqual([]);

    // Default levels: still a card, as the organizer hears of it.
    t.fake.enqueue(call({ eventId: "review", answer: "decline" }), echo);
    expect(textOf(await t.ask(t.mainChatId, "decline the review", NY))).toMatch(/queued as #\d+/);
    const [card] = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    expect(card!.action).toBe("Decline “Design review” (Fri 18 Dec, 10:00) as me@example.com (notifies anna@acme.com)");
    expect(card).toMatchObject({
      tool: "calendar_respond",
      kind: "calendar-reply",
      scope: "me@example.com/decline",
      kindLabel: "Decline invites in me@example.com",
      offersAlways: true,
      alwaysLabel: "Always decline invites in me@example.com",
    });
    expect(box.answered).toEqual([]);
    t.fake.enqueue(call({ eventId: "review", answer: "decline" }), echo);
    await t.host.call("approvals.decide", { id: card!.id, decision: "approve" });
    await t.app.services.turns.idle(t.mainChatId);
    expect(box.answered).toEqual([{ id: "review", answer: "decline" }]);
    expect(t.fake.mainRequests.at(-1)!.toolResults.at(-1)!.text).toBe("Declined “Design review”; the calendar tells anna@acme.com.");

    // Answering the same again does nothing.
    t.fake.enqueue(call({ eventId: "review", answer: "decline" }), echo);
    expect(textOf(await t.ask(t.mainChatId, "decline it again", NY))).toBe("“Design review” is already declined.");
    expect(box.answered).toHaveLength(1);
  } finally {
    await t.stop();
  }
}, 60_000);

test("Always covers one account and one answer: Maybe still asks after Always decline", async () => {
  const t = await startTestServer();
  try {
    const box = inviteBox();
    connectFakeMailbox(t, box);
    const call = (input: Record<string, unknown>) => ({ tools: [{ name: "mcp__krewbot__calendar_respond", input }] });
    const echo = (req: { toolResults: Array<{ text: string }> }) => ({ text: req.toolResults.at(-1)!.text });

    t.fake.enqueue(call({ eventId: "review", answer: "decline" }), echo);
    await t.ask(t.mainChatId, "decline the review", NY);
    const [card] = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    t.fake.enqueue(call({ eventId: "review", answer: "decline" }), echo);
    await t.host.call("approvals.decide", { id: card!.id, decision: "approve", always: true });
    await t.app.services.turns.idle(t.mainChatId);
    expect((await t.host.call("always.list", {})).always).toContainEqual(
      expect.objectContaining({ kind: "calendar-reply", scope: "me@example.com/decline", label: "Decline invites in me@example.com" }),
    );

    // Another decline: no card.
    t.fake.enqueue(call({ eventId: "sync", answer: "decline" }), echo);
    expect(textOf(await t.ask(t.mainChatId, "decline the sync", NY))).toContain("Declined “Weekly sync”");
    expect(box.answered.map((x) => x.id)).toEqual(["review", "sync"]);

    // Maybe is its own answer: a card.
    t.fake.enqueue(call({ eventId: "review", answer: "maybe" }), echo);
    expect(textOf(await t.ask(t.mainChatId, "maybe the review after all", NY))).toMatch(/queued as #\d+/);
    const [maybe] = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    expect(maybe!.action).toStartWith("Answer Maybe to “Design review”");
    expect(maybe!.alwaysLabel).toBe("Always answer Maybe to invites in me@example.com");
    expect(box.answered).toHaveLength(2);
  } finally {
    await t.stop();
  }
}, 60_000);

test("with Move and cancel events, answer invites set to Don't allow, the tool is hidden", async () => {
  const t = await startTestServer();
  try {
    connectFakeMailbox(t, inviteBox());
    expect(t.app.services.mcp.offeredNames()).toContain("calendar_respond");
    await t.host.call("connections.setPermission", { id: "imap", permission: "change_events", value: "deny" });
    expect(t.app.services.mcp.offeredNames()).not.toContain("calendar_respond");
  } finally {
    await t.stop();
  }
}, 60_000);
