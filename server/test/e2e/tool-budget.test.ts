// The total app-tool budget (reviews 2026-11-15): many small apps can't fill the model's context; past
// LISTED_MAX tools the biggest go behind find_tools too.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { LISTED_MAX } from "../../src/mcp/endpoint.ts";
import { startFakeConnector, type FakeConnector } from "../support/fake-connector.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
const apps: FakeConnector[] = [];
beforeAll(async () => {
  // The original layout: apps' tools are listed (on the stable context all of them are behind find_tools).
  t = await startTestServer({ stableContext: false });
  for (const [name, bulk] of [
    ["Alpha", 20],
    ["Beta", 24],
    ["Gamma", 18],
  ] as const) {
    const app = startFakeConnector({ auth: false, bulk });
    apps.push(app);
    await t.host.call("connectors.add", { url: app.url, name });
  }
}, 60_000);
afterAll(async () => {
  await t?.stop();
  for (const a of apps) a.stop();
}, 30_000);

test("past the budget the biggest app goes behind find_tools; the others stay listed", async () => {
  t.fake.enqueue({ text: "ok" });
  await t.ask(t.mainChatId, "hi");
  const offered = ((t.fake.mainRequests.at(-1)!.body.tools ?? []) as Array<{ name: string }>).map((x) => x.name);
  const of = (slug: string) => offered.filter((n) => n.startsWith(`mcp__krewbot__${slug}__`)).length;
  expect(of("beta")).toBe(0);
  expect(of("alpha")).toBe(22);
  expect(of("gamma")).toBe(20);
  expect(of("alpha") + of("gamma")).toBeLessThanOrEqual(LISTED_MAX);
  expect(offered).toContain("mcp__krewbot__find_tools");
}, 60_000);
