// The after-chat memory pass and the nightly tidy answer with JSON: their calls carry no tools, on every engine. Offered,
// the tool definitions were most of each call (about 22K tokens a pass), read in full by a model on a Mac.
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { kvSet } from "../../src/db/database.ts";
import { NIGHT_CURSOR } from "../../src/memory/night.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

// Claude Code's own placeholder ("never call this tool") comes with any run that has no built-in tools.
const toolNames = (req: { body: { tools?: Array<{ name: string }> } }) =>
  (req.body.tools ?? []).map((x) => x.name).filter((n) => n !== "DeferredToolPlaceholder");

const servers: TestServer[] = [];
afterAll(async () => {
  for (const s of servers) await s.stop();
}, 60_000);

for (const engine of ["claude", "opencode"] as const) {
  describe(`memory passes, ${engine}`, () => {
    test("the after-chat pass and the nightly tidy carry no tools, and the pass still keeps what the user said", async () => {
      const t = await startTestServer({ memoryQuietMs: 200, ...(engine === "opencode" ? { provider: "anthropic" } : {}) });
      servers.push(t);
      const memory = join(t.dirs.userDir, "memory");
      const read = (name: string) => (existsSync(join(memory, name)) ? readFileSync(join(memory, name), "utf8") : "");
      const { chat } = await t.host.call("chats.create", { title: "Family" });
      t.fake.enqueue({ text: "Nice." });
      const said = "I'm vegetarian.";
      t.fake.remembering = (req) => {
        const id = /id="?([\w-]+)"?[^\n]*\n[^\n]*I'm vegetarian/.exec(req.lastUser)?.[1] ?? "";
        return {
          text: JSON.stringify([
            { type: "preference", confidence: "high", text: "Vegetarian", page: "USER.md", quote: said, message_id: id },
          ]),
        };
      };
      // The chat itself still has its tools.
      await t.ask(chat.id, said);
      expect(toolNames(t.fake.mainRequests[0]!).length).toBeGreaterThan(10);

      await until("the memory pass", () => t.fake.rememberingRequests[0]);
      expect(toolNames(t.fake.rememberingRequests[0]!)).toEqual([]);
      await until("the fact on USER.md", () => read("USER.md").includes("- Vegetarian"));

      kvSet(t.app.services.db, NIGHT_CURSOR, "0");
      await t.app.services.nightPass!.run();
      expect(t.fake.tidyingRequests).toHaveLength(1);
      expect(toolNames(t.fake.tidyingRequests[0]!)).toEqual([]);
    }, 120_000);
  });
}
