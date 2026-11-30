// Opt-in (design §15, build order before Composio): does OpenCode's free GLM Flash find a tool behind
// find_tools and call it? A real fake app with 62 tools, the real server and OpenCode, the real model.
//   KREWBOT_LIVE_FREE=1 bun test ./test/live/find-tools-free.test.ts
import { afterAll, beforeAll, expect, test } from "bun:test";
import type { ToolPart } from "../../src/protocol/models.ts";
import { startFakeConnector, type FakeConnector } from "../support/fake-connector.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const live = process.env.KREWBOT_LIVE_FREE ? test : test.skip;
const RUNS = Number(process.env.KREWBOT_LIVE_RUNS ?? 5);
let t: TestServer;
let bulky: FakeConnector;

beforeAll(async () => {
  if (!process.env.KREWBOT_LIVE_FREE) return;
  t = await startTestServer();
  await t.host.call("settings.setModel", { provider: "opencode-free" });
  bulky = startFakeConnector({ auth: false, bulk: 60 });
  const { connector } = await t.host.call("connectors.add", { url: bulky.url, name: "Billing" });
  await t.host.call("connectors.setPermission", { id: connector.id, tool: "send_invoice", permission: "allow" });
}, 60_000);
afterAll(async () => {
  await t?.stop();
  bulky?.stop();
}, 30_000);

live(
  `GLM Flash finds send_invoice with find_tools and calls it (${RUNS} fresh chats)`,
  async () => {
    const results: string[] = [];
    for (let i = 0; i < RUNS; i++) {
      const before = bulky.calls.length;
      const chat = (await t.host.call("chats.create", { title: `Invoice ${i}` })).chat.id;
      const reply = await t.ask(chat, `Send ACME an invoice for ${100 + i} dollars using the Billing app.`);
      const tools = reply.parts.filter((p): p is ToolPart => p.type === "tool").map((p) => p.rawName ?? p.name);
      const call = bulky.calls.slice(before).find((c) => c.tool === "send_invoice");
      const ok = !!call && Number((call.args as { amount?: unknown }).amount) === 100 + i;
      results.push(`${ok ? "OK  " : "FAIL"} tools=${tools.join(",")} reply=${textOf(reply).slice(0, 120).replace(/\n/g, " ")}`);
    }
    console.log(results.join("\n"));
    const passed = results.filter((r) => r.startsWith("OK")).length;
    expect(passed).toBeGreaterThanOrEqual(RUNS - 1);
  },
  RUNS * 180_000,
);
