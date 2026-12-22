// The person approved a form's Submit, and the agent was told
// "#2 approved, do it now: … Sends: …, iban = GB82 WEST …": the card's text, which reads the form, held the IBAN the
// vault had typed. The agent now reads the vault entry's name in its place; the person's card still shows the value.
// A rejection says not to do it another way either.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { until } from "../support/wait.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const IBAN = "GB82 WEST 1234 5698 7654 32";
let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => t?.stop(), 30_000);

test("an approved card's text reaches the agent with the vault value named, not shown; a rejection says not another way either", async () => {
  const { vault, approvals } = t.app.services;
  await vault.set({ name: "club-iban", kind: "secret", value: IBAN });
  const action = `Click “Submit” on club.example.com\nSends: name = Ida Thornbury, iban = ${IBAN}`;
  await until("the vault's values are read", () => approvals.forAgent(action) !== action, 10_000);

  const ok = approvals.queue(t.mainChatId, "browser_click", '{"k":"submit"}', action);
  expect((await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.id === ok.id)!.action).toContain(IBAN);
  t.fake.enqueue({ text: "Submitting." });
  const before = t.fake.mainRequests.length;
  await t.host.call("approvals.decide", { id: ok.id, decision: "approve" });
  await until("the agent hears of it", () => t.fake.mainRequests.length > before, 30_000);
  await t.app.services.turns.idle(t.mainChatId);
  const told = JSON.stringify(t.fake.mainRequests.at(-1)!.body);
  expect(told).toContain(`#${ok.id} approved, do it now`);
  expect(told).toContain("iban = (from vault: club-iban)");
  expect(told).not.toContain("GB82");

  const no = approvals.queue(t.mainChatId, "browser_click", '{"k":"again"}', action);
  await t.host.call("approvals.decide", { id: no.id, decision: "reject" });
  t.fake.enqueue({ text: "OK." });
  await t.ask(t.mainChatId, "what happened?");
  const next = JSON.stringify(t.fake.mainRequests.at(-1)!.body);
  expect(next).toContain(`#${no.id} (`);
  expect(next).toContain("don't do it another way either; ask the person what they want instead");
  expect(next).not.toContain("GB82");
}, 90_000);
