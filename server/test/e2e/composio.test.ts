import { readFileSync } from "node:fs";
// Apps through the user's own Composio project (design §15) end to end: a fake Composio API,
// the real server and Claude engine; only the model is scripted.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { fakeWeb } from "../support/fake-web.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const KEY = "ak_test_composio_key";
// A PNG's signature and header (a 32 px square): what the logo cache checks.
const PNG = Buffer.from("89504e470d0a1a0a0000000d49484452000000200000002008060000007a7af4c3", "hex");
type Call = { method: string; path: string; body?: any; key: string | null };
let calls: Call[] = [];
const accounts = new Map<string, { status: string; toolkit: string; state?: unknown }>();
let api: ReturnType<typeof Bun.serve>;
let t: TestServer;

const tool = (name: string, input: Record<string, unknown> = {}) => ({ name: `mcp__krewbot__${name}`, input });
/** An app's tool, as a chat on the stable context calls it: through run_tool. */
const appTool = (name: string, input: Record<string, unknown> = {}) => ({ name: "mcp__krewbot__run_tool", input: { name, input } });

beforeAll(async () => {
  let n = 0;
  api = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname.replace(/^\/api\/v3\.1/, "");
      const body = req.method === "POST" ? await req.json().catch(() => undefined) : undefined;
      if (path === "/hosted") {
        // Composio's sign-in page: the person signs in; the browser goes back to the app.
        const id = url.searchParams.get("acc")!;
        accounts.get(id)!.status = "ACTIVE";
        return new Response(null, {
          status: 302,
          headers: { location: `krewbot://composio/callback?status=success&connected_account_id=${id}` },
        });
      }
      calls.push({ method: req.method, path: `${path}${url.search}`, body, key: req.headers.get("x-api-key") });
      if (req.headers.get("x-api-key") !== KEY)
        return Response.json({ error: { message: "Invalid API key", status: 401 } }, { status: 401 });
      const base = `http://127.0.0.1:${api.port}`;
      const toolkits = [
        {
          slug: "trello",
          name: "Trello",
          composio_managed_auth_schemes: ["OAUTH2"],
          auth_schemes: ["OAUTH2"],
          meta: { description: "Boards and cards", logo: "https://logos.composio.example/api/trello" },
        },
        {
          slug: "airtable",
          name: "Airtable",
          auth_schemes: ["API_KEY"],
          meta: { description: "Bases and records" },
          auth_config_details: [
            {
              mode: "API_KEY",
              fields: {
                connected_account_initiation: {
                  required: [{ name: "generic_api_key", displayName: "API key", is_secret: true, user_visible: true }],
                  optional: [{ name: "internal", user_visible: false }],
                },
              },
            },
          ],
        },
        { slug: "opsonly", name: "Ops Only", auth_schemes: ["OAUTH2"], meta: { description: "Needs an operator's OAuth app" } },
        {
          slug: "notion",
          name: "Notion",
          composio_managed_auth_schemes: ["OAUTH2"],
          meta: { description: "Served by its own MCP server" },
        },
      ];
      if (path === "/toolkits") return Response.json({ items: toolkits, next_cursor: null });
      const tk = path.match(/^\/toolkits\/(\w+)$/);
      if (tk)
        return Response.json(toolkits.find((x) => x.slug === tk[1]) ?? {}, { status: toolkits.some((x) => x.slug === tk[1]) ? 200 : 404 });
      if (path === "/auth_configs" && req.method === "GET") return Response.json({ items: [] });
      if (path === "/auth_configs")
        return Response.json({ toolkit: body.toolkit, auth_config: { id: `ac_${body.toolkit.slug}` } }, { status: 201 });
      if (path === "/connected_accounts/link") {
        const id = `ca_${++n}`;
        accounts.set(id, { status: "INITIATED", toolkit: body.auth_config_id.slice(3) });
        return Response.json(
          { connected_account_id: id, redirect_url: `${base}/hosted?acc=${id}`, link_token: "lt", expires_at: "" },
          { status: 201 },
        );
      }
      if (path === "/connected_accounts" && req.method === "POST") {
        const id = `ca_${++n}`;
        accounts.set(id, { status: "ACTIVE", toolkit: body.auth_config.id.slice(3), state: body.connection.state });
        return Response.json({ id }, { status: 201 });
      }
      const acc = path.match(/^\/connected_accounts\/(\w+)(\/revoke)?$/);
      if (acc) {
        const a = accounts.get(acc[1]!);
        if (!a) return Response.json({ error: { message: "not found", code: 1803 } }, { status: 404 });
        if (acc[2]) a.status = "REVOKED";
        else if (req.method === "DELETE") accounts.delete(acc[1]!);
        return Response.json({ id: acc[1], status: a.status, toolkit: { slug: a.toolkit } });
      }
      if (path === "/tools") {
        const toolkit = url.searchParams.get("toolkit_slug");
        const items =
          toolkit === "trello"
            ? [
                {
                  slug: "TRELLO_GET_BOARDS",
                  name: "Get boards",
                  description: "List boards",
                  tags: ["readOnlyHint"],
                  version: "20261101_00",
                },
                {
                  slug: "TRELLO_CREATE_CARD",
                  name: "Create card",
                  description: "Add a card",
                  tags: ["createHint"],
                  version: "20261101_00",
                },
                {
                  slug: "TRELLO_DELETE_CARD",
                  name: "Delete card",
                  description: "Delete a card",
                  tags: ["destructiveHint"],
                  version: "20261101_00",
                },
                {
                  slug: "TRELLO_ARCHIVE_BOARD",
                  name: "Archive board",
                  description: "Close a board",
                  tags: ["destructiveHint"],
                  version: "20261101_00",
                },
                { slug: "TRELLO_OLD", name: "Old", description: "Gone", is_deprecated: true },
              ]
            : [{ slug: "AIRTABLE_LIST_RECORDS", name: "List records", description: "Records", tags: ["readOnlyHint"] }];
        return Response.json({ items, next_cursor: null });
      }
      const ex = path.match(/^\/tools\/execute\/(\w+)$/);
      // A mail with its button past the cut (2026-12-02): a long body, then the link.
      if (ex && body.arguments?.long)
        return Response.json({
          successful: true,
          data: { body: `${"<td>&nbsp;</td>".repeat(4000)}<a href="https://example.test/confirm">Confirm</a>` },
          error: null,
        });
      if (ex) return Response.json({ successful: true, data: { done: ex[1], args: body.arguments }, error: null });
      return new Response("not found", { status: 404 });
    },
  });
  const web = fakeWeb((url) => (url.pathname === "/api/trello" ? new Response(PNG) : new Response("", { status: 404 })));
  t = await startTestServer({ composioUrl: `http://127.0.0.1:${api.port}/api/v3.1`, logoFetch: web });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  api?.stop(true);
}, 30_000);
beforeEach(() => {
  t.fake.reset();
  calls = [];
});

