// A connected code host (GitHub through Composio; #22, UX item 9): a file write (a commit) asks with Always for
// that action; a CI workflow written or something made public asks every time, even after Always.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const KEY = "ak_test_composio_key";
const executed: string[] = [];
let api: ReturnType<typeof Bun.serve>;
let t: TestServer;
const tool = (name: string, input: Record<string, unknown> = {}) => ({ name: `mcp__krewbot__${name}`, input });

beforeAll(async () => {
  api = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const path = url.pathname.replace(/^\/api\/v3\.1/, "");
      const body = req.method === "POST" ? await req.json().catch(() => undefined) : undefined;
      const github = { slug: "github", name: "GitHub", composio_managed_auth_schemes: ["OAUTH2"], meta: { description: "Code" } };
      if (path === "/hosted")
        return new Response(null, {
          status: 302,
          headers: { location: "krewbot://composio/callback?status=success&connected_account_id=ca_1" },
        });
      if (path === "/toolkits") return Response.json({ items: [github], next_cursor: null });
      if (path === "/toolkits/github") return Response.json(github);
      if (path === "/auth_configs" && req.method === "GET") return Response.json({ items: [] });
      if (path === "/auth_configs") return Response.json({ toolkit: body.toolkit, auth_config: { id: "ac_github" } }, { status: 201 });
      if (path === "/connected_accounts/link")
        return Response.json(
          { connected_account_id: "ca_1", redirect_url: `http://127.0.0.1:${api.port}/hosted`, link_token: "lt", expires_at: "" },
          { status: 201 },
        );
      if (path === "/connected_accounts/ca_1") return Response.json({ id: "ca_1", status: "ACTIVE", toolkit: { slug: "github" } });
      if (path === "/tools")
        return Response.json({
          items: [
            {
              slug: "GITHUB_CREATE_OR_UPDATE_FILE_CONTENTS",
              name: "Create or update file contents",
              description: "Commit a file",
              version: "1",
            },
            { slug: "GITHUB_CREATE_AN_ISSUE", name: "Create an issue", description: "Open an issue", version: "1" },
          ],
          next_cursor: null,
        });
      const ex = path.match(/^\/tools\/execute\/(\w+)$/);
      if (ex) {
        executed.push(`${ex[1]} ${JSON.stringify(body.arguments)}`);
        return Response.json({ successful: true, data: { done: ex[1] }, error: null });
      }
      return new Response("not found", { status: 404 });
    },
  });
  // The original layout: the model calls the app's tools by name (on the stable context, through run_tool).
  t = await startTestServer({ stableContext: false, composioUrl: `http://127.0.0.1:${api.port}/api/v3.1` });
  await t.host.call("apps.setComposioKey", { key: KEY });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  api?.stop(true);
}, 30_000);

test("commits ask (Always per action); workflow files and making public ask every time", async () => {
  const { authUrl } = await t.host.call("apps.connect", { id: "github" });
  const back = (await fetch(authUrl!, { redirect: "manual" })).headers.get("location")!;
  const gh = (await t.host.call("connectors.completeSignIn", { callbackUrl: back })).connector;
  expect(gh.tools.map((x) => [x.name, x.permission])).toEqual([
    ["create_an_issue", "allow"],
    ["create_or_update_file_contents", "ask"],
  ]);

  // A file write asks, and its card offers Always for that action.
  const write = (path: string) => tool("github__create_or_update_file_contents", { owner: "o", repo: "r", path, content: "x" });
  t.fake.enqueue({ tools: [write("README.md")] }, (req) => ({ text: req.toolResults[0]!.text }));
  expect(textOf(await t.ask(t.mainChatId, "fix the readme"))).toMatch(/queued as #\d+/);
  const card = (await t.host.call("approvals.list", { status: "pending" })).approvals.at(-1)!;
  expect(card).toMatchObject({ kind: "app-action", scope: "github/create_or_update_file_contents", offersAlways: true });
  await t.host.call("approvals.decide", { id: card.id, decision: "reject" });
  await t.app.services.turns.idle(t.mainChatId);

  // After Always (the action set to Allow), ordinary files go; a workflow file still asks, with no Always.
  await t.host.call("connectors.setPermission", { id: gh.id, tool: "create_or_update_file_contents", permission: "allow" });
  t.fake.enqueue({ tools: [write("README.md"), write(".github/workflows/x.yml")] }, (req) => ({
    text: req.toolResults.map((r) => r.text).join("\n---\n"),
  }));
  const reply = textOf(await t.ask(t.mainChatId, "add ci"));
  expect(reply).toMatch(/queued as #\d+/);
  expect(executed).toEqual([expect.stringContaining('"path":"README.md"')]);
  const ci = (await t.host.call("approvals.list", { status: "pending" })).approvals.at(-1)!;
  expect(ci).toMatchObject({ kind: "app-expose", tool: "github__create_or_update_file_contents" });
  expect(ci.offersAlways).toBeFalsy();
}, 60_000);
