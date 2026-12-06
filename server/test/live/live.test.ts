// Opt-in: runs against the real Anthropic API with a real subscription token.
//   KREWBOT_LIVE_TOKEN_FILE=/path/to/token bun test test/live
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { ToolPart } from "../../src/protocol/models.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const tokenFile = process.env.KREWBOT_LIVE_TOKEN_FILE;
const live = tokenFile ? test : test.skip;
let t: TestServer;

beforeAll(async () => {
  if (tokenFile) t = await startTestServer({ liveToken: readFileSync(tokenFile, "utf8").trim() });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

live(
  "a real model answers, uses a tool in the sandboxed workspace and searches chats",
  async () => {
    const first = await t.ask(t.mainChatId, "Remember this code word: heliotrope. Reply with just OK.");
    expect(first.status).toBe("complete");

    const reply = await t.ask(
      t.mainChatId,
      "Do two things: 1) use the shell to create a file named live.txt in your working folder containing the word done; 2) use the search_chats tool to find the code word I gave you earlier. Then tell me the code word.",
    );
    expect(reply.status).toBe("complete");
    const tools = reply.parts.filter((p): p is ToolPart => p.type === "tool");
    expect(tools.some((p) => p.rawName === "mcp__krewbot__search_chats" && p.status === "done")).toBe(true);
    expect(readFileSync(join(t.dirs.userDir, "workspace/live.txt"), "utf8")).toContain("done");
    expect(textOf(reply).toLowerCase()).toContain("heliotrope");
    expect((await t.host.call("server.info", {})).model.status).toBe("ok");
  },
  240_000,
);
