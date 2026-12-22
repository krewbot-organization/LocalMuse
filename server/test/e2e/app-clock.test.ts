import { afterAll, describe, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "../support/harness.ts";

// AppOptions.clock: what the agent is told the time is, when messages were sent and when a chat was last used all come
// from it. The app itself passes none, so all of it is the real time.
const servers: TestServer[] = [];
afterAll(async () => {
  for (const t of servers) await t.stop();
});

const turn = async (t: TestServer, chatId: string) => {
  t.fake.enqueue({ text: "Noted.", usage: { input_tokens: 500, output_tokens: 20 } });
  await t.ask(chatId, "The plumber comes on Friday.");
  const sent = t.app.services.chats.listMessages(chatId).messages;
  return {
    prompt: t.fake.mainRequests.at(-1)!.lastUser,
    sent: sent.map((m) => m.createdAt),
    context: t.app.services.usage.context(chatId)!,
  };
};

describe("the app's clock", () => {
  test("without one, everything is on the real time", async () => {
    const t = await startTestServer({});
    servers.push(t);
    const { chat } = await t.host.call("chats.create", { title: "House" });
    const before = Date.now();
    const { prompt, sent, context } = await turn(t, chat.id);
    const after = Date.now();
    expect(prompt).toContain(String(new Date(after).getUTCFullYear()));
    for (const at of sent) expect(at >= before - 1000 && at <= after).toBe(true);
    expect(context.updatedAt >= before && context.updatedAt <= after).toBe(true);
  }, 60_000);

  test("with one, the agent's time, the messages' times and the chat's last use follow it", async () => {
    let now = Date.UTC(2031, 2, 14, 9, 0);
    const t = await startTestServer({ clock: () => now });
    servers.push(t);
    const { chat } = await t.host.call("chats.create", { title: "House" });
    const { prompt, sent, context } = await turn(t, chat.id);
    expect(prompt).toMatch(/Current time: [A-Za-z]+, March 14, 2031/);
    expect(sent.length).toBeGreaterThan(0);
    for (const at of sent) expect(at).toBe(now);
    expect(context.updatedAt).toBe(now);
    // Two hours on: the next turn is told so, and its messages carry it.
    now += 2 * 3_600_000;
    const next = await turn(t, chat.id);
    expect(next.sent.at(-1)).toBe(now);
    expect(next.context.updatedAt).toBe(now);
    expect(next.prompt).toMatch(/March 14, 2031(,| at) 11:00/);
  }, 60_000);
});

// OpenCode writes its machine's date into its own lines ("Today's date: …", and a notice when the date changes). On a
// clock of the app's own they show that clock's date, in the person's time zone; without one, OpenCode's own.
describe("the date OpenCode shows", () => {
  const system = (t: TestServer) => JSON.stringify(t.fake.mainRequests.at(-1)!.body.system ?? "");

  test("with a clock, the clock's date", async () => {
    const now = Date.UTC(2031, 2, 14, 9, 0);
    const t = await startTestServer({ provider: "anthropic", clock: () => now, stableContext: false });
    servers.push(t);
    t.fake.enqueue({ text: "Noted." });
    await t.ask(t.mainChatId, "What day is it?");
    expect(system(t)).toContain("Today's date: Fri Mar 14 2031");
  }, 60_000);

  test("without one, the machine's", async () => {
    const t = await startTestServer({ provider: "anthropic", stableContext: false });
    servers.push(t);
    t.fake.enqueue({ text: "Noted." });
    await t.ask(t.mainChatId, "What day is it?");
    expect(system(t)).toContain(`Today's date: ${new Date().toDateString()}`);
  }, 60_000);
});

// The plugin's side, without OpenCode: its date lines take the clock's date. A notice that the date changed keeps the
// date it first showed, as OpenCode keeps each notice as written, so the history doesn't change from one request to the next.
test("the plugin: the system's date is today's; a date notice keeps the day it first showed", async () => {
  const { GUARD_PLUGIN_SOURCE } = await import("../../src/runtime/opencode/guard-plugin.ts");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const file = join(mkdtempSync(join(tmpdir(), "krewbot-plugin-")), "index.js");
  writeFileSync(file, GUARD_PLUGIN_SOURCE);
  const saved = { fetch: globalThis.fetch, bridge: process.env.KREWBOT_BRIDGE };
  let today = "Thu Dec 10 2026";
  globalThis.fetch = (async () => Response.json({ today })) as unknown as typeof fetch;
  process.env.KREWBOT_BRIDGE = "http://bridge.invalid";
  const hooks = new Map<string, (e: unknown) => Promise<void>>();
  const hook = async (name: string, fn: (e: unknown) => Promise<void>) => void hooks.set(name, fn);
  const notice = "<system-update>\nToday's date is now: Tue Dec 22 2026\n</system-update>";
  const event = () => ({
    sessionID: "s",
    system: [
      { type: "text", text: "agent" },
      { type: "text", text: "Today's date: Tue Dec 22 2026\n" },
    ],
    messages: [{ role: "user", content: [{ type: "text", text: notice }] }],
    tools: {},
  });
  try {
    const { default: plugin } = await import(`${file}?${Date.now()}`);
    await plugin.setup({ model: { transform: async () => {} }, tool: { hook }, shell: { hook }, session: { hook } });
    const first = event();
    await hooks.get("context")!(first);
    expect(first.system[1]!.text).toContain("Today's date: Thu Dec 10 2026");
    expect(first.messages[0]!.content[0]!.text).toContain("Today's date is now: Thu Dec 10 2026");
    today = "Fri Dec 11 2026";
    const next = event();
    await hooks.get("context")!(next);
    expect(next.system[1]!.text).toContain("Today's date: Fri Dec 11 2026");
    expect(next.messages[0]!.content[0]!.text).toContain("Today's date is now: Thu Dec 10 2026");
  } finally {
    globalThis.fetch = saved.fetch;
    process.env.KREWBOT_BRIDGE = saved.bridge;
  }
});
