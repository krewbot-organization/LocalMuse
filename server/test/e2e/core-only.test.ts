// A small context (32K: a Mac with little memory) end to end, through the real OpenCode on a local provider (your
// model server, a stand-in here): the model is offered KrewBot's core tools and find_tools, no coding or shell tools,
// and told so; at 64K it's offered everything again.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MEMORY_HEADING } from "../../src/runtime/stable-request.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const enc = new TextEncoder();
const chunk = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 1, model: "small" };
const requests: Array<{ tools: string[]; system: string; all: string }> = [];
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "small" }] });
    if (url.pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
    const body = (await req.json()) as {
      messages: Array<{ role: string; content: unknown }>;
      tools?: Array<{ function: { name: string } }>;
      stream?: boolean;
    };
    if (body.tools?.length)
      requests.push({
        tools: body.tools.map((t) => t.function.name),
        all: JSON.stringify(body.messages),
        system: body.messages
          .filter((m) => m.role === "system")
          .map((m) => JSON.stringify(m.content))
          .join("\n"),
      });
    const text = "Done.";
    if (!body.stream)
      return Response.json({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
      });
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(chunk({ ...base, choices: [{ index: 0, finish_reason: null, delta: { role: "assistant", content: text } }] }));
          c.enqueue(chunk({ ...base, choices: [{ index: 0, finish_reason: "stop", delta: {} }] }));
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  },
});

let t: TestServer;
beforeAll(async () => {
  // The original layout, which chats from before the stable context keep.
  const home = mkdtempSync(join(tmpdir(), "krewbot-core-only-"));
  mkdirSync(join(home, "Library/Application Support/KrewBot"), { recursive: true });
  writeFileSync(join(home, "Library/Application Support/KrewBot/settings.json"), JSON.stringify({ model: { stableContext: false } }));
  t = await startTestServer({ home, configureModel: false });
  await t.host.call("localModel.setServer", { url: `http://127.0.0.1:${server.port}` });
  await t.host.call("settings.setModel", { provider: "model-server", model: "small" });
}, 60_000);
afterAll(async () => {
  await t?.stop();
  server.stop(true);
}, 30_000);

const ours = (names: string[]) => names.filter((n) => n.startsWith("krewbot_")).map((n) => n.slice("krewbot_".length));
const builtins = (names: string[]) => names.filter((n) => !n.startsWith("krewbot_")).sort();

test("at 32K the model gets the core tools and find_tools, no shell or workers, and is told; at 64K everything", async () => {
  await t.host.call("localModel.setContext", { tokens: 32_768 });
  const { chat } = await t.host.call("chats.create", { title: "Small" });
  await t.ask(chat.id, "hello");
  const small = requests.at(-1)!;
  expect(ours(small.tools)).toEqual(expect.arrayContaining(["memory_search", "web_search", "browser_open", "find_tools", "run_tool"]));
  expect(ours(small.tools)).not.toEqual(expect.arrayContaining(["settings_update"]));
  expect(ours(small.tools).filter((n) => ["request_secret", "settings_update", "worker_read", "bug_report"].includes(n))).toEqual([]);
  // write and edit stay (memory and files); no shell, search or workers.
  expect(builtins(small.tools).filter((n) => ["shell", "subagent", "glob", "grep"].includes(n))).toEqual([]);
  expect(builtins(small.tools)).toEqual(expect.arrayContaining(["write", "edit"]));
  // The tools the prompt names (paying, logins, the first-run connect card) are listed.
  expect(ours(small.tools)).toEqual(expect.arrayContaining(["browser_show_user", "browser_login", "browser_close", "connector_request"]));
  // No mail account here: KrewBot's own mail and calendar tools wait behind find_tools too.
  expect(ours(small.tools).filter((n) => n.startsWith("mail_") || n.startsWith("calendar_"))).toEqual([]);
  expect(small.system).toContain("Only your core tools are listed");
  expect(small.system).not.toContain("start a worker with your subagent tool");
  const smallCount = small.tools.length;

  await t.host.call("localModel.setContext", { tokens: 65_536 });
  const { chat: big } = await t.host.call("chats.create", { title: "Big" });
  await t.ask(big.id, "hello");
  const full = requests.at(-1)!;
  expect(ours(full.tools)).toEqual(expect.arrayContaining(["memory_search", "settings_update", "request_secret"]));
  expect(builtins(full.tools)).toEqual(expect.arrayContaining(["shell", "write", "edit"]));
  expect(full.system).not.toContain("Only your core tools are listed");
  expect(full.tools.length).toBeGreaterThan(smallCount + 20);
  console.log(`tools offered: ${smallCount} at 32K, ${full.tools.length} at 64K`);
}, 120_000);

test("the stable context is the default: a new chat lists its short core; one from before keeps its own core at 32K", async () => {
  await t.host.call("localModel.setContext", { tokens: 32_768 });
  const { chat: old } = await t.host.call("chats.create", { title: "Before" });
  await t.ask(old.id, "hello");
  const before = requests.at(-1)!;

  t.app.services.settings.file.update((d) => void delete d.model!.stableContext);
  await t.ask(old.id, "still there?");
  const after = requests.at(-1)!;
  expect(after.tools.sort()).toEqual(before.tools.sort());
  expect(after.system).toContain("Only your core tools are listed");
  expect(after.all).not.toContain(MEMORY_HEADING);

  for (const tokens of [32_768, 65_536] as const) {
    await t.host.call("localModel.setContext", { tokens });
    const { chat: fresh } = await t.host.call("chats.create", { title: `New at ${tokens}` });
    await t.ask(fresh.id, "hello");
    const stable = requests.at(-1)!;
    expect(stable.all).toContain(MEMORY_HEADING);
    expect(ours(stable.tools)).toEqual(expect.arrayContaining(["memory_search", "find_tools", "run_tool"]));
    expect(ours(stable.tools)).not.toContain("settings_update");
    // Its shell and workers too, which a chat from before lacks at 32K.
    expect(stable.tools).toEqual(expect.arrayContaining(["shell", "subagent"]));
  }
}, 120_000);
