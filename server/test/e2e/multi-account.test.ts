// Several accounts of one app (2026-11-29) end to end: a tested MCP server signed in twice,
// and Gmail through the person's Composio sign-in with a second account from the agent's card. The real
// server and Claude engine; only the model is scripted. Seen on the iPhone: asked for a second Gmail, the
// card refused ("already connected") and the agent sent the person to a Settings screen that doesn't exist.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { startFakeComposioConnect, type FakeComposioConnect } from "../support/fake-composio-connect.ts";
import { startFakeConnector, type FakeConnector } from "../support/fake-connector.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

// The original layout: the model calls the apps' tools by name (on the stable context, through run_tool).
let t: TestServer;
let remote: FakeConnector;
let hub: FakeComposioConnect;
beforeAll(async () => {
  hub = startFakeComposioConnect();
  remote = startFakeConnector();
  t = await startTestServer({ composioConnectUrl: hub.url, stableContext: false });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  remote?.stop();
  hub?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const tool = (name: string, input: Record<string, unknown> = {}) => ({ name: `mcp__krewbot__${name}`, input });
const signInAndReturn = async (authUrl: string) => (await fetch(authUrl, { redirect: "manual" })).headers.get("location")!;
const offeredTool = (name: string) =>
  t.fake.mainRequests
    .flatMap((r) => (r.body.tools ?? []) as Array<{ name: string; description?: string; input_schema?: Record<string, any> }>)
    .findLast((x) => x.name === `mcp__krewbot__${name}`);
const apps = async () => (await t.host.call("connectors.list", {})).connectors;
const lastCard = async () =>
  (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
    m.parts.some((p) => p.type === "card" && p.card === "connector_request"),
  )!;
const cardOf = (m: Awaited<ReturnType<typeof lastCard>>) => m.parts[0] as { done?: boolean; connector?: Record<string, unknown> };

describe("an MCP server with two accounts", () => {
  let appId = "";
  test("Add account signs in again as a second account; the app lists both, the agent sees one set of tools", async () => {
    const added = await t.host.call("connectors.add", { url: remote.url, name: "Tracker" });
    appId = added.connector.id;
    await t.host.call("connectors.completeSignIn", { callbackUrl: await signInAndReturn(added.authUrl!) });

    const second = await t.host.call("connectors.addAccount", { id: appId });
    expect(second.authUrl).toBeTruthy();
    expect(second.connector).toMatchObject({ id: appId, status: "ok" });
    expect(second.connector!.accounts).toMatchObject([
      { label: "Tracker", status: "ok" },
      { label: "Tracker 2", status: "needs_signin" },
    ]);
    const done = await t.host.call("connectors.completeSignIn", { callbackUrl: await signInAndReturn(second.authUrl!) });
    expect(done.connector.id).toBe(appId); // the app, not the account's own row
    expect(done.connector.accounts!.map((a) => a.status)).toEqual(["ok", "ok"]);
    expect((await apps()).map((c) => c.name)).toEqual(["Tracker"]);

    t.fake.enqueue({ text: "ok" });
    await t.ask(t.mainChatId, "hi");
    const listed = offeredTool("tracker__list_issues")!;
    expect(listed.description).toContain("accounts: Tracker, Tracker 2");
    expect(listed.input_schema!.properties.account).toMatchObject({ enum: ["Tracker", "Tracker 2"] });
    expect(listed.input_schema!.required).toContain("account");
    expect(offeredTool("tracker_account__list_issues")).toBeUndefined(); // no copy per account
  }, 60_000);

  test("a call names its account and reaches that account's sign-in; without one nothing is guessed", async () => {
    t.fake.enqueue(
      { tools: [tool("tracker__list_issues", { query: "open" })] },
      { tools: [tool("tracker__list_issues", { query: "open", account: "Tracker 2" })] },
      { tools: [tool("tracker__list_issues", { query: "open", account: "Tracker" })] },
      (req) => ({ text: req.toolResults.map((r) => r.text).join("\n") }),
    );
    const before = remote.calls.length;
    await t.ask(t.mainChatId, "my open issues");
    expect(t.fake.mainRequests[1]!.toolResults[0]!.text).toContain(
      "Several Tracker accounts are connected (Tracker, Tracker 2): say which one with `account`",
    );
    const calls = remote.calls.slice(before);
    expect(calls.map((c) => c.args)).toEqual([{ query: "open" }, { query: "open" }]); // `account` stays with KrewBot
    expect(calls[0]!.token).not.toBe(calls[1]!.token); // two sign-ins, two accounts
  }, 60_000);

  test("an approval for a call on one account never runs the same call on the other", async () => {
    await t.host.call("connectors.setPermission", { id: appId, tool: "create_issue", permission: "ask" });
    const pending = async () =>
      (await t.host.call("approvals.list", { status: "pending" })).approvals.filter((a) => a.tool.endsWith("create_issue"));
    t.fake.enqueue({ tools: [tool("tracker__create_issue", { title: "x", account: "Tracker" })] }, { text: "asked" });
    await t.ask(t.mainChatId, "file it in my scratch account");
    const [card] = await pending();
    expect(card!.action).toContain("Tracker (Tracker)");
    const before = remote.calls.length;
    // Approved for Tracker; the agent then makes the same call on Tracker 2.
    t.fake.enqueue({ tools: [tool("tracker__create_issue", { title: "x", account: "Tracker 2" })] }, { text: "done" });
    await t.host.call("approvals.decide", { id: card!.id, decision: "approve" });
    await until("the turn after the approval", () => t.fake.mainRequests.length >= 2, 30_000);
    await t.app.services.turns.idle(t.mainChatId);
    expect(remote.calls.slice(before)).toEqual([]);
    expect((await pending()).map((a) => a.action)).toEqual([expect.stringContaining("Tracker (Tracker 2)")]);
  }, 60_000);

  test("an approved call still runs on its own account, whatever case the account is typed in", async () => {
    const pending = async () =>
      (await t.host.call("approvals.list", { status: "pending" })).approvals.filter((a) => a.tool.endsWith("create_issue"));
    // Tracker's own sign-in, from a read on it.
    t.fake.enqueue({ tools: [tool("tracker__list_issues", { query: "open", account: "Tracker" })] }, { text: "read" });
    const start = remote.calls.length;
    await t.ask(t.mainChatId, "my open issues on Tracker");
    const token = remote.calls[start]!.token;
    for (const typed of ["Tracker", "tracker"]) {
      const known = new Set((await pending()).map((a) => a.id));
      t.fake.enqueue({ tools: [tool("tracker__create_issue", { title: typed, account: "Tracker" })] }, { text: "asked" });
      await t.ask(t.mainChatId, "file it in Tracker");
      const card = (await pending()).find((a) => !known.has(a.id))!;
      expect(card.action).toContain("Tracker (Tracker)");
      const before = remote.calls.length;
      const requests = t.fake.mainRequests.length;
      t.fake.enqueue({ tools: [tool("tracker__create_issue", { title: typed, account: typed })] }, { text: "done" });
      await t.host.call("approvals.decide", { id: card.id, decision: "approve" });
      await until("the turn after the approval", () => t.fake.mainRequests.length >= requests + 2, 30_000);
      await t.app.services.turns.idle(t.mainChatId);
      expect(remote.calls.slice(before)).toEqual([{ tool: "create_issue", args: { title: typed }, token }]);
    }
  }, 60_000);

  test("removing the app's own account keeps the app (same tools, same settings) on the other one", async () => {
    await t.host.call("connectors.setPermission", { id: appId, tool: "create_issue", permission: "deny" });
    const first = (await apps())[0]!;
    await t.host.call("connectors.remove", { id: first.accounts![0]!.id });
    const [app] = await apps();
    expect(app).toMatchObject({ name: "Tracker", status: "ok" });
    expect(app!.accounts).toBeUndefined();
    expect(app!.tools.find((x) => x.name === "create_issue")?.permission).toBe("deny"); // kept by the app's slug
    t.fake.enqueue({ tools: [tool("tracker__list_issues", { query: "open" })] }, (req) => ({ text: req.toolResults[0]!.text }));
    expect(textOf(await t.ask(t.mainChatId, "my open issues again"))).not.toContain("Several");
    await t.host.call("connectors.remove", { id: app!.id });
    expect(await apps()).toEqual([]);
  }, 60_000);
});

describe("Gmail through the Composio sign-in, a second account from the chat", () => {
  test("asked for another account, the card adds one; until then an already connected app says so", async () => {
    const { authUrl } = await t.host.call("apps.setUpComposio", {});
    await t.host.call("connectors.completeSignIn", { callbackUrl: await signInAndReturn(authUrl!) });
    hub.connected.add("gmail");
    await t.host.call("apps.connect", { id: "gmail" });
    await until("gmail works", async () => (await apps()).find((c) => c.name === "Gmail")?.status === "ok", 20_000);

    t.fake.enqueue(
      { tools: [tool("connector_request", { name: "Gmail" })] },
      () => ({ tools: [tool("connector_request", { name: "Gmail", another_account: true })] }),
      (req) => ({ text: req.toolResults[0]!.text }),
    );
    const reply = textOf(await t.ask(t.mainChatId, "Can I connect a second Gmail account"));
    expect(t.fake.mainRequests[1]!.toolResults[0]!.text).toContain("call again with another_account");
    expect(reply).toContain("add another Gmail account is now showing");
    const card = await lastCard();
    const gmail = (await apps()).find((c) => c.name === "Gmail")!;
    expect(cardOf(card).connector).toMatchObject({ name: "Gmail", action: "addAccount", connectorId: gmail.id });

    // The card's button: Composio's page for a new sign-in, though Gmail is connected.
    const out = await t.host.call("connectors.addAccount", { id: gmail.id, messageId: card.id });
    expect(out.authUrl).toBe(`${hub.base}/link/gmail`);
    expect(cardOf(card).done).toBeFalsy();
    hub.accountCount.set("gmail", 2); // the person finished on Composio's page
    await until("second account works", async () => (await apps()).find((c) => c.name === "Gmail")?.accounts?.[1]?.status === "ok", 20_000);
    await until("card done", async () => cardOf(await lastCard()).done === true);
    await t.app.services.turns.idle(t.mainChatId);
    expect(t.fake.mainRequests.at(-1)!.lastUser).toContain('Another Gmail account is connected: "Gmail 2"');
  }, 60_000);

  test("each call runs as the account it names; a check-in reads both", async () => {
    hub.inbox.push({ messageId: "m1", subject: "Hello" });
    t.fake.enqueue(
      { tools: [tool("find_tools", { query: "gmail fetch emails" })] },
      { tools: [tool("run_tool", { name: "gmail__fetch_emails", input: { max_results: 1, account: "Gmail 2" } })] },
      { tools: [tool("run_tool", { name: "gmail__fetch_emails", input: { max_results: 1, account: "Gmail" } })] },
      { tools: [tool("run_tool", { name: "gmail__fetch_emails", input: { max_results: 1 } })] },
      (req) => ({ text: req.toolResults.map((r) => r.text).join("\n") }),
    );
    const named = hub.accountsNamed.length;
    await t.ask(t.mainChatId, "show my mail");
    // The app's own account was pinned to the one that was the default when the second came.
    expect(hub.accountsNamed.slice(named)).toEqual(["gmail_account-2", "gmail_account-1"]);
    expect(t.fake.mainRequests.at(-1)!.toolResults[0]!.text).toContain("Several Gmail accounts are connected (Gmail, Gmail 2)");

    const probed = hub.accountsNamed.length;
    expect(await t.app.services.connectors.mailOrCalendarChanged(Date.now() - 60_000)).toBe("changed");
    expect(hub.accountsNamed.slice(probed)).toContain("gmail_account-1");
  }, 60_000);
});
