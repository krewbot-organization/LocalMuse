// A slow answer the device gave up on (a voice call waits 15 s) is withdrawn, so it never takes effect when it
// arrives late: approvals.withdraw, then the decide carrying the same answerId is refused and the card stays
// pending. An answer in time, or one without an answerId (an older app), counts as always. The real server.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({});
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

let n = 0;
const card = () => t.app.services.approvals.queue(t.mainChatId, "Bash", `withdraw-${++n}`, "git push origin main");

test("a decide that arrives after its answer was withdrawn isn't applied", async () => {
  const a = card();
  const { approval } = await t.host.call("approvals.withdraw", { id: a.id, answerId: "late-1" });
  expect(approval.status).toBe("pending");
  await expect(t.host.call("approvals.decide", { id: a.id, decision: "approve", answerId: "late-1" })).rejects.toThrow(/withdrawn/);
  expect(t.app.services.approvals.get(a.id).status).toBe("pending");
  // The card can still be answered: a new answer counts.
  const again = await t.host.call("approvals.decide", { id: a.id, decision: "approve", answerId: "late-2" });
  expect(again.approval.status).toBe("approved");
});

test("an answer in time is applied, and withdrawing it after says so", async () => {
  const a = card();
  const { approval } = await t.host.call("approvals.decide", { id: a.id, decision: "reject", answerId: "quick-1" });
  expect(approval.status).toBe("rejected");
  expect((await t.host.call("approvals.withdraw", { id: a.id, answerId: "quick-1" })).approval.status).toBe("rejected");
});

test("a decide without an answerId (an older app) is applied as before", async () => {
  const a = card();
  expect((await t.host.call("approvals.decide", { id: a.id, decision: "approve" })).approval.status).toBe("approved");
});
