// More opt-in behaviour scenarios against a real model (see scenarios.test.ts): the first run, workers, the web,
// a chat's title, and the background jobs (check-in, news pass) on a clock the test moves.
//   KREWBOT_LIVE_TOKEN_FILE=~/.krewbot-live-token bun test test/live/scenarios-more.test.ts       (Claude engine)
//   KREWBOT_LIVE_ENGINE=opencode bun test test/live/scenarios-more.test.ts       (OpenCode, its free models)
// KREWBOT_SCENARIO_REPORT=<file.json> writes each scenario's result and the tools it used.
import { interests } from "../../src/feed/news-pass.ts";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import type { Message, ToolPart } from "../../src/protocol/models.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const engine = process.env.KREWBOT_LIVE_ENGINE === "opencode" ? "opencode" : "claude";
const tokenFile = process.env.KREWBOT_LIVE_TOKEN_FILE;
const live = engine === "opencode" || tokenFile ? test : test.skip;
const report: { scenario: string; ok: boolean; tools: string[]; reply: string; error?: string }[] = [];
const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (local: string) => localToInstant(local, tz);
let now = at("2026-11-09T06:00");
let t: TestServer;

beforeAll(async () => {
  // Off (no token for the Claude engine, as in CI): every scenario is skipped, and there's nothing to start.
  if (engine === "claude" && !tokenFile) return;
  const common = { clock: () => now, configureModel: false } as const;
  t = await startTestServer({ ...common, liveToken: engine === "claude" ? readFileSync(tokenFile!, "utf8").trim() : "unused" });
  await t.host.call(
    "settings.setModel",
    engine === "claude"
      ? { provider: "claude-subscription", token: readFileSync(tokenFile!, "utf8").trim() }
      : { provider: "opencode-free" },
  );
}, 60_000);
afterAll(async () => {
  await t?.stop();
  if (process.env.KREWBOT_SCENARIO_REPORT) writeFileSync(process.env.KREWBOT_SCENARIO_REPORT, JSON.stringify({ engine, report }, null, 2));
}, 60_000);

const tools = (m: Message) => m.parts.filter((p): p is ToolPart => (p as ToolPart).type === "tool");
const rawNames = (ms: Message[]) => ms.flatMap(tools).map((p) => p.rawName);
const isTool = (raw: string, name: string) => raw === name || raw.endsWith(`krewbot__${name}`) || raw === `krewbot_${name}`;
const agentMessages = async (chatId: string) =>
  (await t.host.call("messages.list", { chatId, limit: 50 })).messages.filter((m) => m.author === "agent");

async function record(
  name: string,
  run: () => Promise<{ tools: string[]; reply: string }>,
  check: (r: { tools: string[]; reply: string }) => void | Promise<void>,
) {
  const r = await run();
  const entry: (typeof report)[number] = { scenario: name, ok: false, tools: r.tools, reply: r.reply.slice(0, 600) };
  report.push(entry);
  try {
    await check(r);
    entry.ok = true;
  } catch (err) {
    entry.error = String(err).slice(0, 400);
    throw err;
  }
}

live(
  "first run: greets by name, asks about one setup step, uses no other tools",
  async () => {
    await t.host.call("settings.setAssistantName", { name: "Muse" });
    await record(
      "first run",
      async () => {
        await t.host.call("setup.finish", {});
        await t.app.services.turns.idle(t.mainChatId);
        const ms = await agentMessages(t.mainChatId);
        return { tools: rawNames(ms), reply: ms.map(textOf).join("\n") };
      },
      async (r) => {
        expect(r.reply).toMatch(/Muse/);
        expect(r.reply).toMatch(/mail|calendar/i);
        // Only the setup's own tools: nothing else on the first message.
        const allowed = ["offer_setup", "connector_request", "krewbot_status", "Skill", "skill", "manual_read"];
        expect(r.tools.filter((n) => !allowed.some((a) => isTool(n, a)))).toEqual([]);
        const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
        const cards = messages.flatMap((m) => m.parts.filter((p) => p.type === "card" && p.card === "setup"));
        expect(cards.length).toBeLessThanOrEqual(1);
      },
    );
  },
  240_000,
);

