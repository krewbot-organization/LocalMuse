// Browsing is a worker's job (Muse's way, owner 2026-12-13): a chat's own reply that opens or drives a browser is
// told to start a worker; a worker browses. The other browser tests turn this off (chatsBrowse) to drive the browser
// from a chat as they were written.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { settle, startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ chatsBrowse: false });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
afterEach(() => settle(t), 30_000);
beforeEach(() => {
  t.fake.reset();
  t.fake.fallback = () => ({ text: "Done." });
});

const REFUSED = "browsing is a worker's job";
const open = { name: "mcp__krewbot__browser_open", input: { url: "https://example.com" } };

describe("workers browse", () => {
  test("a chat's own reply is told to start a worker; a worker isn't", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Flights" });
    let chatSaw = "";
    t.fake.enqueue({ tools: [open] }, (req) => {
      chatSaw = req.toolResults.map((r) => r.text).join("\n");
      return { text: "On it." };
    });
    expect(textOf(await t.ask(chat.id, "look on example.com"))).toContain("On it");
    expect(chatSaw).toContain(REFUSED);
    expect(chatSaw).toContain("subagent tool");

    // A worker's call: its own chat, so it may (whatever opening a browser then does on this machine).
    let workerSaw: string | undefined;
    t.fake.enqueue(
      {
        tools: [
          {
            name: "Agent",
            input: { description: "Look", prompt: "Look on example.com", subagent_type: "worker", run_in_background: true },
          },
        ],
      },
      { text: "Started a worker." },
    );
    t.fake.enqueueWorker({ tools: [open] }, (req) => {
      workerSaw = req.toolResults.map((r) => r.text).join("\n");
      return { text: "Report: looked." };
    });
    await t.ask(chat.id, "look again");
    const end = Date.now() + 30_000;
    while (workerSaw === undefined && Date.now() < end) await Bun.sleep(50);
    expect(workerSaw).toBeDefined();
    expect(workerSaw).not.toContain(REFUSED);
  }, 90_000);
});
