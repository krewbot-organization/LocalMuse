// Connectors (design §15, decisions of 2026-11-07) end to end: a real MCP server behind the MCP
// authorization flow (fake-connector.ts), the real server and Claude engine; only the model is scripted.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { startFakeConnector, type FakeConnector } from "../support/fake-connector.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
let remote: FakeConnector;
let open: FakeConnector;
beforeEach(async () => {
  // The original layout: the model calls the apps' tools by name (on the stable context, through run_tool:
  // stable-context.test.ts).
  t = await startTestServer({ stableContext: false });
  remote = startFakeConnector();
  open = startFakeConnector({ auth: false });
}, 30_000);
afterEach(async () => {
  await t?.stop();
  remote?.stop();
  open?.stop();
}, 30_000);

const tool = (name: string, input: Record<string, unknown> = {}) => ({ name: `mcp__krewbot__${name}`, input });
const offered = () => t.fake.mainRequests.flatMap((r) => ((r.body.tools ?? []) as Array<{ name: string }>).map((x) => x.name));
/** What the sign-in page sends the browser back to (the app hands this URL to the server). */
const signInAndReturn = async (authUrl: string) => {
  const res = await fetch(authUrl, { redirect: "manual" });
  return res.headers.get("location")!;
};

async function connectTracker() {
  const added = await t.host.call("connectors.add", { url: remote.url, name: "Tracker" });
  await t.host.call("connectors.completeSignIn", { callbackUrl: await signInAndReturn(added.authUrl!) });
  return added.connector.id;
}