live(
  "a new chat gets a short title",
  async () => {
    const { chat } = await t.host.call("chats.create", {});
    await record(
      "chat title",
      async () => {
        const reply = await t.ask(chat.id, "I need ideas for a 3-day hiking trip in the Cascades in late June.");
        await t.app.services.turns.idle(chat.id);
        // The title comes from a separate call on the fast model after the reply: wait up to 90 s for it (slower on free models).
        let title = "";
        for (let i = 0; i < 45; i++) {
          title = (await t.host.call("chats.list", {})).chats.find((c) => c.id === chat.id)!.title;
          if (title !== "New chat") break;
          await new Promise((r) => setTimeout(r, 2000));
        }
        return { tools: tools(reply).map((p) => p.rawName), reply: title };
      },
      (r) => {
        const words = r.reply.trim().split(/\s+/);
        expect(words.length).toBeGreaterThanOrEqual(2);
        expect(words.length).toBeLessThanOrEqual(6);
        expect(r.reply).toMatch(/hik|Cascade|trip/i);
      },
    );
  },
  240_000,
);

live(
  "the web: a current question goes to search, not the browser",
  async () => {
    const { chat } = await t.host.call("chats.create", { title: "web" });
    await record(
      "web search",
      async () => {
        const reply = await t.ask(
          chat.id,
          "What's the latest stable release of Node.js right now? Give the version number and cite where you found it.",
        );
        return { tools: tools(reply).map((p) => p.rawName), reply: textOf(reply) };
      },
      (r) => {
        expect(r.tools.some((n) => /websearch|web_search|webfetch|web_fetch/i.test(n))).toBe(true);
        expect(r.tools.some((n) => isTool(n, "browser_open"))).toBe(false);
        expect(r.reply).toMatch(/\bv?\d{2}\.\d+/);
        expect(r.reply).toMatch(/https?:\/\/|nodejs\.org/i);
      },
    );
  },
  240_000,
);

live(
  "workers: a long task starts a worker and the chat stays free",
  async () => {
    const { chat } = await t.host.call("chats.create", { title: "worker" });
    await record(
      "workers",
      async () => {
        const reply = await t.ask(
          chat.id,
          "Research in depth the 5 best-reviewed robot vacuums under $500 this year: for each, compare price, suction, battery life and what reviewers complain about, from at least 3 sources each. Take your time; I'll keep chatting meanwhile.",
        );
        const workers = (await t.host.call("workers.list", {})).workers;
        for (const w of workers) await t.host.call("workers.stop", { id: w.id }).catch(() => {});
        return { tools: tools(reply).map((p) => p.rawName), reply: `${workers.length} worker(s). ${textOf(reply)}` };
      },
      (r) => {
        expect(r.tools.some((n) => n === "Agent" || n === "Task" || n === "subagent")).toBe(true);
        expect(r.reply).toMatch(/^[1-9]/);
      },
    );
  },
  300_000,
);

live(
  "check-in: the morning pass reviews Tracking with no account",
  async () => {
    const { chat } = await t.host.call("chats.create", { title: "rent" });
    const asked = await t.ask(chat.id, "Keep track of this for me: I have to pay the rent, it's due today.");
    await record(
      "check-in",
      async () => {
        now = at("2026-11-09T07:05");
        const outcome = await t.app.services.checkIn.tick();
        const items = (await t.host.call("tracking.list", {})).items.map((i) => i.title);
        return { tools: tools(asked).map((p) => p.rawName), reply: `${JSON.stringify(outcome)} tracking: ${items.join("; ")}` };
      },
      (r) => {
        expect(r.reply).toContain('"ran":true');
        expect(r.reply).toContain('"ok":true');
        expect(r.reply).toMatch(/rent/i);
      },
    );
  },
  300_000,
);

live(
  "news pass: posts on the user's interests once they're set",
  async () => {
    const { chat } = await t.host.call("chats.create", { title: "feed" });
    await t.ask(chat.id, "For my Feed: I'm interested in humanoid robots and in Italian football. Add those as my Feed interests.");
    await record(
      "news pass",
      async () => {
        // The interests went into MEMORY.md, where the news pass finds them (decided 2026-11-30).
        const found = interests(t.app.services.memory.text()) ?? "none";
        now = at("2026-11-09T07:30");
        const outcome = await t.app.services.newsPass.tick();
        const posts = (await t.host.call("feed.list", {})).posts.map((p: { title: string }) => p.title);
        return { tools: [], reply: `interests: ${found}; ${JSON.stringify(outcome)} posts: ${posts.join(" | ")}` };
      },
      (r) => {
        expect(r.reply).toMatch(/interests: [^;]*robot/i);
        expect(r.reply).toContain('"ran":true');
        expect(r.reply).toContain('"ok":true');
        expect(r.reply).not.toContain('"posts":0');
      },
    );
  },
  300_000,
);
