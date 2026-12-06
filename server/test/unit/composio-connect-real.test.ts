// ComposioConnect against Composio's real replies, recorded from a real account on 2026-11-15
// (test/fixtures/composio-connect, personal data removed). The fake was written from the docs and differed:
// toolkits came back as "GMAIL", some schemas only as a pointer, and with several accounts of one app an
// action runs only when it names one. Each of those broke find_tools or the check-in for a real person.
import { expect, test } from "bun:test";
import { ComposioConnect, type AccountChoice } from "../../src/apps/composio-connect.ts";

const fixture = async (name: string) => Bun.file(new URL(`../fixtures/composio-connect/${name}.json`, import.meta.url)).text();

/** A client whose meta-tool calls answer with the recorded replies; every call is kept. */
async function recorded(replies: Record<string, string>) {
  const texts = Object.fromEntries(await Promise.all(Object.entries(replies).map(async ([tool, f]) => [tool, await fixture(f)])));
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const accounts: AccountChoice = new Map();
  const client = new ComposioConnect(async (name, args) => {
    calls.push({ name, args });
    if (!texts[name]) throw new Error(`no recording for ${name}`);
    return { text: texts[name]!, isError: false };
  }, accounts);
  return { client, calls, accounts };
}

test("search: Gmail's tools are Gmail's (toolkit in any case), with schemas, pointers fetched", async () => {
  const { client, calls } = await recorded({ COMPOSIO_SEARCH_TOOLS: "search", COMPOSIO_GET_TOOL_SCHEMAS: "schemas" });
  const { tools, statuses } = await client.search("gmail fetch emails");

  const fetch = tools.find((t) => t.slug === "GMAIL_FETCH_EMAILS")!;
  expect(fetch.toolkit).toBe("gmail");
  expect(Object.keys((fetch.inputSchema as { properties: object }).properties)).toEqual(expect.arrayContaining(["query", "max_results"]));
  // Sent only as schemaRef: fetched with COMPOSIO_GET_TOOL_SCHEMAS.
  const modify = tools.find((t) => t.slug === "GMAIL_BATCH_MODIFY_MESSAGES")!;
  expect(Object.keys((modify.inputSchema as { properties: object }).properties)).toContain("messageIds");
  expect(calls.find((c) => c.name === "COMPOSIO_GET_TOOL_SCHEMAS")?.args.tool_slugs).toEqual(
    expect.arrayContaining(["GMAIL_BATCH_MODIFY_MESSAGES"]),
  );

  const gmail = statuses.find((s) => s.toolkit === "gmail")!;
  expect(gmail.connected).toBe(true);
  expect(gmail.accounts[0]).toBe("gmail_red-fox"); // the default first
  expect(gmail.accounts).toHaveLength(4);
  expect(statuses.find((s) => s.toolkit === "googledrive")).toMatchObject({ connected: false, accounts: [] });
});

test("execute: with several accounts of the app, the action names the default one", async () => {
  const { client, calls } = await recorded({
    COMPOSIO_SEARCH_TOOLS: "search",
    COMPOSIO_GET_TOOL_SCHEMAS: "schemas",
    COMPOSIO_MULTI_EXECUTE_TOOL: "execute-gcal-probe",
  });
  await client.execute("GMAIL_FETCH_EMAILS", { max_results: 1 }, "gmail");
  const run = calls.find((c) => c.name === "COMPOSIO_MULTI_EXECUTE_TOOL")!;
  expect(run.args.tools).toEqual([{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: { max_results: 1 }, account: "gmail_red-fox" }]);

  // Learned once: the next action doesn't search again.
  const searches = calls.filter((c) => c.name === "COMPOSIO_SEARCH_TOOLS").length;
  await client.execute("GMAIL_FETCH_EMAILS", {}, "gmail");
  expect(calls.filter((c) => c.name === "COMPOSIO_SEARCH_TOOLS").length).toBe(searches);
});

test("execute: an app with one account (or none listed) names none", async () => {
  const { client, calls } = await recorded({ COMPOSIO_SEARCH_TOOLS: "search", COMPOSIO_MULTI_EXECUTE_TOOL: "execute-gcal-probe" });
  const r = await client.execute("GOOGLECALENDAR_EVENTS_LIST", { maxResults: 1 }, "googlecalendar");
  expect(r.ok).toBe(true);
  expect(calls.at(-1)!.args.tools).toEqual([{ tool_slug: "GOOGLECALENDAR_EVENTS_LIST", arguments: { maxResults: 1 } }]);
});

test("execute: Composio's refusal comes back with its reason", async () => {
  const { client } = await recorded({ COMPOSIO_SEARCH_TOOLS: "search", COMPOSIO_MULTI_EXECUTE_TOOL: "execute-gmail-probe" });
  await expect(client.execute("GMAIL_FETCH_EMAILS", {}, "gmail")).rejects.toThrow(/Multiple gmail accounts connected/);
});

test("connect: an app with an active account is connected, though Composio starts another sign-in", async () => {
  const gmail = await recorded({ COMPOSIO_MANAGE_CONNECTIONS: "connections-gmail" });
  expect(await gmail.client.connect("gmail")).toEqual({ active: true });
  const notion = await recorded({ COMPOSIO_MANAGE_CONNECTIONS: "connections-notion" });
  expect(await notion.client.connect("notion")).toEqual({ active: false, url: "x" });
});

test("execute: a result Composio only samples says so, and how to get it whole", async () => {
  const { client } = await recorded({ COMPOSIO_SEARCH_TOOLS: "search", COMPOSIO_MULTI_EXECUTE_TOOL: "execute-gmail-preview" });
  const r = await client.execute("GMAIL_FETCH_EMAILS", { max_results: 3 }, "gmail");
  expect(r.ok).toBe(true);
  expect(r.text).toContain("only a sample");
  expect(r.text).toContain("verbose: false");
  expect(r.text).toContain('"data_preview"');
});
