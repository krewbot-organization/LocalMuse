// A tool call to a name the model made up (seen with a local model: "search_chat", "search_memory") got an approval
// card "Use the tool", which approved could only fail, and "Always" would have kept a rule for a name that doesn't
// exist. Now it's refused with the nearest real name. A tool the session was offered, and a session whose tools
// aren't known, go to the guard as before (the guard itself is unchanged, for every engine).
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OfferedTools, nearestTools, unknownToolReason } from "../../src/runtime/offered-tools.ts";
import { OpenCodeEngine } from "../../src/runtime/opencode/opencode-engine.ts";

const KREWBOT = ["search_chats", "memory_search", "memory_read", "status", "find_tools", "run_tool"];

test("the nearest real names: the same words in any order, or one or two letters off; nothing far off", () => {
  expect(nearestTools("search_chat", KREWBOT)).toEqual(["search_chats"]);
  expect(nearestTools("search_memory", KREWBOT)).toEqual(["memory_search"]);
  expect(nearestTools("searchMemory", KREWBOT)).toEqual(["memory_search"]);
  expect(nearestTools("book_flight", KREWBOT)).toEqual([]);
  // Short names aren't matched by letters (too many near misses).
  expect(nearestTools("stat", ["status", "start"])).toEqual([]);
});

test("the hint names the tool as the session calls it: listed by its name, else through run_tool", () => {
  const listed = new Set(["krewbot_search_chats", "krewbot_run_tool", "krewbot_find_tools", "read"]);
  expect(unknownToolReason("search_chat", listed, KREWBOT)).toBe("There's no tool named search_chat. Did you mean krewbot_search_chats?");
  expect(unknownToolReason("search_memory", listed, KREWBOT)).toBe(
    "There's no tool named search_memory. Did you mean memory_search (through run_tool)?",
  );
  expect(unknownToolReason("book_flight", listed, KREWBOT)).toBe(
    "There's no tool named book_flight. Use krewbot_find_tools to look for one.",
  );
  expect(unknownToolReason("book_flight", new Set(["read"]), [])).toBe("There's no tool named book_flight.");
  // A real one by its bare name, not listed: through run_tool.
  expect(unknownToolReason("memory_search", listed, KREWBOT)).toBe(
    'memory_search isn\'t listed here: call krewbot_run_tool with name "memory_search".',
  );
  // A listed one called without its prefix: its listed name. find_tools and run_tool never through run_tool.
  expect(unknownToolReason("find_tools", listed, KREWBOT)).toBe("There's no tool named find_tools: call krewbot_find_tools.");
  expect(unknownToolReason("mcp__krewbot__search_chats", listed, KREWBOT)).toBe(
    "There's no tool named mcp__krewbot__search_chats: call krewbot_search_chats.",
  );
  expect(unknownToolReason("find_tools", new Set(["krewbot_run_tool"]), KREWBOT)).toBe("There's no tool named find_tools.");
  // Without run_tool, a tool the session isn't offered can't be called: not suggested.
  expect(unknownToolReason("search_memory", new Set(["read"]), KREWBOT)).toBe("There's no tool named search_memory.");
});

test("a session's tools: the latest request's, only the newest sessions kept", () => {
  const o = new OfferedTools();
  expect(o.of("s1")).toBeUndefined();
  o.record("s1", new Set(["a"]));
  o.record("s1", new Set(["b"]));
  expect([...o.of("s1")!]).toEqual(["b"]);
  o.record("s2", new Set());
  expect(o.of("s2")).toBeUndefined();
  for (let i = 0; i < 600; i++) o.record(`x${i}`, new Set(["a"]));
  expect(o.of("s1")).toBeUndefined();
  expect(o.of("x599")).toBeDefined();
});

test("OpenCode: a made-up name is refused without asking; an offered one, or a session whose tools aren't known, is asked as before", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-oc-"));
  const offered = new Map<string, ReadonlySet<string>>([["ses1", new Set(["read", "krewbot_search_chats", "krewbot_run_tool", "lsp"])]]);
  const engine = new OpenCodeEngine({
    stateDir: join(dir, "state"),
    runDir: join(dir, "run"),
    pluginDir: join(dir, "plugin"),
    configDir: join(dir, "opencode-config"),
    executable: "/usr/bin/false",
    provider: () => "anthropic",
    fastModel: () => undefined,
    mcpCatalogToken: "t",
    offeredTools: (s: string) => offered.get(s),
    krewbotTools: () => KREWBOT,
  } as never);
  const asked: string[] = [];
  const guard = async (call: { rawName: string }) => (asked.push(call.rawName), { decision: "ask", reason: "Queued as #1." });
  for (const s of ["ses1", "ses2"])
    (engine as any).turns.set(s, { req: { chatId: "c1", cwd: dir, guard, signal: new AbortController().signal }, inputs: new Map() });
  const call = (sessionID: string, tool: string) => (engine as any).guard({ sessionID, callID: `k${asked.length}`, tool, args: {} });

  expect(await call("ses1", "search_chat")).toEqual({
    allow: false,
    reason: "There's no tool named search_chat. Did you mean krewbot_search_chats?",
  });
  expect(asked).toEqual([]);
  // A tool from elsewhere that the session was offered: the guard decides, as before (a card for this kind).
  expect(await call("ses1", "lsp")).toEqual({ allow: false, reason: "Queued as #1." });
  // A session whose tools aren't known: as before.
  expect(await call("ses2", "search_chat")).toEqual({ allow: false, reason: "Queued as #1." });
  expect(asked).toEqual(["lsp", "search_chat"]);
  // ...except one of KrewBot's called without its prefix: never a card for another service's tool.
  expect(await call("ses1", "find_tools")).toEqual({ allow: false, reason: "There's no tool named find_tools." });
  const named = (t: string) => ({ allow: false, reason: `There's no tool named ${t}: KrewBot's tools are named krewbot_….` });
  expect(await call("ses2", "find_tools")).toEqual(named("find_tools"));
  expect(await call("ses2", "mcp__krewbot__status")).toEqual(named("mcp__krewbot__status"));
  expect(asked).toEqual(["lsp", "search_chat"]);
  // A name that isn't KrewBot's, its tools not known: the guard decides, as before.
  expect(await call("ses2", "lsp")).toEqual({ allow: false, reason: "Queued as #1." });
  expect(asked).toEqual(["lsp", "search_chat", "lsp"]);
  // KrewBot's own tools never take this path (even one this session wasn't offered).
  await call("ses1", "krewbot_status");
  expect(asked).toEqual(["lsp", "search_chat", "lsp", "krewbot_status"]);
});
