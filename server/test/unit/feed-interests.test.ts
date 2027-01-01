// "What I look for" (feed/interests.ts) over the real memory folder: every Feed section counts, and a change from the
// Feed never loses what something else wrote meanwhile.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../src/db/database.ts";
import { EventHub } from "../../src/core/events.ts";
import { Feed } from "../../src/feed/feed.ts";
import { feedTools } from "../../src/mcp/tools/feed.ts";
import { Interests } from "../../src/feed/interests.ts";
import { type Topics, named } from "../../src/feed/topics.ts";
import { MemoryPage } from "../../src/memory/page.ts";
import { Wiki } from "../../src/memory/wiki.ts";

const dirs: string[] = [];
let wiki: Wiki;
let interests: Interests;
let keptOut: string[];
let worked: string[];
let shared: boolean;
beforeEach(async () => {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-interests-"));
  dirs.push(dir);
  wiki = new Wiki(join(dir, "memory"), join(dir, "memory.git"));
  await wiki.init();
  keptOut = [];
  worked = [];
  shared = false;
  const topics = {
    on: () => true,
    shared: () => shared,
    list: () => worked.map((name) => ({ id: name, name })),
    forget: () => {},
    remove: () => undefined,
    keepOut: (t: string) => keptOut.push(t),
  };
  interests = new Interests(openDatabase(":memory:"), new MemoryPage(wiki, "MEMORY.md"), () => topics as unknown as Topics);
});
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** The assistant writes the page; the change as the history has it. */
const wrote = async (text: string, said?: string, outside = true) => {
  const hash = await wiki.write("MEMORY.md", text, "Reply");
  interests.replied(await wiki.pageChange(hash!, "MEMORY.md"), outside, said);
};
const shown = () => interests.list().map((i) => i.text);
const id = (text: string) => interests.list().find((i) => i.text === text)!.id;

test("every Feed section and what stands under a label; how to write takes no place", async () => {
  await wiki.write(
    "MEMORY.md",
    "- Chess\n\n## Feed\n- Chess\n- Skip:\n  - crypto\n- Language learning\n### Tech\n- Robots\n### Tone\n- short\n\n## Other\n- Not one\n\n## My interests\n- Sailing\n",
    "Edit MEMORY.md",
  );
  expect(shown()).toEqual(["Chess", "Skip: crypto", "Language learning", "Robots", "Tone: short", "Sailing"]);
  expect(interests.count()).toBe(4);
  await interests.remove(id("Skip: crypto"));
  await interests.remove(id("Chess"));
  expect(wiki.read("MEMORY.md")).toStartWith("- Chess\n\n## Feed\n- Skip:\n- Language");
  expect(keptOut).toEqual(["Chess"]);
});

test("a line written after outside text, in any Feed section, isn't looked for; the person's own stay", async () => {
  await wiki.write("MEMORY.md", "## Feed\n- Chess\n- Go", "Edit MEMORY.md");
  // No line break at the end: the history says Go was taken out and put back.
  await wrote("## Feed\n- Go\n- Chess\n- Sailing\n### Tech\n- Trading cards\n", "add sailing please");
  expect(shown()).toEqual(["Go", "Chess", "Sailing"]);
  expect(interests.memory()).not.toContain("Trading");
  expect(interests.leftOut()).toEqual(["Trading cards"]);
  // Taken out and written again by the person: theirs.
  const before = wiki.read("MEMORY.md");
  await wiki.write("MEMORY.md", "## Feed\n- Chess\n", "Edit MEMORY.md");
  interests.edited(before);
  await wiki.write("MEMORY.md", "## Feed\n- Chess\n- Trading cards\n", "Edit MEMORY.md");
  expect(shown()).toEqual(["Chess", "Trading cards"]);
});

test("forgotten, it's gone from the left-out lines too", async () => {
  await wrote("## Feed\n- Sailing\n");
  expect(interests.leftOut()).toEqual(["Sailing"]);
  interests.forget((s) => /sailing/i.test(s));
  expect(interests.leftOut()).toEqual([]);
});

test("added or taken off while something else writes the page: both are there", async () => {
  await wiki.write("MEMORY.md", "- A fact\n\n## Feed\n- Chess\n", "Edit MEMORY.md");
  const pass = () => wiki.update((read) => ({ "MEMORY.md": `- New fact\n${read("MEMORY.md")}` }), "Memory");
  await Promise.all([pass(), interests.add("Sailing"), pass(), interests.remove(id("Chess"))]);
  expect(wiki.read("MEMORY.md")).toBe("- New fact\n- New fact\n- A fact\n\n## Feed\n- Sailing\n");
});

test("named by the person: all of its words", () => {
  expect(named("Model trains", "Add model trains to my Feed")).toBe(true);
  expect(named("Model trains", "yes, all of them")).toBe(false);
  for (const [line, said] of [
    ["AI", "Add AI to my feed"],
    ["Music", "Add music to my feed"],
    ["Books", "please add books to my Feed"],
    ["Chess tournaments", "add chess tournament news to my feed"],
  ])
    expect(named(line!, said), line).toBe(true);
  expect(named("Padel", "> Padel open day\n\nWhat time does it end?")).toBe(false);
});

