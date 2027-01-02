// A model the person runs lists only KrewBot's core tools; the rest run with run_tool. On llama-server such a model
// can't call a name that isn't listed: the engine's grammar allows only listed names. A listed tool's description or
// the instructions naming one bare ("To change or delete one: mac_calendar_update, mac_calendar_delete") drew the
// call, which came out as the listed look again and again. On a core list every such name is the run_tool call that
// runs it, worked out from the list itself; a cloud list's text is as written.
import { expect, test } from "bun:test";
import { mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { openDatabase } from "../../src/db/database.ts";
import { buildStableInstructions, howTo, STABLE_CORE } from "../../src/memory/instructions.ts";
import { defineTool, McpEndpoint, type McpTool } from "../../src/mcp/endpoint.ts";
import { Reveals } from "../../src/mcp/reveals.ts";
import { Wiki } from "../../src/memory/wiki.ts";

const toolsDir = join(import.meta.dir, "../../src/mcp/tools");
const stub = new Proxy(() => {}, { get: (_t, k) => (k === Symbol.toPrimitive ? () => "" : stub), apply: () => stub }) as never;

/** Every one of KrewBot's tools from src/mcp/tools, all usable (what they need is stubbed). */
async function realTools(): Promise<McpTool[]> {
  const byName = new Map<string, McpTool>();
  for (const f of readdirSync(toolsDir).filter((f) => f.endsWith(".ts"))) {
    const m = (await import(join(toolsDir, f))) as Record<string, unknown>;
    for (const [k, v] of Object.entries(m)) {
      if (typeof v !== "function" || !/Tools$/.test(k)) continue;
      const made = (v as (...a: unknown[]) => unknown)(stub, stub, stub, stub, stub, stub, stub, stub);
      for (const t of (Array.isArray(made) ? made : [made]) as McpTool[])
        if (t && typeof t.name === "string" && typeof t.description === "string" && !byName.has(t.name))
          byName.set(t.name, { ...t, available: undefined, alpha: undefined });
    }
  }
  return [...byName.values()];
}

function endpoint(tools: McpTool[], core: () => ReadonlySet<string> | undefined, how: (name: string) => string | undefined = howTo) {
  const mcp = new McpEndpoint();
  mcp.useReveals(new Reveals(openDatabase(":memory:")));
  mcp.register(...tools);
  mcp.useStable({ on: () => true, core, howTo: how });
  return mcp;
}

async function instructions() {
  const root = mkdtempSync(join(tmpdir(), "lm-unlisted-"));
  const wiki = new Wiki(join(root, "memory"), join(root, "memory.git"));
  await wiki.init();
  return (allListed: boolean) =>
    buildStableInstructions({
      assistantName: "KrewBot",
      wiki,
      memoryDir: join(root, "memory"),
      workspaceDir: "/w",
      skillsDir: "/s",
      sandboxed: true,
      runsOn: "mac",
      paired: ["mac", "iphone"],
      allListed,
    });
}

/**
 * Tools of ours named bare in text, of those given: every mention of the name, fewer the run_tool calls that name it.
 * A plain word (track) only where it's written as a name, in brackets or backticks.
 */
const bare = (text: string, names: string[]) =>
  names.filter((n) => {
    const all = (text.match(n.includes("_") ? new RegExp(`\\b${n}\\b`, "g") : new RegExp(`[(\`]${n}[)\`]`, "g")) ?? []).length;
    return all > text.split(`run_tool (name: "${n}")`).length - 1;
  });

test("on a core list, no listed description, how-to or instruction names a tool that isn't listed bare", async () => {
  const tools = await realTools();
  const mcp = endpoint(tools, () => STABLE_CORE);
  const unlisted = tools.map((t) => t.name).filter((n) => !STABLE_CORE.has(n) && !tools.find((t) => t.name === n)!.passOnly);
  const described = mcp.stableDescriptions();
  for (const [name, text] of Object.entries(described)) expect(bare(text, unlisted), name).toEqual([]);
  expect(bare(mcp.asRunTool((await instructions())(false)), unlisted)).toEqual([]);
  // What the loops were after, now the calls that run them.
  expect(described.mac_calendar_events).toContain(
    'To change or delete one: run_tool (name: "mac_calendar_update"), run_tool (name: "mac_calendar_delete")',
  );
  expect(described.mail_search).toContain('the message ids for run_tool (name: "mail_move") and run_tool (name: "mail_flag")');
  expect(mcp.asRunTool((await instructions())(false))).toContain('run_tool (name: "mac_contact_add")');
  // A look's way on, when it comes back the same again and again: what acts on it, not whatever its text names.
  expect(mcp.wayOut("mac_calendar_events")).toEqual(["mac_calendar_update", "mac_calendar_delete"]);
  expect(mcp.wayOut("calendar_list")).toEqual(["calendar_move", "calendar_cancel"]);
  expect(mcp.wayOut("memory_search")).toEqual([]);
  expect(mcp.wayOut("mail_search")).toEqual([]);
});

test("a cloud list (no core) keeps every description and the instructions exactly as written", async () => {
  const tools = await realTools();
  const mcp = endpoint(tools, () => undefined);
  for (const [name, text] of Object.entries(mcp.stableDescriptions())) {
    const t = tools.find((x) => x.name === name);
    if (!t) continue;
    const h = howTo(name);
    expect(text, name).toBe(h ? `${t.description}\n\n${h}` : t.description);
  }
  const text = (await instructions())(true);
  expect(mcp.asRunTool(text)).toBe(text);
  expect(mcp.wayOut("mac_calendar_events")).toEqual([]);
});

const tool = (name: string, description: string, extra: Partial<Parameters<typeof defineTool>[0]> = {}) =>
  defineTool({ name, title: name, description, input: { text: z.string() }, handler: () => ({ text: "ok" }), ...extra });

test("only tools usable here are named as run_tool calls; the same list gives the same text every time", () => {
  let mac = true;
  const mcp = endpoint(
    [
      tool(
        "mac_calendar_events",
        "To change or delete one: mac_calendar_update, mac_calendar_delete. Keep track of it in a To-do (track).",
        {
          readOnly: true,
          wayOn: ["mac_calendar_update", "mac_calendar_delete"],
        },
      ),
      tool("mac_calendar_update", "Changes one.", { available: () => mac }),
      tool("mac_calendar_delete", "Deletes one.", { available: () => mac }),
      tool("track", "Adds a To-do."),
      tool("ideas_only", "A pass's own.", { passOnly: true }),
      tool("friend_ask", "Asks a friend.", { alpha: () => false }),
      tool("web_search", "Then friend_ask or ideas_only, or mac_calendar_events again."),
    ],
    () => new Set(["mac_calendar_events", "web_search"]),
    () => undefined,
  );
  const first = mcp.stableDescriptions();
  expect(first.mac_calendar_events).toBe(
    'To change or delete one: run_tool (name: "mac_calendar_update"), run_tool (name: "mac_calendar_delete"). Keep track of it in a To-do (run_tool (name: "track")).',
  );
  // A pass's tool, an alpha that's off and a listed tool stay as written.
  expect(first.web_search).toBe("Then friend_ask or ideas_only, or mac_calendar_events again.");
  expect(mcp.stableDescriptions()).toEqual(first);
  expect(mcp.wayOut("mac_calendar_events")).toEqual(["mac_calendar_update", "mac_calendar_delete"]);
  // No Mac: its tools aren't offered as run_tool calls either.
  mac = false;
  expect(mcp.stableDescriptions().mac_calendar_events).toBe(
    'To change or delete one: mac_calendar_update, mac_calendar_delete. Keep track of it in a To-do (run_tool (name: "track")).',
  );
  expect(mcp.wayOut("mac_calendar_events")).toEqual([]);
});
