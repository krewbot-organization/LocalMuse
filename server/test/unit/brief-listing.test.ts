// A model the person runs gets a tool's brief, and its input without lengths and patterns, on the stable context's short
// core; a cloud model (every tool listed) keeps the full description and schema. A call is checked in full either way.
import { afterAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { openDatabase } from "../../src/db/database.ts";
import { defineTool, leanSchema, McpEndpoint } from "../../src/mcp/endpoint.ts";
import { Reveals } from "../../src/mcp/reveals.ts";

let core: Set<string> | undefined = new Set(["contact_add"]);
const mcp = new McpEndpoint();
mcp.useReveals(new Reveals(openDatabase(":memory:")));
mcp.useOwnerTurns(() => true);
mcp.register(
  defineTool({
    name: "contact_add",
    title: "Add to a contact",
    brief: "BRIEF-MARKER",
    description: "FULL-MARKER, a much longer description.",
    input: { name: z.string().min(1).max(200).describe("Its name"), email: z.string().email().optional() },
    handler: (_ctx, args) => ({ text: `added ${args.name}` }),
  }),
);
mcp.useStable({ on: () => true, core: () => core, howTo: () => undefined });
const server = Bun.serve({ port: 0, fetch: (req) => mcp.handle(req) });
afterAll(() => server.stop(true));

async function listed(chatId: string) {
  const c = new Client({ name: "engine", version: "1" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${mcp.issueToken({ chatId, timeZone: "UTC", stable: true })}` } },
    }),
  );
  const tools = (await c.listTools()).tools;
  return { c, tool: tools.find((t) => t.name === "contact_add")! };
}

test("the short core lists a tool's brief and a lean schema; a full list keeps both whole; calls are still checked", async () => {
  const local = await listed("local1");
  expect(local.tool.description).toBe("BRIEF-MARKER");
  expect(mcp.stableDescriptions().contact_add).toBe("BRIEF-MARKER");
  const schema = JSON.stringify(local.tool.inputSchema);
  for (const k of ["maxLength", "minLength", "pattern", "format", "$schema", "additionalProperties"]) expect(schema).not.toContain(k);
  expect(schema).toContain("Its name");
  expect(local.tool.inputSchema.required).toEqual(["name"]);
  // The limits left out of the listing still hold on the call.
  const bad = (await local.c.callTool({ name: "contact_add", arguments: { name: "" } })) as { isError?: boolean };
  expect(bad.isError).toBe(true);
  const ok = (await local.c.callTool({ name: "contact_add", arguments: { name: "Sam" } })) as { content: Array<{ text: string }> };
  expect(ok.content[0]!.text).toBe("added Sam");

  core = undefined; // a cloud model: every tool listed
  const cloud = await listed("cloud1");
  expect(cloud.tool.description).toBe("FULL-MARKER, a much longer description.");
  expect(JSON.stringify(cloud.tool.inputSchema)).toContain("maxLength");
  core = new Set(["contact_add"]);
});

test("leanSchema keeps a property that is named like a dropped keyword", () => {
  const s = leanSchema({ type: "object", properties: { pattern: { type: "string", maxLength: 3 } }, additionalProperties: false });
  expect(s).toEqual({ type: "object", properties: { pattern: { type: "string" } } });
});
