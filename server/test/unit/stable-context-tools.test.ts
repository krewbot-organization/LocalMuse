// The stable context's tools: a fixed list, find_tools/run_tool for the rest, and run_tool checked as the tool it runs
// by every check keyed by a tool's name (one test per check), with the engines' prefixed names too.
import { mailCalendarTools } from "../../src/mcp/tools/mail-calendar.ts";
import { friendlyToolName, toolSummary } from "../../src/turns/tool-display.ts";
import { afterAll, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { CheckIn } from "../../src/checkin/check-in.ts";
import { openDatabase } from "../../src/db/database.ts";
import { defineTool, McpEndpoint, type McpCallContext } from "../../src/mcp/endpoint.ts";
import { Reveals } from "../../src/mcp/reveals.ts";
import { toNeutralCall as claudeCall } from "../../src/runtime/claude/claude-engine.ts";
import { toNeutralCall as opencodeCall } from "../../src/runtime/opencode/opencode-engine.ts";

const calls: Array<{ name: string; ctx: McpCallContext; args: unknown }> = [];
const untrusted: string[] = [];
const mailOn = false;
const tool = (name: string, extra: Partial<Parameters<typeof defineTool>[0]> = {}) =>
  defineTool({
    name,
    title: name,
    description: `Does ${name.replace(/_/g, " ")}.`,
    input: { text: z.string() },
    handler: (ctx, args) => (calls.push({ name, ctx, args }), { text: `ran ${name}` }),
    ...extra,
  });

const mcp = new McpEndpoint();
mcp.useReveals(new Reveals(openDatabase(":memory:")));
mcp.useUntrusted((chatId) => untrusted.push(chatId));
mcp.useOwnerTurns(() => true);
mcp.register(
  tool("web_search"),
  tool("mail_read", { available: () => mailOn }),
  tool("mac_reminder_create", { description: "Creates a reminder in Apple Reminders on the Mac." }),
  tool("feed_post"),
  tool("mac_message_send", { description: "Sends an iMessage or SMS from the user's Mac." }),
  tool("page_read", { untrusted: true }),
  tool("ideas_only", { passOnly: true }),
  tool("krewbot_status"),
  tool("friend_ask", { description: "Asks a friend's assistant.", alpha: () => friendsAlpha, available: () => friendsAlpha }),
);
let friendsAlpha = false;
let stableOn = true;
let coreOn = true;
mcp.useStable({
  on: () => stableOn,
  core: () => (coreOn ? new Set(["web_search", "mail_read"]) : undefined),
  howTo: (n) => (n === "web_search" ? "HOWTO-MARKER" : undefined),
});
mcp.addSource({
  list: () => [
    {
      name: "slack__send_message",
      title: "Slack: Send message",
      description: "Send a Slack message to a channel.",
      inputSchema: { type: "object" },
      readOnly: false,
      group: "slack",
    },
  ],
  call: async (_ctx, name) => ({ text: `app ran ${name}` }),
});
const server = Bun.serve({ port: 0, fetch: (req) => mcp.handle(req) });
afterAll(() => server.stop(true));

async function client(ctx: Parameters<McpEndpoint["issueToken"]>[0]) {
  const c = new Client({ name: "engine", version: "1" });
  await c.connect(
    new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${server.port}/mcp`), {
      requestInit: { headers: { authorization: `Bearer ${mcp.issueToken(ctx)}` } },
    }),
  );
  const run = async (name: string, args: Record<string, unknown>) => {
    const r = (await c.callTool({ name, arguments: args })) as { content: Array<{ text: string }>; isError: boolean };
    return { text: r.content.map((x) => x.text).join(""), isError: r.isError };
  };
  return { c, run };
}

test("a stable chat lists a fixed core, find_tools and run_tool, unusable tools included, how-tos in descriptions", async () => {
  const { c } = await client({ chatId: "chat1", timeZone: "UTC", stable: true });
  const tools = (await c.listTools()).tools;
  expect(tools.map((t) => t.name).sort()).toEqual(["find_tools", "mail_read", "run_tool", "web_search"]);
  expect(tools.find((t) => t.name === "web_search")!.description).toContain("HOWTO-MARKER");
  expect(mcp.listedNames("chat1", true)).toBe("web_search\nmail_read\nfind_tools\nrun_tool");
  // OpenCode's one connection: the rest switched off for the stable chat, and an old chat's list unchanged but for
  // what the catalog lists now.
  expect(mcp.hiddenFor("chat1", true).sort()).toEqual(
    [
      "feed_post",
      "friend_ask",
      "ideas_only",
      "krewbot_status",
      "mac_message_send",
      "mac_reminder_create",
      "page_read",
      "slack__send_message",
    ].sort(),
  );
  expect(mcp.hiddenFor("old")).toEqual(expect.arrayContaining(["mail_read", "find_tools", "run_tool", "ideas_only"]));
  stableOn = false;
  expect(mcp.hiddenFor("old")).toEqual(["ideas_only"]);
  stableOn = true;
  await c.close();
});

test("an unusable tool says what to do; through run_tool too, with prefixed names", async () => {
  const { c, run } = await client({ chatId: "chat1", timeZone: "UTC", stable: true });
  // A plain answer, not an error (the app showed a warning on it).
  expect(await run("mail_read", { text: "x" })).toEqual({ text: expect.stringContaining("connect it first"), isError: false });
  expect(await run("run_tool", { name: "mail_read", input: { text: "x" } })).toEqual({
    text: expect.stringContaining("connect it first"),
    isError: false,
  });
  expect((await run("run_tool", { name: "mac_reminder_create", input: { text: "milk" } })).text).toBe("ran mac_reminder_create");
  expect((await run("run_tool", { name: "mcp__krewbot__feed_post", input: { text: "a" } })).text).toBe("ran feed_post");
  expect((await run("run_tool", { name: "krewbot_feed_post", input: { text: "a" } })).text).toBe("ran feed_post");
  // krewbot_status is a name of its own, not a prefixed "status".
  expect((await run("run_tool", { name: "krewbot_status", input: { text: "a" } })).text).toBe("ran krewbot_status");
  expect((await run("run_tool", { name: "slack__send_message", input: {} })).text).toBe("app ran slack__send_message");
  await c.close();
});

test("run_tool: invalid input comes back with the tool's schema", async () => {
  const { c, run } = await client({ chatId: "chat1", timeZone: "UTC", stable: true });
  const r = await run("run_tool", { name: "feed_post", input: { text: 3 } });
  expect(r.isError).toBe(true);
  expect(r.text).toContain("Its input:");
  expect(r.text).toContain('"text"');
  await c.close();
});

test("run_tool: a background run's own tools only (krewbotTools)", async () => {
  const { c, run } = await client({ chatId: "chat1", timeZone: "UTC", stable: true, krewbotTools: new Set(["run_tool", "feed_post"]) });
  expect(await run("run_tool", { name: "mac_message_send", input: { text: "hi" } })).toEqual({
    text: "mac_message_send isn't available in this background run.",
    isError: true,
  });
  expect((await run("run_tool", { name: "feed_post", input: { text: "a" } })).text).toBe("ran feed_post");
  await c.close();
});

test("run_tool: a pass's own tool stays its own (passOnly)", async () => {
  const { c, run } = await client({ chatId: "chat1", timeZone: "UTC", stable: true });
  expect(await run("run_tool", { name: "ideas_only", input: { text: "a" } })).toEqual({ text: "Unknown tool ideas_only", isError: true });
  await c.close();
});

test("run_tool: a friend session's tools only (only)", async () => {
  const { c, run } = await client({ chatId: "chat1", timeZone: "UTC", stable: true, only: ["feed_post"] });
  expect((await run("run_tool", { name: "mac_message_send", input: { text: "a" } })).isError).toBe(true);
  await c.close();
});

test("run_tool: an untrusted tool marks the turn as having read from outside", async () => {
  const { c, run } = await client({ chatId: "chat-u", timeZone: "UTC", stable: true });
  await run("run_tool", { name: "page_read", input: { text: "a" } });
  expect(untrusted).toContain("chat-u");
  await c.close();
});

test("run_tool: the tool sees whose turn it is (owner-turn gates)", async () => {
  const { c, run } = await client({ chatId: "chat-o", timeZone: "UTC", stable: true });
  await run("run_tool", { name: "feed_post", input: { text: "a" } });
  expect(calls.findLast((x) => x.name === "feed_post")!.ctx).toMatchObject({ chatId: "chat-o", ownerTurn: true });
  await c.close();
});

test("find_tools on a stable chat: KrewBot's first, full descriptions, nothing added to the list", async () => {
  const { c, run } = await client({ chatId: "chat-f", timeZone: "UTC", stable: true });
  const r = await run("find_tools", { query: "send a message" });
  expect(r.text.indexOf("mac_message_send")).toBeGreaterThan(-1);
  expect(r.text.indexOf("mac_message_send")).toBeLessThan(r.text.indexOf("slack__send_message"));
  expect(r.text).toContain("Sends an iMessage or SMS from the user's Mac.");
  // Naming the app puts it first.
  const slack = await run("find_tools", { query: "slack send message" });
  expect(slack.text.indexOf("slack__send_message")).toBeLessThan(slack.text.indexOf("mac_message_send"));
  expect(mcp.listedNames("chat-f", true)).toBe("web_search\nmail_read\nfind_tools\nrun_tool");
  await c.close();
});

// A model searched for a tool it already had listed, found nothing it could see, and used another: the
// listed one is found too, marked as listed.
test("find_tools on a stable chat finds listed tools too, marked already listed, without their schema", async () => {
  const { c, run } = await client({ chatId: "chat-l", timeZone: "UTC", stable: true });
  const r = await run("find_tools", { query: "web search" });
  expect(r.text).toContain("- web_search: already listed — call it directly.");
  expect(r.text).not.toContain("HOWTO-MARKER");
  expect(mcp.listedNames("chat-l", true)).toBe("web_search\nmail_read\nfind_tools\nrun_tool");
  await c.close();
});

// A cloud model lists all of ours: eight that match would fill the results, and the app's tool wouldn't be found.
test("with all of KrewBot's tools listed, find_tools finds only the apps'", async () => {
  coreOn = false;
  const { c, run } = await client({ chatId: "chat-a", timeZone: "UTC", stable: true });
  const r = await run("find_tools", { query: "send a message" });
  coreOn = true;
  expect(r.text).toContain("- slack__send_message:");
  expect(r.text).not.toContain("already listed");
  await c.close();
});

test("the engines check run_tool as the tool it runs, with either prefix", () => {
  for (const [call, name] of [
    [claudeCall, "mcp__krewbot__run_tool"],
    [opencodeCall, "krewbot_run_tool"],
  ] as const) {
    expect(call(name, { name: "mac_message_send", input: {} }, "/")).toEqual({ kind: "krewbot", tool: "mac_message_send" });
    expect(call(name, { name: "mcp__krewbot__mac_message_send" }, "/")).toEqual({ kind: "krewbot", tool: "mac_message_send" });
    expect(call(name, { name: "krewbot_mac_message_send" }, "/")).toEqual({ kind: "krewbot", tool: "mac_message_send" });
    expect(call(name, {}, "/")).toEqual({ kind: "krewbot", tool: "run_tool" });
  }
});

test("the check-in's allow-list refuses a tool run through run_tool", () => {
  const checkIn = new CheckIn({} as unknown as ConstructorParameters<typeof CheckIn>[0]);
  const refuse = (call: ReturnType<typeof claudeCall>) =>
    (checkIn as unknown as { refuse(c: typeof call): string | undefined }).refuse(call);
  expect(refuse(opencodeCall("krewbot_run_tool", { name: "mac_message_send", input: {} }, "/"))).toContain(
    "isn't available in the background check-in",
  );
  expect(refuse(claudeCall("mcp__krewbot__run_tool", { name: "krewbot_mac_message_send" }, "/"))).toContain(
    "isn't available in the background check-in",
  );
  expect(refuse(claudeCall("mcp__krewbot__run_tool", { name: "feed_post" }, "/"))).toBeUndefined();
});

test("find_tools finds an alpha's tools only while that alpha is on", async () => {
  const { run } = await client({ chatId: "chat1", timeZone: "UTC", stable: true });
  expect((await run("find_tools", { query: "ask a friend" })).text).not.toContain("friend_ask");
  friendsAlpha = true;
  expect((await run("find_tools", { query: "ask a friend" })).text).toContain("friend_ask");
  friendsAlpha = false;
});

// The app's tool list showed every run_tool call as "run tool (krewbot)".
test("a run_tool call is shown as the tool it runs", () => {
  const title = (n: string) => ({ feed_post: "Post to the feed", slack__send_message: "Slack: send message" })[n];
  const call = (name: string, input: object) => ({ name, input });
  expect(friendlyToolName("krewbot_run_tool", title, call("krewbot_feed_post", { text: "a" }))).toBe("Post to the feed");
  expect(friendlyToolName("mcp__krewbot__run_tool", title, call("slack__send_message", {}))).toBe("Slack: send message");
  expect(friendlyToolName("krewbot_run_tool", () => undefined, call("linear__list_issues", {}))).toBe("list issues (linear)");
  expect(toolSummary("krewbot_run_tool", call("web_search", { query: "flights" }))).toBe("flights");
  // find_tools has its title too (it showed as "find tools (krewbot)").
  expect(friendlyToolName("krewbot_find_tools", (n) => mcp.title(n))).toBe("Find tools");
});

// "No mail account is connected" is the expected answer, not a failure: the app showed a warning on it.
test("mail and calendar tools with no account answer plainly, not as an error", async () => {
  const none = { list: () => [] } as never;
  for (const apps of [[], ["Gmail"]]) {
    const tools = mailCalendarTools(none, {} as never, {} as never, () => apps);
    const search = tools.find((t) => t.name === "mail_search")!;
    const r = await search.handler({ chatId: "c" } as never, { query: "x" } as never);
    expect(r.text).toContain("connected");
    expect(r.isError).toBeUndefined();
  }
});

// Last: it connects an app for the rest of the file.
test("connecting an app changes nothing a stable chat lists; find_tools' results name the connected apps", async () => {
  const { c, run } = await client({ chatId: "chat-apps", timeZone: "UTC", stable: true });
  const listed = async () =>
    new Bun.CryptoHasher("sha256").update(JSON.stringify([(await c.listTools()).tools, mcp.stableDescriptions()])).digest("hex");
  const before = await listed();
  mcp.addSource({
    list: () => [
      {
        name: "github__create_issue",
        title: "GitHub: Create issue",
        description: "Create a GitHub issue.",
        inputSchema: { type: "object" },
        readOnly: false,
        group: "github",
        hidden: true,
      },
    ],
    call: async (_ctx, name) => ({ text: `app ran ${name}` }),
  });
  expect(await listed()).toBe(before);
  expect(mcp.connectedApps("")).toEqual(["GitHub", "Slack"]);
  expect((await run("find_tools", { query: "create an issue" })).text).toContain("Connected apps: GitHub, Slack.");
  await c.close();
});
