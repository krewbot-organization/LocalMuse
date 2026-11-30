// A friend session on OpenCode (friends.md): OpenCode's one catalog connection lists every tool, so each request
// (the plugin's /context) hides everything but the session's own tools, and gets none of OpenCode's built-ins. Its "invalid" stand-in
// (a call it couldn't parse) still gets the parse error back rather than a refusal.
import { expect, test } from "bun:test";
import { openDatabase } from "../../src/db/database.ts";
import { defineTool, McpEndpoint } from "../../src/mcp/endpoint.ts";
import { Reveals } from "../../src/mcp/reveals.ts";
import { contextTools, toNeutralCall } from "../../src/runtime/opencode/opencode-engine.ts";
import { only } from "../../src/friends/answer.ts";

const tool = (name: string) => defineTool({ name, title: name, description: name, input: {}, handler: () => ({ text: name }) });

test("everything the catalog lists but the session's tools is switched off, built-ins too", () => {
  const mcp = new McpEndpoint();
  mcp.useReveals(new Reveals(openDatabase(":memory:")));
  mcp.register(tool("friend_shared_read"), tool("friend_calendar"), tool("wiki_read"), tool("mail_send"));
  mcp.addSource({
    list: () => [{ name: "github_create_issue", description: "x", inputSchema: { type: "object" }, readOnly: false }],
    call: async () => ({ text: "" }),
  });
  const hidden = mcp.catalogExcept(["friend_shared_read", "friend_calendar"]);
  expect(hidden).toEqual(expect.arrayContaining(["wiki_read", "mail_send", "github_create_issue"]));
  expect(hidden).not.toContain("friend_shared_read");
  expect(hidden).not.toContain("friend_calendar");

  const tools = contextTools({ bare: true, hiddenTools: hidden, live: { workers: {} } as never });
  expect(tools.builtin).toEqual([]);
  for (const t of ["krewbot_wiki_read", "krewbot_mail_send", "krewbot_github_create_issue"]) expect(tools.hidden).toContain(t);
  expect(tools.hidden).not.toContain("krewbot_friend_shared_read");
  // A normal turn keeps OpenCode's own tools (and, with workers on, the subagent; a worker never gets it).
  expect(contextTools({ hiddenTools: [] }).builtin).toContain("shell");
  expect(contextTools({ hiddenTools: [], live: { workers: {} } as never }).builtin).toContain("subagent");
  expect(contextTools({ hiddenTools: [], live: { workers: {} } as never }, true).builtin).not.toContain("subagent");
});

test("the friend guard lets OpenCode's invalid stand-in through, and nothing else outside its tools", () => {
  const refuse = only(["friend_calendar"], "no");
  expect(refuse(toNeutralCall("invalid", {}, "/tmp"), "invalid")).toBeUndefined();
  expect(refuse(toNeutralCall("krewbot_friend_calendar", {}, "/tmp"), "krewbot_friend_calendar")).toBeUndefined();
  expect(refuse(toNeutralCall("todowrite", {}, "/tmp"), "todowrite")).toBe("no");
  expect(refuse(toNeutralCall("krewbot_wiki_read", {}, "/tmp"), "krewbot_wiki_read")).toBe("no");
  expect(refuse(toNeutralCall("bash", { command: "ls" }, "/tmp"), "bash")).toBe("no");
});
