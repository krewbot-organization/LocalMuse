// Try again on a card whose page closed (owner, 2026-12-05): a page waiting on the user is kept 30 minutes; when it
// closes, its approval expires and the card offers Try again. A tap asks the agent, in a new turn of that chat, to
// redo that step (a fresh page, a new approval). Once per card; nothing to try again on any other card.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { PAGE_CLOSED } from "../../src/approvals/approvals.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t.stop();
});

test("an approval whose page closed offers Try again, which asks the agent to redo that step, once", async () => {
  const approvals = t.app.services.approvals;
  const action = "Click “Place order” on shop.example.com";
  const closed = approvals.queue(t.mainChatId, "browser_click", JSON.stringify({ browser: "b7", ref: "e3" }), action);
  const timedOut = approvals.queue(t.mainChatId, "browser_click", JSON.stringify({ browser: "b8", ref: "e4" }), "Click “Pay”");
  expect(closed.offersRetry).toBeUndefined();
  // The page closed (as Browsers' onClosed does), and another card expired for some other reason.
  approvals.expire(PAGE_CLOSED, (_tool, key) => key.includes('"b7"'), t.mainChatId);
  approvals.expire("the worker was stopped", (_tool, key) => key.includes('"b8"'), t.mainChatId);
  const cards = (await t.host.call("approvals.list", {})).approvals;
  expect(cards.find((a) => a.id === closed.id)).toMatchObject({ status: "expired", expiredReason: PAGE_CLOSED, offersRetry: true });
  expect(cards.find((a) => a.id === timedOut.id)!.offersRetry).toBeUndefined();

  let asked = "";
  t.fake.enqueue((req) => {
    asked = req.lastUser;
    return { text: "Opening the page again." };
  });
  const done = t.host.waitFor((e) => e.type === "message.upserted" && e.message.status === "complete", 60_000);
  const { approval } = await t.host.call("approvals.retry", { id: closed.id });
  expect(approval.offersRetry).toBeUndefined();
  await done;
  // The reply is out, but its turn still commits the memory wiki: done before this file's server stops (CI: that
  // commit's git, still running into afterAll, hung the stop for good).
  await t.app.services.turns.idle(t.mainChatId);
  expect(asked).toContain(`The user asked to try this again: ${action}`);
  expect(asked).toContain("ask for a new approval");

  await expect(t.host.call("approvals.retry", { id: closed.id })).rejects.toThrow(/tried again, once/);
  await expect(t.host.call("approvals.retry", { id: timedOut.id })).rejects.toThrow(/tried again, once/);
}, 90_000);

test("Try again on a card whose chat was deleted: a clear error, and the card stays as it was", async () => {
  const approvals = t.app.services.approvals;
  const { chat } = await t.host.call("chats.create", { title: "Shopping" });
  const card = approvals.queue(chat.id, "browser_click", JSON.stringify({ browser: "b9", ref: "e1" }), "Click “Buy”");
  approvals.expire(PAGE_CLOSED, (_tool, key) => key.includes('"b9"'), chat.id);
  await t.host.call("chats.delete", { chatId: chat.id });
  await expect(t.host.call("approvals.retry", { id: card.id })).rejects.toThrow(/chat was deleted/);
  expect(approvals.get(card.id).offersRetry).toBe(true);
}, 30_000);
