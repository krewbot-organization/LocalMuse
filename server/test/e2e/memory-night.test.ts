// Memory the Muse way, steps 2 and 3 (design §7, decided 2026-12-02): the nightly pass rewrites NOW.md, condenses
// pages over their size, refreshes a page's line 1 and expires dated facts, never losing a line the user wrote;
// memory_search finds facts with their lineage; memory_forget, on the user's approval, takes a subject out of the
// pages, the facts, chat search and every old version in the memory's history.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kvGet, kvSet } from "../../src/db/database.ts";
import { PASS_CURSOR } from "../../src/memory/pass.ts";
import type { Fact } from "../../src/memory/facts.ts";
import { NIGHT_CURSOR, NightPass } from "../../src/memory/night.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
let memory: string;
beforeAll(async () => {
  t = await startTestServer();
  memory = join(t.dirs.userDir, "memory");
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

const read = (name: string) => (existsSync(join(memory, name)) ? readFileSync(join(memory, name), "utf8") : "");
const facts = () => t.app.services.db.query("SELECT * FROM facts ORDER BY at, id").all() as Fact[];
const git = (...args: string[]) =>
  Bun.spawnSync(["git", "--git-dir", join(t.dirs.dataDir, "memory.git"), ...args], { cwd: memory }).stdout.toString();
/** A page written the way a reply writes it (the agent's commit), its bullets recorded as facts. */
const agentWrites = async (page: string, text: string) => {
  writeFileSync(join(memory, page), text);
  const hash = await t.app.services.wiki.commitIfChanged('Reply in "Test"');
  if (hash) t.app.services.facts.track(page, await t.app.services.wiki.pageChange(hash, page));
};
const night = () => {
  kvSet(t.app.services.db, NIGHT_CURSOR, "0");
  return t.app.services.nightPass!.run();
};

describe("the nightly pass", () => {
  test("rewrites NOW.md, condenses a page over its size and keeps the user's lines; a change that drops one is refused", async () => {
    const long = Array.from(
      { length: 40 },
      (_, i) => `- Fact number ${i} about the user's work, said at length so the page grows past its cap ${"x".repeat(150)}`,
    );
    await agentWrites("MEMORY.md", `# MEMORY.md\n\n${long.join("\n")}\n\n## Feed\n- Climbing\n`);
    // The user adds a line on the card: that line is theirs.
    await t.host.call("memory.set", { page: "memory", text: read("MEMORY.md").replace("## Feed", "- My own note, keep it\n\n## Feed") });
    await t.host.call("memory.set", { page: "now", text: "# NOW.md\n\n- The user's own: renew the passport\n" });

    const condensed = "# MEMORY.md\n\n- Works on many things (40 facts, merged)\n- My own note, keep it\n\n## Feed\n- Climbing\n";
    t.fake.tidying = (req) => {
      expect(req.lastUser).toContain('<page path="MEMORY.md" cap="8000">');
      // A page lost what was paid and what was still owed one night, and later totals were wrong.
      expect(req.lastUser.replace(/\s+/g, " ")).toContain(
        "amounts paid and amounts still owed stay, with their figures, until they're settled or a newer figure replaces them",
      );
      expect(req.lastUser).toContain('<keep path="MEMORY.md">\n- My own note, keep it');
      return {
        text: JSON.stringify({
          now: "# NOW.md\n\n- Trip to Lisbon on 2026-12-10\n- The user's own: renew the passport\n",
          pages: { "MEMORY.md": condensed },
        }),
      };
    };
    expect(await night()).toBe(true);
    expect(read("MEMORY.md")).toBe(condensed);
    expect(read("NOW.md")).toContain("- Trip to Lisbon on 2026-12-10");
    expect(git("log", "-1", "--format=%s").trim()).toBe("Nightly memory");
    // The 40 old facts are superseded by the merged one.
    const merged = facts().find((f) => f.text === "Works on many things (40 facts, merged)")!;
    expect(merged.status).toBe("active");
    expect(facts().filter((f) => f.text.startsWith("Fact number") && f.status === "superseded")).toHaveLength(40);

    // Grown again; this time the condensed page drops the user's line and NOW.md drops theirs: both refused.
    await agentWrites("MEMORY.md", read("MEMORY.md").replace("## Feed", `${long.join("\n")}\n\n## Feed`));
    const before = read("MEMORY.md");
    t.fake.tidying = () => ({
      text: JSON.stringify({ now: "# NOW.md\n\n- Nothing\n", pages: { "MEMORY.md": "# MEMORY.md\n\n- Short\n\n## Feed\n- Climbing\n" } }),
    });
    await night();
    expect(read("MEMORY.md")).toBe(before);
    expect(read("NOW.md")).toContain("renew the passport");
  }, 60_000);

  test("the Feed's lines the assistant wrote survive: a condense that drops, merges or moves one out is refused", async () => {
    const long = Array.from({ length: 40 }, (_, i) => `- Another fact ${i} about the user's week ${"y".repeat(160)}`);
    // Written by a reply (not on the card): the interests are the assistant's lines, not the user's.
    await agentWrites("MEMORY.md", `# MEMORY.md\n\n${long.join("\n")}\n\n## Feed\n- Sailing races\n- Local elections, skip polls\n`);
    const before = read("MEMORY.md");
    for (const page of [
      // The heading kept, its lines gone.
      "# MEMORY.md\n\n- Short\n\n## Feed\n",
      // Merged into one line.
      "# MEMORY.md\n\n- Short\n\n## Feed\n- Sailing and elections\n",
      // Moved out from under the heading.
      "# MEMORY.md\n\n- Short\n- Sailing races\n- Local elections, skip polls\n\n## Feed\n",
    ]) {
      t.fake.tidying = () => ({ text: JSON.stringify({ pages: { "MEMORY.md": page } }) });
      await night();
      expect(read("MEMORY.md")).toBe(before);
    }
    // Reordered and under a sub-heading of its own is fine: every line is still in the Feed section.
    const kept = "# MEMORY.md\n\n- Short\n\n## Feed\n### Topics\n- Local elections, skip polls\n- Sailing races\n";
    t.fake.tidying = (req) => {
      expect(req.lastUser.replace(/\s+/g, " ")).toContain("a Feed heading or any line under it");
      return { text: JSON.stringify({ pages: { "MEMORY.md": kept } }) };
    };
    expect(await night()).toBe(true);
    expect(read("MEMORY.md")).toBe(kept);
  }, 60_000);

  test("a dated fact expires and its bullet goes, even from the model's rewrite; line 1 is refreshed, nothing else", async () => {
    await agentWrites("pages/anna.md", "Anna: the user's sister\n\n- Anna is a nurse\n");
    const id = t.app.services.facts.add({
      type: "event",
      confidence: "high",
      text: "Anna visits this week",
      quote: "Anna visits this week",
      page: "pages/anna.md",
      valid_until: Date.now() - 1000,
    });
    writeFileSync(join(memory, "pages/anna.md"), read("pages/anna.md") + "- Anna visits this week\n");
    await t.app.services.wiki.commitIfChanged('Memory from "x"');

    t.fake.tidying = () => ({
      text: JSON.stringify({
        pages: { "pages/anna.md": "Anna: the user's sister, a nurse. Also: sorella\n\n- Anna is a nurse\n- Anna visits this week\n" },
      }),
    });
    await night();
    expect(t.app.services.facts.get(id)!.status).toBe("expired");
    // The model's rewrite still had the expired bullet: it goes anyway, and the new line 1 stays.
    expect(read("pages/anna.md")).toBe("Anna: the user's sister, a nurse. Also: sorella\n\n- Anna is a nurse\n");
    expect(read("INDEX.md")).toContain("[[anna]] Anna: the user's sister, a nurse. Also: sorella");

    // A refresh that changes more than line 1 is refused.
    t.app.services.facts.add({ type: "fact", confidence: "high", text: "Anna is a nurse in Milan", quote: "x", page: "pages/anna.md" });
    t.fake.tidying = () => ({ text: JSON.stringify({ pages: { "pages/anna.md": "Anna: sister\n\n- Anna is a doctor\n" } }) });
    await night();
    expect(read("pages/anna.md")).toBe("Anna: the user's sister, a nurse. Also: sorella\n\n- Anna is a nurse\n");
  }, 60_000);

  test("an edit on the card while the pass runs wins: the model's rewrite of that page is dropped", async () => {
    await t.host.call("memory.set", { page: "now", text: "# NOW.md\n\n- Old thread\n" });
    t.app.services.facts.add({ type: "fact", confidence: "high", text: "Starts a new job Monday", quote: "x", page: "MEMORY.md" });
    t.fake.tidying = () => {
      // The user edits NOW.md on the card while the model is answering.
      void t.app.services.memoryPage("NOW.md").set("# NOW.md\n\n- Old thread\n- Call the bank\n");
      return { text: JSON.stringify({ now: "# NOW.md\n\n- Old thread\n- New job on Monday\n" }) };
    };
    await night();
    expect(read("NOW.md")).toBe("# NOW.md\n\n- Old thread\n- Call the bank\n");
  }, 60_000);

  test("the run time doesn't drift: a catch-up in the evening still runs at night; the cursor is the run's start", async () => {
    const s = t.app.services;
    let now = Date.parse("2026-12-05T18:00:00Z");
    // Facts said at this test's own time.
    const at = (id: string) => s.db.query("UPDATE facts SET at = ? WHERE id = ?").run(now, id);
    const pass = new NightPass({
      db: s.db,
      wiki: s.wiki,
      facts: s.facts,
      runHidden: async (h) => {
        now += 60_000;
        // A fact said while the model answers: it's the next run's.
        at(s.facts.add({ type: "fact", confidence: "high", text: "Said during the run", quote: "x", page: "MEMORY.md" }));
        return s.turns.runHidden(h);
      },
      model: () => undefined,
      modelReady: () => true,
      timeZone: () => "UTC",
      busy: () => false,
      chatId: () => s.chats.mainChatId(),
      now: () => now,
    });
    at(s.facts.add({ type: "fact", confidence: "high", text: "Evening fact", quote: "x", page: "MEMORY.md" }));
    kvSet(s.db, NIGHT_CURSOR, String(now - 2 * 24 * 3600_000));
    expect(await pass.afterChatPass()).toBe(true); // 18:00, a night missed
    expect(Number(kvGet(s.db, NIGHT_CURSOR))).toBe(Date.parse("2026-12-05T18:00:00Z"));
    now = Date.parse("2026-12-06T01:30:00Z");
    expect(await pass.tick()).toBe(false); // before the window
    now = Date.parse("2026-12-06T02:10:00Z");
    expect(await pass.tick()).toBe(true); // the fact said during the evening run gets its night
    now = Date.parse("2026-12-06T03:10:00Z");
    expect(await pass.tick()).toBe(false); // once a night
  }, 60_000);

  test("after a night missed, it runs right after the after-chat pass; otherwise it waits for the night", async () => {
    t.app.services.facts.add({ type: "fact", confidence: "high", text: "Likes tea", quote: "x", page: "MEMORY.md" });
    kvSet(t.app.services.db, NIGHT_CURSOR, String(Date.now() - 1000));
    expect(await t.app.services.nightPass!.afterChatPass()).toBe(false);
    expect(t.fake.tidyingRequests).toHaveLength(0);
    kvSet(t.app.services.db, NIGHT_CURSOR, String(Date.now() - 2 * 24 * 3600_000));
    t.fake.tidying = () => ({ text: "{}" });
    expect(await t.app.services.nightPass!.afterChatPass()).toBe(true);
    expect(t.fake.tidyingRequests).toHaveLength(1);
  }, 60_000);
});

describe("memory_search and memory_forget", () => {
  test("search shows a fact's page, status and what replaced it", async () => {
    const old = t.app.services.facts.add({
      type: "fact",
      confidence: "high",
      text: "Works at Acme Corp",
      quote: "Acme",
      page: "MEMORY.md",
    });
    t.app.services.facts.add({
      type: "fact",
      confidence: "high",
      text: "Works at Initech",
      quote: "Initech",
      page: "MEMORY.md",
      replaces: old,
    });
    t.app.services.facts.setStatus([old], "superseded");
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__memory_search", input: { query: "acme" } }] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    const found = textOf(await t.ask(t.mainChatId, "where did I work?"));
    expect(found).toContain("[superseded] Works at Acme Corp · MEMORY.md");
    expect(found).toContain("replaced by “Works at Initech”");
  }, 60_000);

  test("forget asks with the plan, then the subject is gone from pages, facts, chat search and every old version", async () => {
    t.fake.enqueue({ text: "Noted." });
    await t.ask(t.mainChatId, "I'm seeing Dr Zorbel about my knee");
    await agentWrites("MEMORY.md", read("MEMORY.md") + "- Sees Dr Zorbel for the knee\n");
    await agentWrites("pages/dr-zorbel.md", "Dr Zorbel: the user's knee doctor\n\n- Knee checkups\n");
    await agentWrites("MEMORY.md", read("MEMORY.md") + "- Unrelated: likes jazz\n");
    expect(git("log", "--all", "-p").toLowerCase()).toContain("zorbel");
    expect(t.app.services.chats.search("Zorbel", 10).length).toBeGreaterThan(0);

    const forget = { name: "mcp__krewbot__memory_forget", input: { subject: "zorbel" } };
    t.fake.enqueue({ tools: [forget] }, (req) => ({ text: req.toolResults[0]!.text }));
    const reply = textOf(await t.ask(t.mainChatId, "forget Dr Zorbel"));
    const id = Number(reply.match(/#(\d+)/)![1]);
    const card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((x) => x.id === id)!;
    expect(card.action).toContain("Forget “zorbel”: 3 memory lines, 2 facts, and 2 chat messages from search");
    expect(card.action).toContain("Out of KrewBot's reach");
    expect(read("MEMORY.md")).toContain("Zorbel"); // nothing before the approval

    t.fake.enqueue({ tools: [forget] }, (req) => ({ text: req.toolResults[0]!.text }));
    const done = t.host.waitFor(
      (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).startsWith("Forgotten"),
      60_000,
    );
    await t.host.call("approvals.decide", { id, decision: "approve" });
    await done;

    expect(read("MEMORY.md")).not.toContain("Zorbel");
    expect(read("MEMORY.md")).toContain("- Unrelated: likes jazz");
    expect(existsSync(join(memory, "pages/dr-zorbel.md"))).toBe(false);
    expect(read("INDEX.md")).not.toContain("zorbel");
    expect(facts().some((f) => /zorbel/i.test(f.text + f.quote))).toBe(false);
    expect(t.app.services.chats.search("Zorbel", 10)).toHaveLength(0);
    // Every stored object: no old version, no commit message holds it; the history and its subjects are still there.
    const objects = Bun.spawnSync(["git", "--git-dir", join(t.dirs.dataDir, "memory.git"), "cat-file", "--batch-all-objects", "--batch"], {
      cwd: memory,
    }).stdout.toString();
    expect(objects.toLowerCase()).not.toContain("zorbel");
    expect(git("log", "--format=%s")).toContain("Set up memory");
    // Chats not read yet could say it again: the after-chat pass starts after them.
    const newest = (t.app.services.db.query("SELECT MAX(id) AS id FROM messages").get() as { id: string }).id;
    expect(kvGet(t.app.services.db, PASS_CURSOR)! >= newest).toBe(true);
    // Undo on the card can't bring it back: no old version holds it any more.
    const undone = await t.host.call("memory.undo", { page: "memory" });
    expect(undone.text.toLowerCase()).not.toContain("zorbel");
  }, 90_000);
});
