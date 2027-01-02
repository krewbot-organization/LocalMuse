// Run on this Mac at a small context (32K, an 8 GB Mac's): OpenCode is told the real window and keeps a reply and a
// margin free (models.ts localCompactionBuffer). A new chat isn't summarized before its first call; a long chat whose
// text counts more tokens than OpenCode's characters / 4 (Chinese, code, tables) always gets its answers. The fake
// llama-server counts tokens closer to a real tokenizer and refuses a prompt that doesn't fit, as llama-server does.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const weights = randomBytes(256 * 1024);
const sha = createHash("sha256").update(weights).digest("hex");
const files = Bun.serve({ port: 0, fetch: () => new Response(weights) });

const WORDS = "the meeting moved to thursday afternoon so please bring the budget notes and the updated timeline".split(" ");
const english = (n: number, seed: number) =>
  Array.from({ length: Math.ceil(n / 6) }, (_, i) => WORDS[(i * 5 + seed) % WORDS.length])
    .join(" ")
    .slice(0, n);
const chinese = (n: number) => "我们明天下午三点在会议室讨论预算和时间表。".repeat(Math.ceil(n / 20)).slice(0, n);
const code = (lines: number) =>
  Array.from({ length: lines }, (_, i) => `function add${i}(a, b) { return a + b * ${i}; } // ${i % 7}`).join("\n");
const table = (rows: number) =>
  [
    "| # | item | price | state |",
    "|---|---|---|---|",
    ...Array.from({ length: rows }, (_, i) => `| ${i} | item-${i} | ${i * 3}.50 | ok |`),
  ].join("\n");

/** The least a new chat's start must leave for the conversation at 32K (the start grows with features: raise with care). */
const START_ROOM = 8000;

type Entry = { body?: { messages: Array<{ content: unknown }> }; exceeded?: unknown; full?: unknown; promptTokens?: number };
const LEFT_OUT = "were too long to include here and were left out";
const isSummary = (e: Entry) =>
  /summarize the conversation|Update the existing checkpoint/.test(JSON.stringify(e.body?.messages.at(-1)?.content ?? ""));

