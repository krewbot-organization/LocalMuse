// Checking a server for the move signs in to it over ssh, so it asks first, on the move's card,
// worded as a read-only check. transfer_start never logs in before its own card: its plan comes from that
// check while it's recent (no second check card), or says Docker is installed only if missing.
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { TargetFacts } from "../../src/migration/migration.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });
const lastResult = (req: { toolResults: Array<{ text: string }> }) => req.toolResults.at(-1)!.text;

let t: TestServer;
const logins: string[] = [];
beforeAll(async () => {
  t = await startTestServer({});
  // The ssh login itself (an external machine): counted, never made.
  t.app.services.migration.inspect = async (target: string): Promise<TargetFacts> => {
    logins.push(target);
    return { reachable: true, os: "Linux", arch: "x86_64", root: true, sudo: true, docker: true, existingContainer: false, freeGb: 40 };
  };
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

async function agentCalls(name: string, input: Record<string, unknown>): Promise<string> {
  t.fake.enqueue({ tools: [tool(name, input)] }, (req) => ({ text: lastResult(req) }));
  return textOf(await t.ask(t.mainChatId, "move to my server"));
}

const pendingFor = async (text: string) =>
  (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.action.includes(text));

test("the check asks on the move's card before any login; the start's card reuses it", async () => {
  expect(await agentCalls("transfer_check_target", { ssh: "root@vps.example" })).toContain("queued as #");
  expect(logins).toEqual([]);
  const card = (await pendingFor("Check root@vps.example"))!;
  expect(card).toMatchObject({ kind: "move" });
  expect(card.action).toContain("Read-only");

  // Approved: the agent is told to call it again, and then it logs in.
  t.fake.enqueue({ tools: [tool("transfer_check_target", { ssh: "root@vps.example" })] }, (req) => ({ text: lastResult(req) }));
  const checked = t.host.waitFor(
    (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).includes("Docker installed, 40 GB free"),
    60_000,
  );
  await t.host.call("approvals.decide", { id: card.id, decision: "approve" });
  await checked;
  await t.app.services.turns.idle(t.mainChatId);
  expect(logins).toEqual(["root@vps.example"]);

  // The start: no login, one card, its plan from the check (Docker is there).
  expect(await agentCalls("transfer_start", { ssh: "root@vps.example" })).toContain("queued as #");
  const start = (await pendingFor("Move KrewBot to root@vps.example"))!;
  expect(start.action).not.toContain("Install Docker");
  expect(logins).toEqual(["root@vps.example"]);
  await t.host.call("approvals.decide", { id: start.id, decision: "reject" });

  // Not checked: still no login before the card.
  expect(await agentCalls("transfer_start", { ssh: "root@other.example" })).toContain("queued as #");
  const other = (await pendingFor("Move KrewBot to root@other.example"))!;
  expect(other.action).toContain("Install Docker on root@other.example if it isn't there");
  expect(logins).toEqual(["root@vps.example"]);
  await t.host.call("approvals.decide", { id: other.id, decision: "reject" });
}, 60_000);
