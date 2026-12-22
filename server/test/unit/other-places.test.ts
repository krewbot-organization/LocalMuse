// A search that finds nothing names the other connected places the answer could be in, and only those: never one that is
// off, not allowed on the Mac, or closed to the run that searched.
import { afterAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Approvals } from "../../src/approvals/approvals.ts";
import type { ChatStore } from "../../src/chats/chat-store.ts";
import type { Connections } from "../../src/connections/connections.ts";
import type { MacAccess } from "../../src/mac/mac-access.ts";
import type { MacBridge } from "../../src/mac/mac-bridge.ts";
import type { AccountsApi } from "../../src/mail/accounts-api.ts";
import { ASK_NOT_GUESS } from "../../src/memory/instructions.ts";
import { McpEndpoint, type McpCallContext, type McpTool } from "../../src/mcp/endpoint.ts";
import { chatSearchTools } from "../../src/mcp/tools/chat-search.ts";
import { macTools } from "../../src/mcp/tools/mac.ts";
import { mailCalendarTools } from "../../src/mcp/tools/mail-calendar.ts";
import { memoryTools } from "../../src/mcp/tools/memory.ts";

let accounts: Array<{ id: string; email: string; provider: string }> = [];
let apps: string[] = [];
let macHas: string[] = [];
let macState: Record<string, string> = {};
let denied: string[] = [];
let macFound = false;

const chats = { search: () => [], askerOf: () => "" } as unknown as ChatStore;
const approvals = { isAlways: () => true, hasApproved: () => true } as unknown as Approvals;
const connections = {
  usable: (ids: string[], capability: string) => !denied.includes(`${ids[0]}/${capability}`),
  refusal: (id: string, capability: string) => (denied.includes(`${id}/${capability}`) ? { text: "off" } : undefined),
  permission: () => "allow",
  gate: (...a: unknown[]) => (a.at(-1) as () => unknown)(),
} as unknown as Connections;
const bridge = {
  notAllowed: () => false,
  connectedFor: () => macHas.length > 0,
  has: (tool: string) => macHas.includes(tool),
  nameOf: () => undefined,
  call: async () => ({ text: macFound ? "- Seed list (id x, in Notes): peas" : "No messages found." }),
} as unknown as MacBridge;
const access = { state: async (kind: string) => macState[kind] ?? "on" } as unknown as MacAccess;
const api = { list: () => accounts, searchMail: async () => ({ messages: [], unsearched: [] }) } as unknown as AccountsApi;

const mcp = new McpEndpoint();
mcp.register(
  ...([
    ...chatSearchTools(chats),
    ...memoryTools({ search: () => [] } as never, {} as never, chats, approvals, () => {}),
    ...mailCalendarTools(api, approvals, connections, (urls) => apps.filter((a) => urls.includes(a === "Gmail" ? "composio:gmail" : ""))),
    ...macTools(bridge, approvals, chats, connections, access),
  ] as McpTool[]),
);
const server = Bun.serve({ port: 0, fetch: (req) => mcp.handle(req) });
afterAll(() => server.stop(true));

async function search(name: string, ctx: Partial<McpCallContext> = {}): Promise<string> {
  const c = new Client({ name: "engine", version: "1" });
  const token = mcp.issueToken({ chatId: "c", timeZone: "UTC", ...ctx });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${token}` } },
    }),
  );
  const r = (await c.callTool({ name, arguments: { query: "seedlings" } })) as { content: Array<{ text: string }> };
  await c.close();
  return r.content.map((x) => x.text).join("");
}

test("an empty search names the other connected places, not itself", async () => {
  accounts = [{ id: "a", email: "me@example.org", provider: "icloud" }];
  macHas = ["mac_messages_search", "mac_calendar_events", "mac_notes_search", "mac_spotlight"];
  expect(await search("memory_search")).toBe(
    "No facts match. Try other words. Or the memory folder. It could also be in: search_chats, mail_search, calendar_list, mac_calendar_events, mac_notes_search, mac_spotlight, mac_messages_search.",
  );
  for (const name of ["search_chats", "mail_search", "mac_messages_search", "mac_notes_search", "mac_spotlight"]) {
    const text = await search(name);
    expect(text).toContain("It could also be in: ");
    expect(text.split("could also be in")[1]).not.toContain(name);
  }
});

test("a place that is off, denied or not allowed on the Mac isn't named; a connected mail app is", async () => {
  accounts = [];
  macHas = [];
  expect(await search("search_chats")).toBe("No matches. It could also be in: memory_search.");
  apps = ["Gmail"];
  expect(await search("search_chats")).toBe("No matches. It could also be in: memory_search, Gmail (find_tools).");
  apps = [];
  accounts = [{ id: "a", email: "me@example.org", provider: "icloud" }];
  denied = ["imap/read_email", "apple_calendar/read_events"];
  macHas = ["mac_calendar_events", "mac_notes_search", "mac_messages_search"];
  macState = { "automation-notes": "off" };
  const text = await search("search_chats");
  denied = [];
  expect(text).toContain("mac_messages_search");
  for (const off of ["mail_search", "mac_calendar_events", "mac_notes_search", "mac_spotlight"]) expect(text).not.toContain(off);
});

test("a run with only some tools is pointed to those only, and a search that found something says nothing", async () => {
  macHas = ["mac_messages_search", "mac_notes_search"];
  macState = {};
  expect(await search("memory_search", { krewbotTools: new Set(["memory_search", "mac_notes_search"]) })).toEndWith(
    "It could also be in: mac_notes_search.",
  );
  macFound = true;
  expect(await search("mac_notes_search")).toBe("- Seed list (id x, in Notes): peas");
});

test("the instructions say to look before asking or claiming", () => {
  expect(ASK_NOT_GUESS).toContain("Before asking the user for a fact");
  expect(ASK_NOT_GUESS).toContain("hasn't answered or a plan still stands");
});
