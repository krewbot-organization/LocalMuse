// "What I look for" (feed/interests.ts) over the real memory folder: every Feed section counts, and a change from the
// Feed never loses what something else wrote meanwhile.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../src/db/database.ts";
import { Interests, named } from "../../src/feed/interests.ts";
import type { Topics } from "../../src/feed/topics.ts";
import { MemoryPage } from "../../src/memory/page.ts";
import { Wiki } from "../../src/memory/wiki.ts";

const dirs: string[] = [];
let wiki: Wiki;
let interests: Interests;
let keptOut: string[];
beforeEach(async () => {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-interests-"));
  dirs.push(dir);
  wiki = new Wiki(join(dir, "memory"), join(dir, "memory.git"));
  await wiki.init();
  keptOut = [];
  const topics = { on: () => true, list: () => [], forget: () => {}, remove: () => undefined, keepOut: (t: string) => keptOut.push(t) };
  interests = new Interests(openDatabase(":memory:"), new MemoryPage(wiki, "MEMORY.md"), () => topics as unknown as Topics);
});
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

/** The assistant writes the page; the change as the history has it. */
const wrote = async (text: string, said?: string) => {
  const hash = await wiki.write("MEMORY.md", text, "Reply");
  interests.wroteAfterOutside(await wiki.pageChange(hash!, "MEMORY.md"), said);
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
  await wiki.write("MEMORY.md", "## Feed\n- Chess\n", "Edit MEMORY.md");
  interests.edited();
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
});
