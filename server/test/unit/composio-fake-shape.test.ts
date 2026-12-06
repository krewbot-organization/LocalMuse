// The fake Composio answers in the real service's shape: each meta-tool's reply has the same fields, types and
// letter case (toolkit "GMAIL", account status "ACTIVE" / "active") as replies recorded from a real account
// (test/fixtures/composio-connect, 2026-11-15). The fake was once written from the docs alone and three of its
// differences hid bugs that broke Gmail for a real person; this fails when they drift apart again.
import { afterAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startFakeComposioConnect } from "../support/fake-composio-connect.ts";

const hub = startFakeComposioConnect({ auth: false });
afterAll(() => hub.stop());

/** Keys whose values are app data or schemas (not Composio's shape): only their type counts. */
const OPAQUE = new Set([
  "input_schema",
  "user_info",
  "data_structure",
  "/data/results/*/response/data",
  "/data/results/*/response/data_preview",
]);
/** Maps keyed by a tool slug or toolkit: their entries are read as one. */
const KEYED = new Set(["/data/tool_schemas", "/data/results"]);
/** Values whose letter case matters to the code. */
const CASED = new Set(["toolkit", "status"]);

/** Every field path with its type, e.g. "data/tool_schemas/* /toolkit: string:UPPER". */
function shape(v: unknown, path = "", out = new Set<string>()): Set<string> {
  const key = path.split("/").at(-1)!;
  const norm = path.replace(/\/\d+(?=\/|$)/g, "/*");
  if (v === null) out.add(`${norm}: null`);
  else if (Array.isArray(v)) {
    out.add(`${norm}: array`);
    for (const x of v) shape(x, `${path}/0`, out);
  } else if (typeof v === "object") {
    out.add(`${norm}: object`);
    if (OPAQUE.has(key) || OPAQUE.has(norm)) return out;
    for (const [k, x] of Object.entries(v)) shape(x, KEYED.has(norm) && !Array.isArray(v) ? `${path}/*` : `${path}/${k}`, out);
  } else if (typeof v === "string" && CASED.has(key)) {
    out.add(`${norm}: string:${v === v.toUpperCase() ? "UPPER" : "lower"}`);
  } else out.add(`${norm}: ${typeof v}`);
  return out;
}

const real = async (name: string) =>
  shape(JSON.parse(await Bun.file(new URL(`../fixtures/composio-connect/${name}.json`, import.meta.url)).text()));

let client: Client | undefined;
async function fake(tool: string, args: Record<string, unknown>) {
  if (!client) {
    client = new Client({ name: "shape", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(hub.url)));
  }
  const r = (await client.callTool({ name: tool, arguments: args })) as { content: Array<{ text: string }> };
  return shape(JSON.parse(r.content.map((c) => c.text).join("")));
}
afterAll(() => client?.close());

const same = (a: Set<string>, b: Set<string>) =>
  expect({ onlyInFake: [...a].filter((x) => !b.has(x)).sort(), onlyInReal: [...b].filter((x) => !a.has(x)).sort() }).toEqual({
    onlyInFake: [],
    onlyInReal: [],
  });

test("search: Gmail with several accounts, one app not connected, schemas inline and as pointers", async () => {
  hub.connected.add("gmail");
  hub.accountCount.set("gmail", 4);
  same(
    await fake("COMPOSIO_SEARCH_TOOLS", { queries: [{ use_case: "gmail fetch emails share" }], session: { generate_id: true } }),
    await real("search"),
  );
});

test("schemas", async () => {
  same(
    await fake("COMPOSIO_GET_TOOL_SCHEMAS", { tool_slugs: ["GMAIL_BATCH_MODIFY_MESSAGES", "GMAIL_FETCH_EMAILS"] }),
    await real("schemas"),
  );
});

test("connections: an app that's connected, and one that isn't", async () => {
  same(await fake("COMPOSIO_MANAGE_CONNECTIONS", { toolkits: ["gmail"] }), await real("connections-gmail"));
  same(await fake("COMPOSIO_MANAGE_CONNECTIONS", { toolkits: ["github"] }), await real("connections-notion"));
});

test("execute: refused for want of an account, and a success", async () => {
  const run = (account?: string) =>
    fake("COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {}, ...(account ? { account } : {}) }],
      sync_response_to_workbench: false,
    });
  same(await run(), await real("execute-gmail-probe"));
  same(await run("gmail_account-1"), await real("execute-gcal-probe"));
});

test("execute: a result too large to return whole comes as a sample", async () => {
  for (const subject of ["One", "Two", "Three"]) hub.inbox.push({ messageId: subject, subject });
  same(
    await fake("COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { max_results: 3 }, account: "gmail_account-1" }],
      sync_response_to_workbench: false,
    }),
    await real("execute-gmail-preview"),
  );
});