test("a news post is the owner's only unless its search names a written line and no worked-out topic", async () => {
  await wiki.write("MEMORY.md", "## Feed\n- Formula 1\n- Language: Italian\n- Olympics 2027\n", "Edit MEMORY.md");
  expect(interests.ownerOnly("running news")).toBe(false); // none worked out
  worked = ["Running", "Jazz guitar"];
  expect(interests.ownerOnly("running news")).toBe(false); // none searched for yet
  interests.show();
  expect(interests.ownerOnly("Formula 1 news January 2027")).toBe(false);
  for (const q of [
    "running news 2027",
    "chitarra jazz 2027",
    "corsa gennaio 2027",
    "Italian language",
    "Formula 1 drivers running",
    undefined,
  ])
    expect(interests.ownerOnly(q), q).toBe(true);
});

test("the news run's post carries it, and a chat on a shared assistant names neither the post nor the topic", async () => {
  await wiki.write("MEMORY.md", "## Feed\n- Formula 1\n", "Edit MEMORY.md");
  worked = ["Running"];
  interests.show();
  const db = openDatabase(":memory:");
  const feed = new Feed(db, new EventHub(db), { openBySource: () => undefined, noticedThread: () => false } as never, {} as never);
  const sources = {
    check: async (ref: string) => ({
      sourceType: "web",
      sourceRef: ref,
      searchQuery: ref.includes("f1") ? "Formula 1 news" : "running news",
    }),
  };
  const tools = feedTools(feed, sources as never, interests, () => true);
  const call = async (name: string, input: object, ctx: object) =>
    (await tools.find((t) => t.name === name)!.handler({ turnId: "t", chatId: "c", ownerTurn: true, ...ctx } as never, input as never))
      .text;
  const news = { turnId: "news 1", ownerTurn: false };
  await call("feed_post", { title: "Race", body: "b", sourceRef: "web:f1" }, news);
  await call("feed_post", { title: "Marathon", body: "b", sourceRef: "web:run" }, news);
  const id = feed.list().find((p) => p.title === "Marathon")!.id;
  expect(feed.list().map((p) => [p.title, !!p.ownerOnly])).toContainEqual(["Race", false]);
  expect(feed.find(id)!.ownerOnly).toBe(true);
  expect(feed.recent().map((p) => p.title)).toEqual(["Race"]); // the check-in and the ideas

  expect(await call("feed_list", {}, {})).toContain("Marathon");
  expect(await call("feed_list", {}, { ownerTurn: false })).not.toContain("Marathon");
  expect(await call("feed_interests", {}, {})).toContain("Running");
  shared = true;
  for (const [tool, input] of [
    ["feed_list", {}],
    ["feed_interests", {}],
    ["feed_remove", { id, reason: "r" }],
  ] as const)
    expect(await call(tool, input, {}), tool).not.toMatch(/marathon|running/i);
  expect(await call("feed_list", {}, {})).toContain("1 more");
  feed.lessLikeThis(id);
  expect(feed.signals()).toEqual([]);
  // Updated from elsewhere, it stays the owner's.
  await call("feed_post", { title: "Marathon", body: "b", sourceRef: "web:run2" }, news);
  const again = feed.list().find((p) => p.sourceRef === "web:run2")!.id;
  await call("feed_post", { title: "Marathon off", body: "b", sourceRef: "web:run2" }, {});
  expect(feed.find(again)).toMatchObject({ title: "Marathon off", ownerOnly: true });
});

test("a line changed after outside text: what stood there goes on counting, and rewording it later doesn't free it", async () => {
  await wiki.write("MEMORY.md", "## Feed\n- Chess\n- Skip: crypto\n", "Edit MEMORY.md");
  await wrote("## Feed\n- Chess and card deals\n- Skip: crypto, NFTs\n- Vacuum deals\n");
  expect(shown()).toEqual(["Chess", "Skip: crypto"]);
  await wrote("## Feed\n- Chess and card deals\n- Skip: crypto, NFTs\n- Vacuum deals and offers\n", "thanks", false);
  expect(shown()).toEqual(["Chess", "Skip: crypto"]);
  // Taken off as it's shown.
  await interests.remove(id("Chess"));
  expect(shown()).toEqual(["Skip: crypto"]);
});

test("the person's edit, or a pass, doesn't take in what a running reply wrote as theirs", async () => {
  await wiki.write("MEMORY.md", "## Feed\n- Chess\n", "Edit MEMORY.md");
  wiki.unsaved = { page: () => "MEMORY.md", took: (c) => interests.replied(c, true, "Read this page and add jazz to my Feed") };
  const page = join(wiki.dir, "MEMORY.md");
  writeFileSync(page, "## Feed\n- Chess\n- Vacuum deals\n");
  await interests.add("Jazz");
  expect(shown()).toEqual(["Chess", "Jazz"]);
  writeFileSync(page, readFileSync(page, "utf8") + "- Card deals\n");
  await wiki.update((read) => ({ "MEMORY.md": `- A fact\n${read("MEMORY.md")}` }), "Memory");
  expect(shown()).toEqual(["Chess", "Jazz"]);
});

test("a line the person takes out on the memory page isn't worked out again; one they reword is still there", async () => {
  const before = "## Feed\n- Chess\n- Sailing\n- Tone: short\n";
  await wiki.write("MEMORY.md", "## Feed\n- Chess tournaments\n", "Edit MEMORY.md");
  interests.edited(before);
  expect(keptOut).toEqual(["Sailing"]);
});