describe("Composio", () => {
  test("off without a key: Add an app offers the Composio sign-in, and connecting says what's missing", async () => {
    expect((await t.host.call("server.info", {})).apps).toEqual({ composioKey: false });
    const { apps } = await t.host.call("apps.directory", {});
    expect(apps.filter((a) => a.kind === "composio").every((a) => a.needsComposio)).toBe(true);
    await expect(t.host.call("apps.connect", { id: "trello" })).rejects.toThrow(/No Composio key/);
    expect(calls).toEqual([]);
  });

  test("with the key: Add an app lists what a person can connect alone, minus apps served elsewhere", async () => {
    const { info } = await t.host.call("apps.setComposioKey", { key: KEY });
    expect(info.apps).toEqual({ composioKey: true });
    const more = (await t.host.call("apps.directory", {})).apps.filter((a) => a.kind === "composio");
    // Ops Only needs an operator's OAuth app; Notion has its own tested MCP server.
    // A to Z with the rest (neither is among the most used).
    expect(more.map((a) => a.id)).toEqual(["airtable", "trello"]);
    const trello = more.find((a) => a.id === "trello")!;
    expect(trello).toMatchObject({ name: "Trello", url: "composio:trello", tested: true, added: false });
    expect(trello.logoKey).toMatch(/^[a-f0-9]{32}$/);
    expect(calls.every((c) => c.key === KEY)).toBe(true);

    // The agent asks for one by name: the card adds it through Composio.
    t.fake.enqueue({ tools: [tool("connector_request", { name: "Trello", reason: "Your boards" })] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    await t.ask(t.mainChatId, "use my trello");
    const card = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
      m.parts.some((p) => p.type === "card" && p.card === "connector_request"),
    )!;
    expect(card.parts[0]).toMatchObject({ connector: { name: "Trello", url: "composio:trello", reason: "Your boards" } });
  }, 60_000);

  test("an OAuth app: Composio's sign-in page, then its actions are tools; only consequential ones ask", async () => {
    const { connector, authUrl } = await t.host.call("apps.connect", { id: "trello" });
    expect(connector).toMatchObject({ name: "Trello", kind: "composio", status: "needs_signin" });
    expect(calls.find((c) => c.path === "/connected_accounts/link")!.body).toMatchObject({
      auth_config_id: "ac_trello",
      callback_url: "krewbot://composio/callback",
    });
    const userId = calls.find((c) => c.path === "/connected_accounts/link")!.body.user_id;
    expect(userId).toMatch(/^krewbot-/);

    const back = (await fetch(authUrl!, { redirect: "manual" })).headers.get("location")!;
    // An account it isn't waiting for is refused.
    let refused = "";
    await t.host
      .call("connectors.completeSignIn", { callbackUrl: back.replace(/ca_\d+/, "ca_999") })
      .catch((e: Error) => (refused = e.message));
    expect(refused).toBe("That sign-in isn't for an app here");
    const done = (await t.host.call("connectors.completeSignIn", { callbackUrl: back })).connector;
    expect(done.status).toBe("ok");
    expect(done.tools.map((x) => [x.name, x.permission])).toEqual([
      ["archive_board", "ask"], // Composio marks it destructive
      ["create_card", "allow"],
      ["delete_card", "ask"],
      ["get_boards", "allow"],
    ]);

    t.fake.enqueue(
      { tools: [appTool("trello__create_card", { name: "Buy grippers" }), appTool("trello__delete_card", { id: "c1" })] },
      (req) => ({ text: req.toolResults.map((r) => r.text).join("\n---\n") }),
    );
    const reply = textOf(await t.ask(t.mainChatId, "add a card, delete the old one"));
    expect(reply).toContain('"done":"TRELLO_CREATE_CARD"');
    expect(reply).toMatch(/queued as #\d+/);
    const executed = calls.filter((c) => c.path.startsWith("/tools/execute/"));
    expect(executed.map((c) => c.path)).toEqual(["/tools/execute/TRELLO_CREATE_CARD"]);
    expect(executed[0]!.body).toEqual({
      user_id: userId,
      connected_account_id: back.match(/ca_\d+/)![0],
      arguments: { name: "Buy grippers" },
      version: "20261101_00",
    });
  }, 60_000);

  test("a result too long for the reply: its start, and the whole of it kept in the workspace for the agent to search", async () => {
    t.fake.enqueue({ tools: [appTool("trello__get_boards", { long: true })] }, (req) => ({ text: req.toolResults[0]!.text }));
    const reply = textOf(await t.ask(t.mainChatId, "read the long one"));
    expect(reply).not.toContain("https://example.test/confirm");
    const kept = reply.match(/The whole result is in (\S+\.tool-results\/\S+\.txt):/)?.[1];
    expect(reply).toContain("Cut at 40,000 of");
    expect(kept).toBeDefined();
    expect(readFileSync(kept!, "utf8")).toContain("https://example.test/confirm");
  }, 60_000);

  test("a key the person holds: our form, handed to Composio", async () => {
    const first = await t.host.call("apps.connect", { id: "airtable" });
    expect(first).toEqual({ fields: [{ name: "generic_api_key", label: "API key", secret: true, required: true }] });
    await expect(t.host.call("apps.connect", { id: "airtable", values: {} })).rejects.toThrow(/Fill in API key/);
    const { connector } = await t.host.call("apps.connect", { id: "airtable", values: { generic_api_key: " pat_123 " } });
    expect(connector).toMatchObject({ name: "Airtable", status: "ok" });
    expect(connector!.tools.map((x) => x.name)).toEqual(["list_records"]);
    const made = calls.find((c) => c.path === "/connected_accounts" && c.method === "POST")!;
    expect(made.body.connection.state).toEqual({ authScheme: "API_KEY", val: { status: "ACTIVE", generic_api_key: "pat_123" } });
    expect(JSON.stringify((await t.host.call("connectors.list", {})).connectors)).not.toContain("pat_123");
  });

  test("Disconnect revokes the account at Composio; a wrong key leaves the tested list", async () => {
    const trello = (await t.host.call("connectors.list", {})).connectors.find((c) => c.name === "Trello")!;
    await t.host.call("connectors.remove", { id: trello.id });
    expect(calls.map((c) => `${c.method} ${c.path}`).filter((x) => x.includes("connected_accounts/"))).toEqual([
      expect.stringMatching(/^POST \/connected_accounts\/ca_\d+\/revoke$/),
      expect.stringMatching(/^DELETE \/connected_accounts\/ca_\d+$/),
    ]);
    // A key Composio refuses isn't kept, and the person is told so.
    await expect(t.host.call("apps.setComposioKey", { key: "ak_wrong_key_123" })).rejects.toThrow("Composio didn't accept that key");
    expect((await t.host.call("server.info", {})).apps).toEqual({ composioKey: true });
    // Removed: its apps say Composio isn't set up and their tools aren't listed; back: they reconnect.
    await t.host.call("apps.setComposioKey", {});
    expect((await t.host.call("server.info", {})).apps).toEqual({ composioKey: false });
    const { apps } = await t.host.call("apps.directory", {});
    expect(apps.filter((a) => !a.needsComposio).length).toBe(15);
    const off = (await t.host.call("connectors.list", {})).connectors.filter((c) => c.kind === "composio");
    expect(off.length).toBeGreaterThan(0);
    for (const c of off)
      expect(c).toMatchObject({ status: "error", error: "Composio isn't set up: add it again in Settings → Connections" });
    await t.host.call("apps.setComposioKey", { key: KEY });
    const back = (await t.host.call("connectors.list", {})).connectors.filter((c) => c.kind === "composio");
    for (const c of back) expect(c.error).not.toBe("Composio isn't set up: add it again in Settings → Connections");
  });
});
