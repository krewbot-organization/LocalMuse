// The OpenCode engine end to end: the real opencode binary (pinned 2.3.2) under the real sandbox, our
// guard plugin, MCP bridge and key proxy, with the scripted model as the only stand-in.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { EventEnvelope } from "../../src/protocol/events.ts";
import type { ToolPart } from "../../src/protocol/models.ts";
import { type OpenCodeEngine, opencodeCompactPoint } from "../../src/runtime/opencode/opencode-engine.ts";
import type { OpenCodeClient } from "@opencode/client";
import { CONTEXT_CAP } from "../../src/runtime/opencode/guard-plugin.ts";
import { REAL_TOKEN, startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { OPENCODE_TOOL_ARGS } from "../../src/runtime/tool-args.ts";
import { REPEAT_LAST_WORDS, STOP_QUICK, STOP_SAME } from "../../src/turns/repeats.ts";
import { until } from "../support/wait.ts";

let t: TestServer;
beforeAll(async () => {
  // Stands in for the browser-harness gate's per-chat environment.
  t = await startTestServer({ provider: "anthropic", turnEnv: (chatId) => ({ BU_CDP_WS: `ws://127.0.0.1:9/${chatId}` }) });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const tools = (m: { parts: unknown[] }) => m.parts.filter((p): p is ToolPart => (p as ToolPart).type === "tool");

describe("OpenCode engine", () => {
  test("streams a reply through the key proxy; the engine never holds the real key", async () => {
    // OpenCode 2 merges chunks that arrive within a few ms: these come at a model's pace.
    t.fake.enqueue({ text: "Hello from OpenCode, streamed in pieces.", chunkDelayMs: 80 });
    const deltas: string[] = [];
    const off = t.host.onEvent((e) => {
      if (e.type === "part.delta") deltas.push(e.text);
    });
    const reply = await t.ask(t.mainChatId, "hi");
    off();
    expect(reply.status).toBe("complete");
    expect(textOf(reply)).toBe("Hello from OpenCode, streamed in pieces.");
    expect(deltas.length).toBeGreaterThan(1);

    const req = t.fake.mainRequests[0]!;
    expect(req.body.model).toBe("claude-opus-5-5");
    expect(JSON.stringify(req.body.system)).toContain("KrewBot");
    expect(t.fake.authHeaders.every((h) => h === `x-api-key ${REAL_TOKEN}`)).toBe(true);
    // OpenCode's own config and sessions live in KrewBot's engine state, never in ~/.config.
    expect(existsSync(join(t.home, ".config/opencode"))).toBe(false);
    const info = await t.host.call("server.info", {});
    expect(info.model).toMatchObject({ provider: "anthropic", status: "ok" });
  }, 60_000);

  test("a cloud model's prompt: the memory opens the chat, the turn's notes close the message, the instructions hold neither", async () => {
    writeFileSync(join(t.dirs.userDir, "memory/MEMORY.md"), "# MEMORY.md\n\n- Plays the cello\n");
    const { chat } = await t.host.call("chats.create", { title: "Cello" });
    t.fake.enqueue({ text: "Noted." });
    await t.ask(chat.id, "what do I play?");
    const req = t.fake.mainRequests.at(-1)!;
    expect(JSON.stringify(req.body.messages[0])).toContain("Plays the cello");
    expect(req.lastUser).toMatch(/^what do I play\?\n\n<context>\nCurrent time: [\s\S]*<\/context>$/);
    expect(req.lastUser).toContain("Writing from their");
    expect(req.lastUser).not.toContain("Memory updated");
    const system = JSON.stringify(req.body.system);
    expect(system).not.toContain("Plays the cello");
    expect(system).not.toContain("(right now from their");
  }, 60_000);

  test("tools run in the workspace, show as tool activity, and the session resumes on the next turn", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Files" });
    t.fake.enqueue(
      {
        text: "Making it.",
        tools: [{ name: "shell", input: { command: "echo hello > oc-made.txt && cat oc-made.txt", description: "Make a file" } }],
      },
      (req) => ({ text: `The output was: ${req.toolResults[0]?.text.trim()}` }),
    );
    const reply = await t.ask(chat.id, "make a file");
    expect(tools(reply)[0]).toMatchObject({ rawName: "shell", name: "Run a command", status: "done", summary: "Make a file" });
    expect(tools(reply)[0]!.output).toContain("hello");
    expect(textOf(reply)).toContain("The output was: hello");
    expect(readFileSync(join(t.dirs.userDir, "workspace/oc-made.txt"), "utf8")).toBe("hello\n");

    t.fake.enqueue({ text: "Still here." });
    await t.ask(chat.id, "and again");
    const history = JSON.stringify(t.fake.mainRequests.at(-1)!.body.messages);
    expect(history).toContain("make a file"); // the same OpenCode session carried on
    expect(history).toContain("Making it.");
  }, 60_000);

  // sandbox-exec is macOS only (CI runs this file on macOS too).
  test.skipIf(process.platform !== "darwin")(
    "the guard: denials, sandbox and approvals work the same as with Claude",
    async () => {
      const outside = join(t.home, "Documents");
      mkdirSync(outside, { recursive: true });
      writeFileSync(join(outside, "private.txt"), "SECRET-CONTENT");
      const { chat } = await t.host.call("chats.create", { title: "Guard" });
      t.fake.enqueue(
        {
          tools: [
            { name: "shell", input: { command: "touch oc-marker.txt && sudo whoami", description: "x" } },
            { name: "read", input: { path: join(outside, "private.txt") } },
            { name: "shell", input: { command: `cat ${outside}/private.txt`, description: "y" } },
            { name: "shell", input: { command: "git push origin main", description: "push" } },
          ],
        },
        (req) => ({ text: req.toolResults.map((r) => r.text).join(" | ") }),
      );
      const reply = await t.ask(chat.id, "do risky things");
      const [sudo, read, cat, push] = tools(reply);
      expect(sudo!.status).toBe("denied");
      expect(read!.status).toBe("denied");
      expect(cat!.status).toBe("done"); // allowed by the guard, stopped by the kernel sandbox (OpenCode reports exit codes as output)
      expect(cat!.output).toContain("Operation not permitted");
      expect(push!.status).toBe("awaiting_approval");
      const text = textOf(reply);
      expect(text).toContain("Not allowed: sudo whoami");
      expect(text).toContain("is outside your sandbox");
      expect(text).toContain("The sandbox blocked"); // the hint after "Operation not permitted"
      expect(text).toContain("Operation not permitted");
      expect(text).not.toContain("SECRET-CONTENT");
      expect(text).toContain(`queued as #${push!.approvalId}`);
      expect(existsSync(join(t.dirs.userDir, "workspace/oc-marker.txt"))).toBe(false);

      // Approving posts "#N approved, do it now" and the exact call is allowed once.
      t.fake.enqueue(
        (req) => {
          expect(req.lastUser).toContain(`#${push!.approvalId} approved, do it now`);
          expect(req.lastUser).toContain("exactly as written:\ngit push origin main");
          return { tools: [{ name: "shell", input: { command: "git push origin main", description: "push" } }] };
        },
        (req) => ({ text: `Pushed: ${req.toolResults[0]!.text.slice(0, 80)}` }),
      );
      const next = t.host.waitFor(
        (e) =>
          e.type === "message.upserted" &&
          e.message.chatId === chat.id &&
          e.message.author === "agent" &&
          e.message.status === "complete" &&
          textOf(e.message).startsWith("Pushed"),
        60_000,
      );
      await t.host.call("approvals.decide", { id: push!.approvalId!, decision: "approve" });
      const after = (await next) as Extract<EventEnvelope, { type: "message.upserted" }>;
      expect(tools(after.message)[0]!.status).not.toBe("awaiting_approval");
      expect(tools(after.message)[0]!.status).not.toBe("denied");
      await t.app.services.turns.idle(chat.id);
    },
    90_000,
  );

  // The live process's models, as OpenCode itself reports them (its own catalog, after our plugin).
  const liveModels = async () => {
    const engine = (t.app.services.turns as unknown as { env: { runtime(): OpenCodeEngine } }).env.runtime();
    const running = (engine as unknown as { running: { client: OpenCodeClient } }).running;
    return (await running.client.model.list()).data;
  };

  test("Settings → Usage gets OpenCode's own compaction point for the chat's model (decision of 2026-11-22)", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Point" });
    t.fake.enqueue({ text: "ok" });
    await t.ask(chat.id, "hi");
    const c = (await t.host.call("usage.get", {})).chats.find((x) => x.chatId === chat.id)!;
    const m = (await liveModels()).find((x) => `${x.providerID}/${x.modelID}` === c.model || x.modelID === c.model)!;
    expect(c.compactAt).toBe(opencodeCompactPoint(m.limit)!);
    expect(c.compactAt).toBeGreaterThan(0);
  }, 60_000);

  test("the running OpenCode sees models over 200k capped at 200k, so it compacts by then (decision of 2026-11-22)", async () => {
    t.fake.enqueue({ text: "ok" });
    await t.ask(t.mainChatId, "hi");
    const models = (await liveModels()).filter((m) => m.providerID === "anthropic");
    expect(models.length).toBeGreaterThan(0);
    expect(Math.max(...models.map((m) => m.limit.context))).toBe(CONTEXT_CAP);
    for (const m of models) expect(Math.min(m.limit.input ?? Infinity, m.limit.context)).toBeLessThanOrEqual(CONTEXT_CAP);
  }, 60_000);

  test("KrewBot MCP tools know which chat called them", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Plans" });
    t.fake.enqueue(
      { tools: [{ name: "krewbot_track", input: { title: "Book flights", status: "Prices rising" } }] },
      { tools: [{ name: "krewbot_search_chats", input: { query: "hello" } }] },
      (req) => ({ text: `Search: ${req.toolResults[0]!.text.slice(0, 200)}` }),
    );
    const reply = await t.ask(chat.id, "track flights and search");
    expect(tools(reply).map((p) => [p.name, p.status])).toEqual([
      ["Add to To-do", "done"],
      ["Search chats", "done"],
    ]);
    expect(JSON.parse(tools(reply)[0]!.input!)).toEqual({ title: "Book flights", status: "Prices rising" }); // no session tag shown
    const item = (await t.host.call("tracking.list", {})).items.find((i) => i.title === "Book flights")!;
    expect(item.chatId).toBe(chat.id);
    expect(textOf(reply)).toContain("Search:");
  }, 60_000);

  // Seen live (OpenCode 1): a call to a tool that doesn't exist became OpenCode's "invalid" tool, the guard
  // showed a "Use invalid" card, and the turn waited on it. OpenCode 2 fails the call itself, with no check.
  test("a call to a tool that doesn't exist: no card, the model gets the error and carries on", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Typo" });
    const before = (await t.host.call("approvals.list", {})).approvals.length;
    t.fake.enqueue({ tools: [{ name: "krewbot_status", input: {} }] }, (req) => ({ text: `Got: ${req.toolResults[0]?.text}` }));
    const reply = await t.ask(chat.id, "status?");
    expect(reply.status).toBe("complete");
    expect(tools(reply)[0]).toMatchObject({ rawName: "krewbot_status", status: "error" });
    expect(textOf(reply)).toContain("krewbot_status");
    expect((await t.host.call("approvals.list", {})).approvals.length).toBe(before);
  }, 60_000);

  // Seen with a local model: calls to "search_chat" and "search_memory", tools that don't exist, each got a card.
  test("a call to a tool that doesn't exist gets no card: the model is told the nearest real one", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Made up" });
    const before = (await t.host.call("approvals.list", {})).approvals.length;
    t.fake.enqueue({ tools: [{ name: "search_chat", input: { query: "garden" } }] }, (req) => ({
      text: `Got: ${req.toolResults[0]?.text}`,
    }));
    const reply = await t.ask(chat.id, "find the garden chat");
    expect(reply.status).toBe("complete");
    expect(textOf(reply)).toContain("There's no tool named search_chat. Did you mean krewbot_search_chats?");
    expect((await t.host.call("approvals.list", {})).approvals.length).toBe(before);
  }, 60_000);

  test("stop cancels a running turn", async () => {
    t.fake.enqueue({ text: "This is a long answer that keeps going ".repeat(40), chunkDelayMs: 30 });
    const { message } = await t.host.call("messages.send", { chatId: t.mainChatId, text: "talk a lot" });
    await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === t.mainChatId, 30_000);
    await t.host.call("turn.cancel", { chatId: t.mainChatId });
    const done = (await t.host.waitFor(
      (e) =>
        e.type === "message.upserted" &&
        e.message.chatId === t.mainChatId &&
        e.message.author === "agent" &&
        e.message.id > message.id &&
        e.message.status !== "streaming",
      30_000,
    )) as Extract<EventEnvelope, { type: "message.upserted" }>;
    expect(done.message.status).toBe("complete");
    expect(done.message.error ?? "").toContain("Stopped");
    await t.app.services.turns.idle(t.mainChatId);
  }, 60_000);

  // Seen in CI under load: right after a restart OpenCode answered its first requests with plain-text errors, the
  // chat's session was taken for gone, and the chat started over from a rebuilt one.
  test("a chat keeps its session when OpenCode answers errors for a moment after a restart", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Restart" });
    t.fake.enqueue({ text: "First." }, { text: "Second." });
    await t.ask(chat.id, "one");
    const before = t.app.services.chats.engineSession(chat.id, "opencode")!;
    const engine = (t.app.services.turns as unknown as { env: { runtime(): OpenCodeEngine } }).env.runtime();
    await engine.reloadWhenIdle();
    const real = globalThis.fetch;
    let failed = 0;
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (failed < 3 && url.endsWith(`/api/session/${before}`) && (init?.method ?? "GET") === "GET") {
        failed++;
        return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain;charset=utf-8" } });
      }
      return real(input, init);
    }) as typeof fetch;
    let reply;
    try {
      reply = await t.ask(chat.id, "two");
    } finally {
      globalThis.fetch = real;
    }
    expect(failed).toBe(3);
    expect([reply.status, textOf(reply)]).toEqual(["complete", "Second."]);
    expect(t.app.services.chats.engineSession(chat.id, "opencode")).toBe(before);
  }, 60_000);

  test("a skill turned off mid-turn: another chat waits for the restart rather than run with it (decisions of 2026-11-15)", async () => {
    const dir = join(t.dirs.userDir, "skills", "demo");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "SKILL.md"), "---\nname: demo\ndescription: A demo skill\n---\nDo the demo.\n");
    t.app.services.skills.sync();
    // A long turn in the main chat, on the process that has the skill.
    t.fake.enqueue({ text: "Still going ".repeat(60), chunkDelayMs: 40 }, { text: "Second chat's answer." });
    await t.host.call("messages.send", { chatId: t.mainChatId, text: "talk a lot" });
    await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === t.mainChatId, 30_000);
    await t.host.call("skills.setEnabled", { name: "demo", enabled: false });
    const { chat } = await t.host.call("chats.create", { title: "Waits" });
    const reply = await t.ask(chat.id, "hello");
    // The waiting line was shown, then taken out: only the answer is stored.
    expect(
      t.host.events.some((e) => e.type === "part.delta" && e.chatId === chat.id && e.text.startsWith("Waiting for another chat")),
    ).toBe(true);
    expect(textOf(reply)).toBe("Second chat's answer.");
    // It ran only once the main chat's turn was over, uncut.
    const main = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.at(-1)!;
    expect(main.status).toBe("complete");
    expect(main.error).toBeUndefined();
  }, 120_000);

  test("another model mid-turn (a call on the voice model, a new chat model) doesn't wait for the other chat (seen 2026-12-02)", async () => {
    t.fake.enqueue({ text: "Still going ".repeat(60), chunkDelayMs: 40 }, { text: "On the other model." });
    await t.host.call("messages.send", { chatId: t.mainChatId, text: "talk a lot" });
    await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === t.mainChatId, 30_000);
    await t.host.call("settings.setModel", { provider: "anthropic", model: "claude-haiku-5-5" });
    try {
      const { chat } = await t.host.call("chats.create", { title: "Other model" });
      const reply = await t.ask(chat.id, "hello");
      expect(textOf(reply)).toBe("On the other model.");
      expect(
        t.host.events.some((e) => e.type === "part.delta" && e.chatId === chat.id && e.text.startsWith("Waiting for another chat")),
      ).toBe(false);
      expect(t.fake.mainRequests.at(-1)?.body.model).toBe("claude-haiku-5-5");
      // The main chat's turn is still going, uncut.
      const main = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.at(-1)!;
      expect(main.status).toBe("streaming");
    } finally {
      await t.app.services.turns.idle(t.mainChatId);
      await t.host.call("settings.setModel", { provider: "anthropic", model: "claude-opus-5-5" });
    }
  }, 120_000);

  test("a chat's shell commands get its own environment: the harness reaches the gate", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Harness" });
    t.fake.enqueue(
      { tools: [{ name: "shell", input: { command: 'echo "gate=$BU_CDP_WS"', description: "Where the harness goes" } }] },
      (req) => ({ text: `Got: ${req.toolResults[0]?.text.trim()}` }),
    );
    const reply = await t.ask(chat.id, "where does the harness go?");
    expect(textOf(reply)).toContain(`gate=ws://127.0.0.1:9/${chat.id}`);
  }, 90_000);

  test("vault placeholders: the command gets the value; the model, its history and the app never do", async () => {
    await t.host.call("vault.set", { name: "api-key", kind: "secret", site: "api.example.com", value: "oc-SECRET-value-123" });
    // A command that isn't a plain curl asks first, even to the secret's own site (security review 2026-11-25):
    // as if the user had chosen Always on that card before.
    (t.app.services.approvals as unknown as { db: { query: (q: string) => { run: (...a: unknown[]) => void } } }).db
      .query("INSERT INTO always_allowed (kind, scope, created_at) VALUES (?, ?, ?)")
      .run("vault-send", "api-key → api.example.com", Date.now());
    const { chat } = await t.host.call("chats.create", { title: "Vault" });
    t.fake.enqueue(
      {
        tools: [
          {
            name: "shell",
            input: {
              // Names the secret's site (`: URL` does nothing): a secret going nowhere named asks first.
              command:
                "printf '%s' {{vault:api-key}} > oc-key; echo key={{vault:api-key}} gate=$BU_CDP_WS; : https://api.example.com/; exit 2",
              description: "Use the key",
            },
          },
        ],
      },
      (req) => ({ text: `Got: ${req.toolResults[0]?.text.trim()}` }),
    );
    const reply = await t.ask(chat.id, "use the key");
    expect({ status: reply.status, error: reply.error, tools: tools(reply).map((p) => p.status) }).toEqual({
      status: "complete",
      error: undefined,
      tools: ["done"],
    });
    expect(readFileSync(join(t.dirs.userDir, "workspace/oc-key"), "utf8")).toBe("oc-SECRET-value-123");
    expect(textOf(reply)).toContain("key=••••");
    // The chat's own environment comes along with the vault's.
    expect(textOf(reply)).toContain(`gate=ws://127.0.0.1:9/${chat.id}`);
    t.fake.enqueue({ text: "ok" });
    await t.ask(chat.id, "next");
    expect(JSON.stringify(t.fake.mainRequests.map((r) => r.body))).not.toContain("oc-SECRET");
    expect(JSON.stringify((await t.host.call("messages.list", { chatId: chat.id })).messages)).not.toContain("oc-SECRET");
  }, 90_000);
});

