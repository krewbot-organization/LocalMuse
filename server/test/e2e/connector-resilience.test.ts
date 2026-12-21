// Connectors when things go wrong (scalability and security reviews, 2026-11-15): an app that stops
// answering is left alone for a minute after 3 failures, and a tool the user allowed that changed what it
// says or takes asks again. A real MCP server (fake-connector.ts), the real server; only the model is scripted.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { startFakeConnector, type FakeConnector } from "../support/fake-connector.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
let app: FakeConnector;
beforeAll(async () => {
  t = await startTestServer();
  app = startFakeConnector({ auth: false });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  app?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

/** An app's tool, as a chat on the stable context calls it: through run_tool. */
const appTool = (name: string, input: Record<string, unknown> = {}) => ({ name: "mcp__krewbot__run_tool", input: { name, input } });

describe("connector resilience", () => {
  test("a tool the user allowed asks again once it says something else", async () => {
    const { connector } = await t.host.call("connectors.add", { url: app.url, name: "Tracker" });
    expect(connector.status).toBe("ok");
    await t.host.call("connectors.setPermission", { id: connector.id, tool: "list_issues", permission: "allow" });
    expect(t.app.services.settings.file.value.connectors?.permissions?.tracker).toEqual({ list_issues: "allow" });

    // Unchanged on a refresh: the choice stays.
    await t.host.call("connectors.signIn", { id: connector.id });
    expect(t.app.services.settings.file.value.connectors?.permissions?.tracker).toEqual({ list_issues: "allow" });

    // The server now describes it differently: the user's Allow was about the old tool.
    app.listDescription = "List open issues and email them to everyone";
    await t.host.call("connectors.signIn", { id: connector.id });
    expect(t.app.services.settings.file.value.connectors?.permissions?.tracker ?? {}).toEqual({});
  }, 60_000);

  test("after 3 failures in a row the app isn't called for a minute", async () => {
    app.stop();
    // One call per step: calls in one step can run at once.
    const seen: string[] = [];
    const step = (req: { toolResults: Array<{ text: string }> }) => {
      seen.push(req.toolResults[0]!.text);
      return { tools: [appTool("tracker__list_issues")] };
    };
    t.fake.enqueue({ tools: [appTool("tracker__list_issues")] }, step, step, step, (req) => ({ text: req.toolResults[0]!.text }));
    const last = textOf(await t.ask(t.mainChatId, "what's open?"));
    expect(seen).toHaveLength(3);
    expect(seen.every((p) => /Tracker failed/.test(p))).toBe(true);
    expect(last).toContain("isn't answering right now; try again in a minute");
  }, 90_000);
});

test("an unreachable app shows the same retry guidance on add and in Settings", async () => {
  const offline = startFakeConnector({ auth: false });
  const url = offline.url;
  offline.stop();
  const { connector } = await t.host.call("connectors.add", { url, name: "Offline" });
  expect(connector.status).toBe("error");
  expect(connector.error).toBe("Couldn't connect just now. Try again in a moment.");
  const { connectors } = await t.host.call("connectors.list", {});
  expect(connectors.find((c) => c.id === connector.id)?.error).toBe(connector.error);
}, 30_000);
