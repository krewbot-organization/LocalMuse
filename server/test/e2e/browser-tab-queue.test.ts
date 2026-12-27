// Actions on one page run one at a time: typing goes key by key into whatever has focus, so two typings in the same
// tab at once mixed their letters into one field. Engines run a step's tool calls in parallel (OpenCode does).
import { afterAll, describe, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "../support/harness.ts";

const site = Bun.serve({
  port: 0,
  fetch: () =>
    new Response(
      `<!doctype html><html><head><title>Checkout</title></head><body><h1>Checkout</h1><form>
      <label>Full name <input name="name"></label><label>Delivery address <input name="address"></label>
      </form></body></html>`,
      { headers: { "content-type": "text/html" } },
    ),
});
afterAll(() => site.stop(true));

const NAME = "Ada Quill-Marsh";
const ADDRESS = "27 Linden Row, Flat 3B, Springfield 40213";

for (const engine of ["opencode", "claude"] as const) {
  describe(`one page's actions in turn (${engine})`, () => {
    let t: TestServer;
    afterAll(async () => {
      await t?.stop();
    }, 30_000);

    test("four typings in one step, two tabs: each field holds exactly its text", async () => {
      t = await startTestServer({ allowBrowser: true, ...(engine === "opencode" ? { provider: "anthropic" as const } : {}) });
      const name = (n: string) => (engine === "opencode" ? `krewbot_${n}` : `mcp__krewbot__${n}`);
      const ref = (snap: string, label: string) => new RegExp(`textbox "${label}"[^\\n]*\\[ref=(e\\d+)\\]`).exec(snap)![1]!;
      const tabs: Array<{ id: string; snap: string }> = [];
      const finals: string[] = [];
      t.fake.enqueue(
        { tools: [1, 2].map((n) => ({ name: name("browser_open"), input: { url: `http://127.0.0.1:${site.port}/?tab=${n}` } })) },
        (req) => {
          for (const r of req.toolResults) tabs.push({ id: /Opened browser (b\d+)/.exec(r.text)![1]!, snap: r.text });
          expect(tabs).toHaveLength(2);
          return {
            tools: tabs.flatMap((tab) => [
              { name: name("browser_type"), input: { browser: tab.id, ref: ref(tab.snap, "Full name"), text: NAME } },
              { name: name("browser_type"), input: { browser: tab.id, ref: ref(tab.snap, "Delivery address"), text: ADDRESS } },
            ]),
          };
        },
        () => ({ tools: tabs.map((tab) => ({ name: name("browser_snapshot"), input: { browser: tab.id } })) }),
        (req) => {
          finals.push(...req.toolResults.map((r) => r.text));
          return { text: "Done." };
        },
      );
      await t.ask(t.mainChatId, "fill in both checkouts");
      expect(finals).toHaveLength(2);
      // What each field holds, as the page part of the snapshot shows it.
      const value = (snap: string, label: string) =>
        new RegExp(`^\\s*- textbox "${label}"[^\\n]*\\]: "(.*)"$`, "m").exec(snap.split("The page:").at(-1)!)?.[1];
      for (const snap of finals) expect([value(snap, "Full name"), value(snap, "Delivery address")]).toEqual([NAME, ADDRESS]);
    }, 120_000);
  });
}