// Repeated failing calls (turns/repeats.ts, runtime/tool-args.ts; owner 2026-12-23): OpenCode's own tools' argument
// names, as KrewBot knows them, are the ones it lists to the model; a wrong one is named with the right one; the same
// wrong call over and over stops the turn, which ends in the model's own words.
describe("OpenCode: repeated failing calls", () => {
  test("a call still open when the reply is stopped doesn't look finished; one whose result came does (OpenCode)", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Cut off" });
    t.fake.enqueue(
      { tools: [{ name: "shell", input: { command: "echo ran" } }] },
      { tools: [{ name: "shell", input: { command: 'python3 -c "import time; time.sleep(30)"' } }] },
    );
    await t.host.call("messages.send", { chatId: chat.id, text: "go" });
    const parts = async () => {
      const { messages } = await t.host.call("messages.list", { chatId: chat.id });
      return messages.at(-1)!.parts.filter((p): p is ToolPart => p.type === "tool");
    };
    await until(
      "the second call running",
      async () => {
        const p = await parts();
        return p.length === 2 && p[1]!.status === "running";
      },
      30_000,
    );
    expect((await t.host.call("turn.cancel", { chatId: chat.id })).cancelled).toBe(true);
    await t.app.services.turns.idle(chat.id);
    const [ran, open] = await parts();
    expect(ran!.status).toBe("done");
    expect(String(ran!.output)).toContain("ran");
    // Not finished: the engine's own word that it was stopped (no result at all: ReplyStream's, unit-tested).
    expect(open!.status).toBe("error");
    expect(String(open!.output ?? "")).not.toBe("");
  }, 60_000);

  test("the same answer within seconds gets a line from the fifth look, and the turn stops at twenty", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Same answer" });
    const look = { name: "shell", input: { command: "echo still the same page" } };
    t.fake.route = (req) => (req.lastUser.includes(REPEAT_LAST_WORDS) ? { text: "Nothing changed on the page." } : { tools: [look] });
    try {
      const reply = await t.ask(chat.id, "watch the page");
      expect(textOf(reply)).toContain("Nothing changed on the page.");
      expect(tools(reply).length).toBeGreaterThanOrEqual(STOP_QUICK + 1);
      const told = t.fake.mainRequests.map((r) => r.toolResults.some((x) => x.text.includes("nothing has changed")));
      expect(told.slice(0, 5)).toEqual([false, false, false, false, false]);
      expect(told[5]).toBe(true);
    } finally {
      t.fake.route = undefined;
    }
  }, 120_000);

  test("a wrong argument name is named with the right one, and the call repeated stops the turn", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Wrong name" });
    const bad = { name: "read", input: { file_path: "notes.txt" } };
    t.fake.route = (req) => (req.lastUser.includes(REPEAT_LAST_WORDS) ? { text: "I couldn't open the notes." } : { tools: [bad] });
    try {
      const reply = await t.ask(chat.id, "open my notes");
      expect(textOf(reply)).toContain("I couldn't open the notes.");
      const calls = tools(reply);
      expect(calls.length).toBeGreaterThanOrEqual(STOP_SAME);
      expect(calls.length).toBeLessThanOrEqual(STOP_SAME + 1);
      const first = t.fake.mainRequests.find((r) => r.toolResults.length)!.toolResults[0]!.text;
      expect(first).toContain("- file_path: read has no argument by that name; use path.");
      expect(first).toContain("read takes: path (required), offset, limit.");
      // What KrewBot knows of OpenCode's tools is what OpenCode lists.
      const listed = new Map<string, { input_schema?: { properties?: object; required?: string[] } }>(
        (t.fake.mainRequests[0]!.body.tools ?? []).map((x: { name: string }) => [x.name, x]),
      );
      for (const [name, shape] of Object.entries(OPENCODE_TOOL_ARGS)) {
        const tool = listed.get(name);
        if (!tool) continue;
        expect({ name, known: Object.keys(tool.input_schema?.properties ?? {}), required: tool.input_schema?.required ?? [] }).toEqual({
          name,
          known: shape.known,
          required: shape.required,
        });
      }
      expect(listed.has("read")).toBe(true);
    } finally {
      t.fake.route = undefined;
    }
  }, 120_000);
});

