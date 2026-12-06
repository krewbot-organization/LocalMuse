// Opt-in: memory end to end with a real model (design §7), on the free OpenCode models (no key needed).
//   KREWBOT_LIVE_MEMORY=1 bun test test/live/memory-live.test.ts
// One made-up user tells their assistant about themselves; the after-chat pass keeps facts and pages, a new chat
// knows them, memory_search finds them, the nightly pass writes NOW.md, an edit on the card retracts a fact, and
// memory_forget, once approved, takes a person out of memory and its history.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { kvSet } from "../../src/db/database.ts";
import type { Fact } from "../../src/memory/facts.ts";
import { NIGHT_CURSOR } from "../../src/memory/night.ts";
import type { ToolPart } from "../../src/protocol/models.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

const live = process.env.KREWBOT_LIVE_MEMORY === "1" ? test : test.skip;
let t: TestServer;
let memory: string;

beforeAll(async () => {
  if (process.env.KREWBOT_LIVE_MEMORY !== "1") return;
  // The real upstream (no scripted model), set to the free models.
  t = await startTestServer({ liveToken: "unused", configureModel: false });
  await t.host.call("settings.setModel", { provider: "opencode-free" });
  memory = join(t.dirs.userDir, "memory");
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

const read = (name: string) => (existsSync(join(memory, name)) ? readFileSync(join(memory, name), "utf8") : "");
const facts = () => t.app.services.db.query("SELECT * FROM facts ORDER BY at").all() as Fact[];
const log = (label: string, text: string) => console.log(`\n── ${label} ──\n${text}`);
const tools = (m: Parameters<typeof textOf>[0]) => m.parts.filter((p): p is ToolPart => p.type === "tool").map((p) => p.rawName);

live(
  "a real model: facts and pages after a chat, known in a new chat, searched, NOW.md at night, edits retract, forget",
  async () => {
    const { chat } = await t.host.call("chats.create", { title: "About me" });
    const first = await t.ask(
      chat.id,
      "Hi! A few things about me: I'm Sam, I live in Seattle and I'm vegetarian. My sister Giulia is a pediatric nurse in Turin. " +
        "Next Tuesday I'm flying to Lisbon for a robotics conference, back on Friday. Just say OK.",
    );
    expect(first.status).toBe("complete");

    // The after-chat pass (normally 10 quiet minutes after the chat).
    await t.app.services.memoryPass!.run();
    log(
      "facts",
      facts()
        .map((f) => `${f.status} ${f.type} [${f.page}] ${f.text} ← “${f.quote}”`)
        .join("\n"),
    );
    log("USER.md", read("USER.md"));
    log("MEMORY.md", read("MEMORY.md"));
    log("INDEX.md", read("INDEX.md"));
    expect(facts().length).toBeGreaterThan(1);
    expect(facts().every((f) => f.quote && first.parts.length)).toBe(true);
    expect((read("USER.md") + read("MEMORY.md")).toLowerCase()).toContain("vegetarian");
    const giulia = t.app.services.wiki.pages().find((p) => /giulia/i.test(p.title));
    expect(giulia).toBeDefined();
    log(giulia!.page, read(giulia!.page));
    expect(read("INDEX.md")).toContain(`[[${giulia!.slug}]]`);
    expect(read("SOUL.md")).not.toMatch(/giulia|vegetarian/i);

    // A new chat knows it, from the prompt and the page.
    const { chat: other } = await t.host.call("chats.create", { title: "Question" });
    const answer = await t.ask(other.id, "What does my sister do, and where? One sentence.");
    log("new chat", textOf(answer));
    expect(textOf(answer).toLowerCase()).toMatch(/nurse/);

    // memory_search.
    const searched = await t.ask(other.id, "Use the memory_search tool to look up Lisbon, then tell me what it found in one sentence.");
    log("memory_search", `${tools(searched).join(", ")}\n${textOf(searched)}`);
    expect(tools(searched).some((n) => n.endsWith("memory_search"))).toBe(true);

    // The nightly pass: NOW.md gets the trip.
    kvSet(t.app.services.db, NIGHT_CURSOR, "0");
    expect(await t.app.services.nightPass!.run()).toBe(true);
    log("NOW.md", read("NOW.md"));
    expect(read("NOW.md").toLowerCase()).toContain("lisbon");

    // The user takes a line off the card: its fact is retracted.
    const veg = facts().find((f) => /vegetarian/i.test(f.text) && f.status === "active")!;
    const page = veg.page === "USER.md" ? "user" : "memory";
    const text = read(veg.page)
      .split("\n")
      .filter((l) => !l.includes(veg.text))
      .join("\n");
    await t.host.call("memory.set", { page, text });
    expect(t.app.services.facts.get(veg.id)!.status).toBe("retracted");

    // Forget Giulia: a card first, then gone everywhere.
    const asked = await t.ask(other.id, "Please forget everything about Giulia, for good. Use memory_forget.");
    log("forget asked", textOf(asked));
    const card = await until("the forget card", async () =>
      (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.tool === "memory_forget"),
    );
    log("card", card.action);
    await t.host.call("approvals.decide", { id: card.id, decision: "approve" });
    await until("Giulia gone", () => !t.app.services.wiki.pages().some((p) => /giulia/i.test(p.title)), 180_000);
    await t.app.services.turns.idle(other.id);
    const objects = Bun.spawnSync(["git", "--git-dir", join(t.dirs.dataDir, "memory.git"), "cat-file", "--batch-all-objects", "--batch"], {
      cwd: memory,
    }).stdout.toString();
    expect(objects.toLowerCase()).not.toContain("giulia");
    expect(facts().some((f) => /giulia/i.test(f.text + f.quote))).toBe(false);
    log("after forget: MEMORY.md + USER.md + INDEX.md", read("MEMORY.md") + read("USER.md") + read("INDEX.md"));
  },
  900_000,
);
