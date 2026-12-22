// find_tools and the To-do list: the tool named `track` is KrewBot's To-do list, and a search for tracking a price or a
// parcel ranked it first, so a small model called it for a watch.
// It's found as "to-do" now; a search for a to-do or a reminder still finds it.
import { afterAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { openDatabase } from "../../src/db/database.ts";
import { McpEndpoint } from "../../src/mcp/endpoint.ts";
import { Reveals } from "../../src/mcp/reveals.ts";
import { scheduleTools } from "../../src/mcp/tools/schedules.ts";
import { trackingTools } from "../../src/mcp/tools/tracking.ts";

let stable = true;
const mcp = new McpEndpoint();
const db = openDatabase(":memory:");
db.query("INSERT INTO chats (id, kind, title, created_at, last_activity_at) VALUES ('c', 'side', 'c', 0, 0)").run();
mcp.useReveals(new Reveals(db));
mcp.useCoreOnly(() => !stable);
mcp.useStable({ on: () => stable, core: () => new Set(["list_schedules"]), howTo: () => undefined });
mcp.register(...trackingTools({} as never), ...scheduleTools({} as never));
const server = Bun.serve({ port: 0, fetch: (req) => mcp.handle(req) });
afterAll(() => server.stop(true));

async function find(query: string): Promise<string[]> {
  const c = new Client({ name: "engine", version: "1" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${mcp.issueToken({ chatId: "c", timeZone: "UTC", stable })}` } },
    }),
  );
  const r = await c.callTool({ name: "find_tools", arguments: { query } });
  await c.close();
  const text = (r.content as Array<{ text: string }>)[0]!.text;
  return [...text.matchAll(/^- ([a-z_]+)/gm)].map((m) => m[1]!);
}

for (const mode of ["stable", "small context"] as const)
  test(`${mode}: tracking a price or a parcel finds the watch, not the To-do list; a to-do finds it`, async () => {
    stable = mode === "stable";
    expect((await find("track a price on a page and notify"))[0]).toBe("create_schedule");
    expect(await find("track my parcel delivery")).toEqual(["create_schedule"]);
    expect(await find("add to my to-do list")).toContain("track");
    expect(await find("remind me to call")).toContain("track");
  });
