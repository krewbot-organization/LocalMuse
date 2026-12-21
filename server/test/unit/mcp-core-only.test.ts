// A small context (a Mac with little memory, models.ts SMALL_CONTEXT): only KrewBot's core tools are listed; the
// others wait behind find_tools, are found and run per chat, and stay listed in the chat that found them only.
import { afterAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { openDatabase } from "../../src/db/database.ts";
import { defineTool, McpEndpoint } from "../../src/mcp/endpoint.ts";
import { Reveals } from "../../src/mcp/reveals.ts";

let small = false;
let accounts = 0;
const ran: string[] = [];
const mcp = new McpEndpoint();
const db = openDatabase(":memory:");
for (const id of ["one", "two"])
  db.query("INSERT INTO chats (id, kind, title, created_at, last_activity_at) VALUES (?, 'side', ?, 0, 0)").run(id, id);
mcp.useReveals(new Reveals(db));
mcp.useCoreOnly(() => small);
mcp.register(
  defineTool({
    name: "memory_search",
    core: true,
    title: "Search memory",
    description: "Search what you know",
    input: {},
    handler: () => ({ text: "m" }),
  }),
  defineTool({
    name: "create_schedule",
    title: "Create a schedule",
    description: "Run a task on a schedule, every day or week",
    input: { when: z.string() },
    handler: (ctx, { when }) => {
      ran.push(`${ctx.chatId} ${when}`);
      return { text: "scheduled" };
    },
  }),
  defineTool({
    name: "mail_search",
    core: true,
    inUse: () => accounts > 0,
    title: "Search mail",
    description: "Search the connected mail accounts",
    input: {},
    handler: () => ({ text: "mail" }),
  }),
  defineTool({
    name: "ideas_post",
    passOnly: true,
    title: "Post an idea",
    description: "A pass's own tool",
    input: {},
    handler: () => ({ text: "" }),
  }),
);
const server = Bun.serve({ port: 0, fetch: (req) => mcp.handle(req) });
afterAll(() => server.stop(true));

async function connect(chatId: string) {
  const client = new Client({ name: "engine", version: "1" });
  const token = mcp.issueToken({ chatId, timeZone: "UTC" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  return client;
}
const names = async (c: Client) => (await c.listTools()).tools.map((t) => t.name).sort();
const text = (r: Awaited<ReturnType<Client["callTool"]>>) => (r.content as Array<{ text: string }>)[0]!.text;

test("only the core is listed on a small context; find_tools finds the rest, per chat; run_tool runs it", async () => {
  const one = await connect("one");
  const two = await connect("two");
  expect(await names(one)).toEqual(["create_schedule", "mail_search", "memory_search"]);

  small = true;
  expect(await names(one)).toEqual(["find_tools", "memory_search", "run_tool"]);
  expect((await one.listTools()).tools.find((t) => t.name === "find_tools")!.description).toStartWith("Only your core tools are listed");

  // Found in chat one: listed there from now on, not in chat two, which the shared catalog connection must hide it from.
  const found = text(await one.callTool({ name: "find_tools", arguments: { query: "create a schedule every week" } }));
  expect(found).toContain("- create_schedule: Run a task on a schedule");
  expect(found).not.toContain("ideas_post");
  expect(await names(one)).toEqual(["create_schedule", "find_tools", "memory_search", "run_tool"]);
  expect(await names(two)).toEqual(["find_tools", "memory_search", "run_tool"]);
  expect(mcp.hiddenFor("two")).toEqual(["create_schedule", "mail_search", "ideas_post"]);

  // Chat two runs it without finding it first: its input is checked, it runs as chat two, and is listed there too.
  expect(text(await two.callTool({ name: "run_tool", arguments: { name: "create_schedule", input: {} } }))).toContain("Invalid arguments");
  expect(text(await two.callTool({ name: "run_tool", arguments: { name: "create_schedule", input: { when: "Mondays" } } }))).toBe(
    "scheduled",
  );
  expect(ran).toEqual(["two Mondays"]);
  expect(await names(two)).toEqual(["create_schedule", "find_tools", "memory_search", "run_tool"]);
  expect(text(await two.callTool({ name: "run_tool", arguments: { name: "ideas_post", input: {} } }))).toBe("Unknown tool ideas_post");

  // A bigger context again: everything listed, no find_tools.
  small = false;
  expect(await names(two)).toEqual(["create_schedule", "mail_search", "memory_search"]);
  await one.close();
  await two.close();
});

test("a core tool with nothing to act on (no mail account) waits behind find_tools on a small context", async () => {
  const three = await connect("one");
  small = true;
  expect(await names(three)).not.toContain("mail_search");
  expect(text(await three.callTool({ name: "find_tools", arguments: { query: "search my mail" } }))).toContain("- mail_search:");
  accounts = 1;
  expect(await names(three)).toContain("mail_search");
  small = false;
  accounts = 0;
  expect(await names(three)).toContain("mail_search");
  await three.close();
});

test("an account added mid-session: the session is told its list changed, and run_tool runs the now-listed tool", async () => {
  small = true;
  accounts = 0;
  const before = mcp.listedNames("one");
  accounts = 1;
  expect(mcp.listedNames("one")).not.toBe(before);
  const four = await connect("one");
  expect(text(await four.callTool({ name: "run_tool", arguments: { name: "mail_search", input: {} } }))).toBe("mail");
  small = false;
  accounts = 0;
  await four.close();
});

test("a background run limited to some of our tools runs no other through run_tool, nor finds it", async () => {
  small = true;
  const client = new Client({ name: "engine", version: "1" });
  const token = mcp.issueToken({ chatId: "two", timeZone: "UTC", krewbotTools: new Set(["memory_search"]) });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  const r = text(await client.callTool({ name: "run_tool", arguments: { name: "create_schedule", input: { when: "daily" } } }));
  expect(r).toContain("isn't available in this background run");
  expect(ran).not.toContain("two daily");
  expect(text(await client.callTool({ name: "find_tools", arguments: { query: "create a schedule every week" } }))).not.toContain(
    "create_schedule",
  );
  small = false;
  await client.close();
});

test("the catalog connection lists our tools behind find_tools too: a friend's turn keeps its own, a chat what it found", async () => {
  small = true;
  const catalog = new Client({ name: "engine", version: "1" });
  await catalog.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${mcp.issueCatalogToken()}` } },
    }),
  );
  const listed = await names(catalog);
  expect(listed).toEqual(expect.arrayContaining(["create_schedule", "memory_search", "find_tools", "run_tool"]));
  // A friend's turn (OpenCode: the catalog's list, all but its own switched off) keeps create_schedule.
  const off = new Set(mcp.catalogExcept(["create_schedule"]));
  expect(listed.filter((n) => !off.has(n))).toEqual(["create_schedule"]);
  // A chat that hasn't found it switches it off.
  const fresh = "three";
  db.query("INSERT INTO chats (id, kind, title, created_at, last_activity_at) VALUES (?, 'side', ?, 0, 0)").run(fresh, fresh);
  expect(mcp.hiddenFor(fresh)).toContain("create_schedule");
  expect(mcp.hiddenFor(fresh)).not.toContain("memory_search");
  small = false;
  await catalog.close();
});

test("the stable context on for new chats: one from before still lists only the core, and find_tools", async () => {
  small = true;
  mcp.useStable({ on: () => true, core: () => new Set(["memory_search"]), howTo: () => undefined });
  db.query("INSERT INTO chats (id, kind, title, created_at, last_activity_at) VALUES ('old', 'side', 'old', 0, 0)").run();
  expect(await names(await connect("old"))).toEqual(expect.arrayContaining(["find_tools", "memory_search", "run_tool"]));
  expect(await names(await connect("old"))).not.toContain("create_schedule");
  const hidden = mcp.hiddenFor("old");
  expect(hidden).toContain("create_schedule");
  expect(hidden).not.toContain("find_tools");
  expect(hidden).not.toContain("run_tool");
});
