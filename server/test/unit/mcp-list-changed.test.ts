// An engine that keeps one MCP session (OpenCode) is told when find_tools appears: connecting an app whose
// tools are all behind find_tools (Composio) changes nothing else it lists, so it was never told and never
// saw find_tools (2026-11-15).
import { afterAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { ToolListChangedNotificationSchema } from "@modelcontextprotocol/sdk/types.js";
import { openDatabase } from "../../src/db/database.ts";
import { McpEndpoint, type ExternalToolSource } from "../../src/mcp/endpoint.ts";
import { Reveals } from "../../src/mcp/reveals.ts";

const mcp = new McpEndpoint();
mcp.useReveals(new Reveals(openDatabase(":memory:")));
const server = Bun.serve({ port: 0, fetch: (req) => mcp.handle(req) });
afterAll(() => server.stop(true));

test("a long-lived session hears that find_tools is now offered, and lists it", async () => {
  let apps: string[] = [];
  let changed: () => void = () => {};
  const composio: ExternalToolSource = {
    list: () => [],
    call: async () => ({ text: "" }),
    searchable: () => apps,
    onChange: (fn) => (changed = fn),
  };
  mcp.addSource(composio);

  const token = mcp.issueCatalogToken();
  const client = new Client({ name: "engine", version: "1" });
  let told = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => {
    told++;
  });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  const names = async () => (await client.listTools()).tools.map((t) => t.name);
  expect(await names()).not.toContain("find_tools");

  // The user connects Gmail through Composio.
  apps = ["Gmail"];
  changed();
  for (let i = 0; i < 40 && !told; i++) await Bun.sleep(50);
  expect(told).toBe(1);
  expect(await names()).toEqual(expect.arrayContaining(["find_tools", "run_tool"]));
  await client.close();
});