describe("connectors", () => {
  test("adding one starts the MCP sign-in (discovery, registration, PKCE); the callback connects it", async () => {
    const added = await t.host.call("connectors.add", { url: remote.url, name: "Tracker" });
    expect(added.connector).toMatchObject({ name: "Tracker", url: remote.url, status: "needs_signin", enabled: true, tools: [] });
    expect(remote.registrations).toBe(1);
    const auth = new URL(added.authUrl!);
    expect(auth.searchParams.get("redirect_uri")).toBe("krewbot://oauth/callback");
    expect(auth.searchParams.get("code_challenge_method")).toBe("S256");

    const back = await signInAndReturn(added.authUrl!);
    expect(back.startsWith("krewbot://oauth/callback?code=")).toBe(true);
    // A made-up state is refused.
    await expect(t.host.call("connectors.completeSignIn", { callbackUrl: back.replace(/state=[^&]+/, "state=nope.x") })).rejects.toThrow();
    const { connector } = await t.host.call("connectors.completeSignIn", { callbackUrl: back });
    expect(connector.status).toBe("ok");
    expect(connector.tools).toEqual([
      { name: "create_issue", title: "Create issue", description: "Create an issue", readOnly: false, permission: "allow", allowed: true },
      { name: "list_issues", title: "List issues", description: "List open issues", readOnly: true, permission: "allow", allowed: true },
    ]);
    // The tokens stay with the server: nothing about them in what clients see.
    expect(JSON.stringify(await t.host.call("connectors.list", {}))).not.toContain("at-");
  }, 60_000);

  test("the agent uses its tools: reads and ordinary changes run; Ask queues an approval; Deny hides it", async () => {
    const id = await connectTracker();
    // The change first: after an app's data in the turn, a change asks (untrusted-input.test.ts).
    let created = "";
    t.fake.enqueue(
      { tools: [tool("tracker__create_issue", { title: "Order grippers" })] },
      (req) => {
        created = req.toolResults[0]!.text;
        return { tools: [tool("tracker__list_issues", { query: "open" })] };
      },
      (req) => ({ text: `${created}\n---\n${req.toolResults[0]!.text}` }),
    );
    const reply = await t.ask(t.mainChatId, "what's open, and file one");
    expect(offered()).toContain("mcp__krewbot__tracker__list_issues");
    const text = textOf(reply);
    expect(text).toContain("ENG-1 Fix the gripper");
    expect(text).toContain("Created ENG-3");
    expect(remote.calls.map((c) => c.tool)).toEqual(["create_issue", "list_issues"]);
    expect(remote.calls[0]!.token).toMatch(/^at-/);
    expect(reply.parts.filter((p) => p.type === "tool")[1]).toMatchObject({ name: "Tracker: List issues" });

    // Runs by default, but with other people on it (guests, recipients) it asks first.
    t.fake.enqueue({ tools: [tool("tracker__create_issue", { title: "Kickoff", attendees: ["anna@acme.com"] })] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    const withGuests = textOf(await t.ask(t.mainChatId, "file one and invite Anna"));
    expect(withGuests).toContain("needs the user's approval");
    expect(remote.calls).toHaveLength(2);
    const guestsApproval = (await t.host.call("approvals.list", { status: "pending" })).approvals.at(-1)!;
    expect(guestsApproval.action).toBe("Tracker: Create issue\nAttendees: anna@acme.com\nTitle: Kickoff");

    // Switched to Ask: every call asks first.
    const asked = (await t.host.call("connectors.setPermission", { id, tool: "create_issue", permission: "ask" })).connector;
    expect(asked.tools[0]).toMatchObject({ permission: "ask", choice: "ask", allowed: false });
    t.fake.enqueue({ tools: [tool("tracker__create_issue", { title: "Order arms" })] }, (req) => ({ text: req.toolResults[0]!.text }));
    const queued = textOf(await t.ask(t.mainChatId, "file another"));
    expect(queued).toMatch(/queued as #\d+/);
    const approvalId = Number(queued.match(/#(\d+)/)![1]);
    const approval = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.id === approvalId)!;
    expect(approval.action).toBe("Tracker: Create issue\nTitle: Order arms");
    t.fake.enqueue(
      (req) => {
        expect(req.lastUser).toContain(`#${approvalId} approved, do it now`);
        return { tools: [tool("tracker__create_issue", { title: "Order arms" })] };
      },
      (req) => ({ text: req.toolResults[0]!.text }),
    );
    const done = t.host.waitFor(
      (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).startsWith("Created ENG-3 “Order arms”"),
      60_000,
    );
    await t.host.call("approvals.decide", { id: approvalId, decision: "approve" });
    await done;
    await t.app.services.turns.idle(t.mainChatId);
    expect(remote.calls.map((c) => c.tool)).toEqual(["create_issue", "list_issues", "create_issue"]);
    // Kept in settings.json, by slug.
    expect(t.app.services.settings.file.value.connectors?.permissions).toEqual({ tracker: { create_issue: "ask" } });

    // Deny for the whole connector: its tools aren't offered, and a call is refused.
    const denied = (await t.host.call("connectors.setPermission", { id, permission: "deny" })).connector;
    expect(denied).toMatchObject({ choice: "deny" });
    expect(denied.tools.map((x) => x.permission)).toEqual(["ask", "deny"]); // the tool's own choice wins
    await t.host.call("connectors.setPermission", { id, tool: "create_issue", permission: null });
    t.fake.reset();
    t.fake.enqueue({ tools: [tool("tracker__list_issues")] }, (req) => ({ text: req.toolResults[0]!.text }));
    // (Claude Code refuses a tool that isn't listed before our endpoint sees it.)
    expect(textOf(await t.ask(t.mainChatId, "list"))).toMatch(/turned off Tracker: List issues|No such tool available/);
    expect(remote.calls.length).toBe(3);
    expect(offered().some((n) => n.includes("tracker__"))).toBe(false);
    await t.host.call("connectors.setPermission", { id, permission: null });
    expect(t.app.services.settings.file.value.connectors?.permissions).toEqual({});
  }, 120_000);

  test("a change carrying a passport number asks even where it runs freely, until its own Always for that app", async () => {
    await connectTracker();
    const file = (title: string) => {
      t.fake.enqueue({ tools: [tool("tracker__create_issue", { title })] }, (req) => ({ text: req.toolResults[0]!.text }));
      return t.ask(t.mainChatId, "file it").then(textOf);
    };
    expect(await file("Visa: book the photo")).toContain("Created");
    const queued = await file("Visa: passport number YA0000153");
    const id = Number(/queued as #(\d+)/.exec(queued)![1]);
    const card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.id === id)!;
    expect(card.action).toContain("It includes your passport number.");
    expect(card.alwaysLabel).toBe("Always allow sending your passport number to Tracker");
    await t.host.call("approvals.decide", { id, decision: "reject", always: false });
    expect(remote.calls.map((c) => c.tool)).toEqual(["create_issue"]);
  }, 60_000);

  test("an expired access token is refreshed; off means its tools aren't offered; Remove forgets it", async () => {
    const id = await connectTracker();
    remote.expireAccess();
    t.fake.enqueue({ tools: [tool("tracker__list_issues")] }, (req) => ({ text: req.toolResults[0]!.text }));
    expect(textOf(await t.ask(t.mainChatId, "list again"))).toContain("ENG-2 Calibrate the arm");
    expect(remote.refreshes).toBe(1);

    await t.host.call("connectors.setEnabled", { id, enabled: false });
    t.fake.reset();
    t.fake.enqueue({ text: "ok" });
    await t.ask(t.mainChatId, "anything");
    expect(offered().some((n) => n.includes("tracker__"))).toBe(false);

    await t.host.call("connectors.remove", { id });
    expect((await t.host.call("connectors.list", {})).connectors).toEqual([]);
    expect(t.app.services.settings.file.value.connectors?.disabled).toEqual([]); // a later "tracker" starts on
  }, 90_000);

  test("a server without sign-in connects at once; the agent asks for connectors by name with a card", async () => {
    t.fake.enqueue({ tools: [tool("connector_request", { name: "Notes", reason: "To read your project notes" })] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    expect(textOf(await t.ask(t.mainChatId, "can you read my notes app?"))).toContain("A card is now showing");
    const msgs = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages;
    const card = msgs.find((m) => m.parts.some((p) => p.type === "card" && p.card === "connector_request"))!;
    expect(card.parts[0]).toEqual({
      type: "card",
      card: "connector_request",
      // Not a tested app and no Composio yet: the card's first step is signing in to Composio.
      connector: {
        name: "Notes",
        url: "composio:notes",
        reason: "To read your project notes",
        action: "composio",
        // Composio's logo for it, by key at once; the apps ask for it while it downloads.
        logoKey: expect.stringMatching(/^[a-f0-9]{32}$/),
      },
    });

    const added = await t.host.call("connectors.add", { url: open.url, name: "Notes", messageId: card.id });
    await t.app.services.turns.idle(t.mainChatId); // the note to the agent was queued before the call returned
    expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("The user connected Notes; its tools are yours from your next turn. Carry on.");
    expect(added.authUrl).toBeUndefined();
    expect(added.connector).toMatchObject({ name: "Notes", status: "ok" });
    expect(added.connector.tools.map((x) => x.name)).toEqual(["create_issue", "list_issues"]);
    const after = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.find((m) => m.id === card.id)!;
    expect(after.parts[0]).toMatchObject({ done: true });

    // Asking again for the same one is refused.
    t.fake.enqueue({ tools: [tool("connector_request", { name: "Notes" })] }, (req) => ({ text: req.toolResults[0]!.text }));
    expect(textOf(await t.ask(t.mainChatId, "again"))).toContain("Notes is already connected");
    await expect(t.host.call("connectors.add", { url: "ftp://x.example.com" })).rejects.toThrow(/https/);
  }, 90_000);

  test("a tested app by name gets its logo; an added one that stopped working gets Reconnect or Turn on", async () => {
    const lastCard = async () =>
      (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
        m.parts.some((p) => p.type === "card" && p.card === "connector_request"),
      )!;
    t.fake.enqueue({ tools: [tool("connector_request", { name: "Notion", reason: "Your meeting notes" })] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    await t.ask(t.mainChatId, "use my notion");
    expect((await lastCard()).parts[0]).toMatchObject({
      connector: { name: "Notion", url: "https://mcp.notion.com/mcp", logo: "notion", reason: "Your meeting notes" },
    });
    t.fake.enqueue({ tools: [tool("connector_request", { name: "Frobnitz" })] }, (req) => ({ text: req.toolResults[0]!.text }));
    expect(textOf(await t.ask(t.mainChatId, "use frobnitz"))).toContain("A card is now showing");
    expect((await lastCard()).parts[0]).toMatchObject({ connector: { name: "Frobnitz", action: "composio" } });

    // Added but not signed in: the card signs in again, and is done once it works.
    const added = await t.host.call("connectors.add", { url: remote.url, name: "Tracker" });
    t.fake.enqueue({ tools: [tool("connector_request", { name: "Tracker" })] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    await t.ask(t.mainChatId, "file it in the tracker");
    // Its card can be saved a moment after the reply on a slow machine (CI): wait for it, not for the last one.
    let reconnect = await lastCard();
    for (let end = Date.now() + 10_000; (reconnect.parts[0] as { connector?: { name?: string } }).connector?.name !== "Tracker";) {
      if (Date.now() > end) break;
      await Bun.sleep(50);
      reconnect = await lastCard();
    }
    expect(reconnect.parts[0]).toMatchObject({ connector: { action: "reconnect", connectorId: added.connector.id } });
    await t.host.call("connectors.completeSignIn", { callbackUrl: await signInAndReturn(added.authUrl!) });
    await t.app.services.turns.idle(t.mainChatId);
    expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("Tracker is working again. Carry on.");
    expect((await lastCard()).parts[0]).toMatchObject({ done: true });

    // Turned off: the card turns it on.
    await t.host.call("connectors.setEnabled", { id: added.connector.id, enabled: false });
    t.fake.enqueue({ tools: [tool("connector_request", { name: "Tracker" })] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    expect(textOf(await t.ask(t.mainChatId, "file it in the tracker"))).toContain("A card is now showing");
    expect((await lastCard()).parts[0]).toMatchObject({ connector: { action: "enable" } });
    await t.host.call("connectors.setEnabled", { id: added.connector.id, enabled: true });
    expect((await lastCard()).parts[0]).toMatchObject({ done: true });
  }, 90_000);
});
