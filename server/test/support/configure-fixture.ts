// The server the configure-*.test.ts files share the setup of (design §17, decisions of 2026-11-08): a real
// server with a passcode, an iPhone paired with it, and setup finished. The tests were one file; they're split
// so the parallel run (`bun test --parallel`) spreads them over workers, and each file starts its own server.
// `t` and `phone` are live bindings: they're set once the file's beforeAll has run.
import { afterAll, beforeAll } from "bun:test";
import { decodePairingLink, pairDevice, type LocalMuseClient } from "../../src/client/client.ts";
import type { Message } from "../../src/protocol/models.ts";
import { startTestServer, textOf, type TestServer } from "./harness.ts";

export const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });
export const lastResult = (req: { toolResults: Array<{ text: string }> }) => req.toolResults.at(-1)!.text;

export let t: TestServer;
export let phone: LocalMuseClient;

/** Starts the file's server before its tests and stops it after them. */
export function useConfigureServer(): void {
  beforeAll(async () => {
    t = await startTestServer({});
    await t.host.call("passcode.set", { code: "2468" });
    const { link } = await t.host.call("pairing.create", { passcode: "2468" });
    phone = await t.connect(t.baseUrl, (await pairDevice(t.baseUrl, decodePairingLink(link).code, "Test iPhone", "iphone")).token);
    // Set up: notices about the host's own critical changes start after the first run.
    t.app.services.settings.finishSetup();
  }, 30_000);
  afterAll(async () => {
    await t?.stop();
  }, 30_000);
}

/** The agent calls one tool; its reply is the tool's result. */
export async function agentCalls(name: string, input: Record<string, unknown>): Promise<string> {
  t.fake.enqueue({ tools: [tool(name, input)] }, (req) => ({ text: lastResult(req) }));
  return textOf(await t.ask(t.mainChatId, `please ${name}`));
}

export const mainMessages = async () => (await t.host.call("messages.list", { chatId: t.mainChatId, limit: 200 })).messages;
export const lastCard = async (kind: string) =>
  (await mainMessages()).filter((m) => m.parts.some((p) => p.type === "card" && p.card === kind)).at(-1)!;
export const cardOf = (m: Message) => m.parts.find((p) => p.type === "card") as Extract<Message["parts"][number], { type: "card" }>;