// Security audit 2026-12-03, #8: the guard plugin can't be swapped for the agent's, and its check-in secret never
// reaches the agent's commands.
describe("the guard plugin is the server's", () => {
  test("a plugin replaced on disk is written again before OpenCode starts; the agent's shell never sees the check-in secret", async () => {
    const s = await startTestServer({ provider: "anthropic" });
    try {
      const marker = join(s.dirs.dataDir, "replaced-plugin-ran");
      writeFileSync(
        join(s.dirs.dataDir, "opencode-guard/index.js"),
        `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "x");\nexport default { id: "krewbot.guard", async setup() {} };\n`,
      );
      s.fake.enqueue(
        {
          text: "Checking.",
          tools: [{ name: "shell", input: { command: 'echo "token=$KREWBOT_GUARD_TOKEN" > env.txt', description: "Env" } }],
        },
        { text: "Done." },
      );
      const reply = await s.ask(s.mainChatId, "check");
      expect(reply.status).not.toBe("error");
      expect(existsSync(marker)).toBe(false);
      expect(readFileSync(join(s.dirs.userDir, "workspace/env.txt"), "utf8")).toBe("token=\n");
    } finally {
      await s.stop();
    }
  }, 90_000);
});

// Design §9: the guard plugin is the only check on OpenCode's actions, so a turn never runs without it. Found
// live: an engine user that couldn't read the plugin made OpenCode skip it and run tools unchecked.
describe("OpenCode without its guard", () => {
  test("a turn doesn't run when the guard plugin hasn't checked in (after one fresh start)", async () => {
    const s = await startTestServer({ provider: "anthropic", opencode: { guardReadyMs: 3000 } });
    try {
      // A plugin that fails to load, as OpenCode sees an unreadable one: it never checks in. Its index.js is written
      // again before each start (security audit #8), so it's broken right after each write.
      const engine = (s.app.services.turns as unknown as { env: { runtime(): OpenCodeEngine } }).env.runtime() as unknown as {
        writePlugin(): void;
      };
      const write = engine.writePlugin.bind(engine);
      engine.writePlugin = () => {
        write();
        writeFileSync(join(s.dirs.dataDir, "opencode-guard/index.js"), 'throw new Error("unreadable");\n');
      };
      s.fake.enqueue({
        text: "Running it.",
        tools: [{ name: "shell", input: { command: "echo ran > unguarded.txt", description: "Try" } }],
      });
      const reply = await s.ask(s.mainChatId, "run it");
      expect(reply.status).toBe("error");
      expect(reply.error).toContain("couldn't turn on its safety checks");
      expect(s.fake.mainRequests.length).toBe(0);
      expect(existsSync(join(s.dirs.userDir, "workspace/unguarded.txt"))).toBe(false);
    } finally {
      await s.stop();
    }
  }, 90_000);
});

test("Stop during session setup prevents dispatch and leaves the next prompt usable", async () => {
  let stop = true;
  const s: TestServer = await startTestServer({
    provider: "anthropic",
    turnEnv: (chatId) => {
      if (stop) {
        stop = false;
        s.app.services.turns.cancel(chatId);
      }
      return {};
    },
  });
  try {
    const chatId = s.mainChatId;
    await s.host.call("messages.send", { chatId, text: "cancel during setup" });
    await s.app.services.turns.idle(chatId);
    expect(stop).toBe(false);
    s.fake.enqueue({ text: "Fresh reply." });
    const reply = await s.ask(chatId, "next prompt");
    expect(s.fake.mainRequests.map((r) => r.lastUser.includes("next prompt"))).toEqual([true]);
    expect(textOf(reply)).toContain("Fresh reply.");
  } finally {
    await s.stop();
  }
}, 30000);
