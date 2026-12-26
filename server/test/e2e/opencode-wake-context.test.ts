// A worker's result waking its idle chat: OpenCode starts the chat's session by itself, and that run is a KrewBot turn
// like the chat's others: its requests carry the chat's instructions and the same tools (with the stable context on
// and off), so the start is the one the chat's turns share.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { AGENT_SYSTEM } from "../../src/runtime/opencode/opencode-engine.ts";
import type { MainRequest } from "../../src/runtime/scripted-model.ts";
import { settle, startTestServer, textOf, type TestServer } from "../support/harness.ts";

const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 30_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
};
const toolsOf = (r: MainRequest) => ((r.body.tools ?? []) as Array<{ name: string }>).map((x) => x.name).sort();

for (const stableContext of [true, false]) {
  describe(`a worker's result waking an idle chat (stable context ${stableContext ? "on" : "off"})`, () => {
    let t: TestServer;
    beforeAll(async () => {
      t = await startTestServer({ provider: "anthropic", keepOpenMs: 1_000, stableContext });
    }, 30_000);
    afterAll(async () => {
      await t?.stop();
    }, 30_000);
    afterEach(() => settle(t), 30_000);
    beforeEach(() => {
      t.fake.reset();
      t.fake.fallback = () => ({ text: "Done." });
    });

    test("its requests have the chat's instructions and tools, as the chat's next turn does", async () => {
      const { chat } = await t.host.call("chats.create", { title: "Trip" });
      const wake: MainRequest[] = [];
      let next: MainRequest | undefined;
      t.fake.enqueue(
        {
          tools: [
            { name: "subagent", input: { description: "Compare flights", prompt: "Find the cheapest flight to Lisbon.", agent: "worker" } },
          ],
        },
        { text: "I've started a worker." },
      );
      t.fake.enqueueWorker({ text: "Found: 89 euros.", chunkDelayMs: 300 });
      // Two steps: its first request (OpenCode's own start) and one after a tool call (the runner's turn by then).
      t.fake.enqueue(
        (req) => (wake.push(req), { tools: [{ name: "krewbot_status", input: {} }] }),
        (req) => (wake.push(req), { text: "The worker is back: 89 euros." }),
      );
      await t.ask(chat.id, "find me a flight to Lisbon");
      await until("the wake reply", async () => {
        const last = (await t.host.call("messages.list", { chatId: chat.id, limit: 50 })).messages.at(-1)!;
        return last.status === "complete" && textOf(last).includes("The worker is back");
      });
      t.fake.enqueue((req) => ((next = req), { text: "Fine." }));
      await t.ask(chat.id, "thanks");

      expect(wake).toHaveLength(2);
      for (const req of wake) {
        // Not OpenCode's stand-in alone: the chat's own instructions, the same as its next turn's.
        expect(JSON.stringify(req.body.system)).not.toContain(AGENT_SYSTEM);
        expect(req.body.system).toEqual(next!.body.system);
        // The same tools: the builtins and starting a worker, and nothing a turn of the chat has switched off.
        expect(toolsOf(req)).toEqual(toolsOf(next!));
        expect(toolsOf(req)).toContain("subagent");
      }
    }, 120_000);
  });
}
