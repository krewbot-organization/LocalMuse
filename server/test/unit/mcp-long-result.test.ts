// KrewBot's own tools had no cut on what they return (a whole page of space_read, a long mail thread): only the apps'
// results were cut. Ours are now cut the same way, the whole result kept in the workspace for the file tools.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpEndpoint, defineTool } from "../../src/mcp/endpoint.ts";

const dir = mkdtempSync(join(tmpdir(), "lm-results-"));
const mcp = new McpEndpoint();
mcp.resultsDir = dir;
const long = `${"a".repeat(60_000)}LAST`;
mcp.register(
  defineTool({ name: "big_read", title: "Big", description: "d", input: {}, handler: async () => ({ text: long }) }),
  defineTool({ name: "small_read", title: "Small", description: "d", input: {}, handler: async () => ({ text: "short" }) }),
);
const server = Bun.serve({ port: 0, fetch: (req) => mcp.handle(req) });
afterAll(() => {
  server.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

test("one of our tools' long results comes cut, with where the whole of it is; a short one whole", async () => {
  const token = mcp.issueToken({ chatId: "c1", timeZone: "UTC" });
  const client = new Client({ name: "engine", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  const text = async (name: string) => ((await client.callTool({ name, arguments: {} })).content as Array<{ text: string }>)[0]!.text;
  const cut = await text("big_read");
  expect(cut).toStartWith("(Cut at 40,000 of 60,004 characters. The whole result is in ");
  expect(cut).not.toContain("LAST");
  const path = cut.match(/The whole result is in (\S+):/)![1]!;
  expect(path.startsWith(dir)).toBe(true);
  expect(readFileSync(path, "utf8")).toBe(long);
  expect(await text("small_read")).toBe("short");
  await client.close();
});

test("on the app's clock (tests), the kept result's name carries that time, not the machine's", async () => {
  mcp.now = () => Date.UTC(2031, 2, 14, 9, 0);
  try {
    const token = mcp.issueToken({ chatId: "c2", timeZone: "UTC" });
    const client = new Client({ name: "engine", version: "1" });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const cut = ((await client.callTool({ name: "big_read", arguments: {} })).content as Array<{ text: string }>)[0]!.text;
    expect(cut).toContain("2031-03-14");
    expect(cut).not.toContain(String(new Date().getUTCFullYear()) + "-");
    await client.close();
  } finally {
    mcp.now = undefined;
  }
});