for (const stable of [true, false]) {
  describe(`Run on this Mac at 32K, ${stable ? "with" : "without"} the stable context`, () => {
    let s: TestServer;
    let home: string;
    const models = () => join(s.dirs.dataDir, "models");
    const entries = (): Entry[] =>
      existsSync(join(models(), "fake-llama.jsonl"))
        ? readFileSync(join(models(), "fake-llama.jsonl"), "utf8")
            .trim()
            .split("\n")
            .map((l) => JSON.parse(l))
        : [];
    const ready = async () => {
      for (const end = Date.now() + 30_000; (await s.host.call("server.info", {})).localModel!.state !== "ready"; await Bun.sleep(100))
        if (Date.now() > end) throw new Error("the model never got ready");
    };

    beforeAll(async () => {
      process.env.KREWBOT_LOCAL_MODEL_URL = `http://127.0.0.1:${files.port}/models/tiny.gguf`;
      process.env.KREWBOT_LOCAL_MODEL_SHA256 = sha;
      process.env.KREWBOT_LOCAL_MODEL_SIZE = String(weights.length);
      home = mkdtempSync(join(tmpdir(), "krewbot-small-"));
      mkdirSync(join(home, "Library/Application Support/KrewBot"), { recursive: true });
      writeFileSync(join(home, "Library/Application Support/KrewBot/settings.json"), JSON.stringify({ model: { stableContext: stable } }));
      s = await startTestServer({
        // The fake is a Bun script. It cannot run as the packaged native model executable on a Mac.
        sandbox: false,
        home,
        configureModel: false,
        localModel: {
          hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * 2 ** 30 },
          binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
          disk: () => ({ free: 100e9, total: 1000e9 }),
        },
      });
      await s.host.call("settings.setModel", { provider: "mac-local" });
      await ready();
      await s.host.call("localModel.setContext", { tokens: 32_768 });
      await ready();
      writeFileSync(join(models(), "real-tokens"), "");
    }, 90_000);
    afterAll(async () => {
      await s?.stop();
      rmSync(home, { recursive: true, force: true });
    }, 30_000);

    test("a new chat's first call is its message, not a summary", async () => {
      const { chat } = await s.host.call("chats.create", { title: "Hello" });
      const from = entries().length;
      expect(textOf(await s.ask(chat.id, "hello"))).toBe("Hello from the Mac.");
      const calls = entries()
        .slice(from)
        .filter((e) => e.body);
      expect(calls.length).toBeGreaterThan(0);
      expect(calls.some(isSummary)).toBe(false);
      expect(entries().some((e) => e.exceeded)).toBe(false);
      // What a new chat's start leaves of the window for the conversation, after a reply's room (counted as the fake
      // counts, near a real tokenizer). Features add to the start; an 8 GB Mac has only this window.
      const start = entries()
        .slice(from)
        .find((e) => e.promptTokens)!.promptTokens!;
      const left = 32_768 - start - 4096;
      console.log(`32K, ${stable ? "stable" : "plain"} context: the start is ${start} tokens, ${left} left for the conversation`);
      expect(left).toBeGreaterThan(START_ROOM);
    }, 60_000);

    // Large pastes stand in for large tool results: OpenCode counts both the same, characters / 4 since the last reply.
    const long = async (title: string, texts: string[]) => {
      const { chat } = await s.host.call("chats.create", { title });
      const from = entries().length;
      for (const text of texts) {
        const reply = await s.ask(chat.id, `Please look at this:\n\n${text}`);
        expect(reply.status).toBe("complete");
        expect(textOf(reply)).toContain("Hello from the Mac.");
      }
      const seen = entries().slice(from);
      return {
        summaries: seen.filter((e) => e.body && isSummary(e)).length,
        refused: seen.filter((e) => e.exceeded).length,
        cramped: seen.filter((e) => e.full).length,
        // Summary requests with older messages left out to fit the window.
        fitted: seen.filter((e) => e.body && isSummary(e) && JSON.stringify(e.body.messages).includes(LEFT_OUT)).length,
      };
    };

    test("a long chat in English: summarized on the way, each summary with room to write, nothing refused", async () => {
      const r = await long(
        "English",
        Array.from({ length: 7 }, (_, i) => english(14_000, i)),
      );
      expect(r.summaries).toBeGreaterThan(0);
      expect([r.refused, r.cramped]).toEqual([0, 0]);
      // An ordinary chat's summary requests are sent as OpenCode asked: nothing left out.
      expect(r.fitted).toBe(0);
    }, 240_000);

    test("a long chat of text that counts more than characters / 4 (Chinese, code, tables) always gets its answers", async () => {
      const r = await long("Dense", [chinese(6000), code(260), table(320), chinese(7000), code(260), chinese(6000)]);
      expect(r.summaries).toBeGreaterThan(0);
      // Seen: a summary request over the window was refused, or left its summary no room and was asked again. Now the
      // oldest messages after the previous summary are left out until it fits with a reply's room.
      expect(r.fitted).toBeGreaterThan(0);
      expect([r.refused, r.cramped]).toEqual([0, 0]);
    }, 240_000);

    // A summary that fails twice (the engine's, mid-chat: the window is full) is replaced by KrewBot's checkpoint of the
    // latest turns; the turn goes on from it. Seen: after a retry the model server refused (too long for the window), no
    // request followed and the chat hung: the refusal, left unread, held the model's slot.
    test("a summary that fails twice mid-chat: the checkpoint takes its place and the chat gets its answers", async () => {
      for (const f of ["summary-overflow", "summary-retry-exceeds"]) writeFileSync(join(models(), f), "");
      try {
        const r = await long("Fails twice", [chinese(6000), code(260), table(320), chinese(7000)]);
        expect(r.summaries).toBeGreaterThan(0);
        // The retry was refused, and the chat still got its answers (above).
        expect(r.refused).toBeGreaterThan(0);
      } finally {
        for (const f of ["summary-overflow", "summary-retry-exceeds"]) rmSync(join(models(), f), { force: true });
      }
    }, 240_000);

    // The start grows (a feature's words, a longer memory) by a little or a lot: a chat near the window's edge still
    // gets its answers. Seen: about 50 more tokens at the start left a summary no room to write, and the turn failed.
    for (const grow of [100, 500]) {
      test(`the start ${grow} tokens longer: a dense chat still gets its answers`, async () => {
        const user = join(s.dirs.userDir, "memory", "USER.md");
        const before = existsSync(user) ? readFileSync(user, "utf8") : "";
        writeFileSync(user, `${before}\n- Notes: ${english(grow * 4, grow)}\n`);
        try {
          await long(`Dense +${grow}`, [chinese(6000), code(260), table(320), chinese(7000), code(260), chinese(6000)]);
        } finally {
          writeFileSync(user, before);
        }
      }, 240_000);
    }
  });
}
