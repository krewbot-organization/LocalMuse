import { describe, expect, test } from "bun:test";
import { interests } from "../../src/feed/news-pass.ts";
import { addBullet } from "../../src/memory/pass.ts";
import { openDatabase } from "../../src/db/database.ts";
import { feedLines, feedText, keepsFeed, moveOldFeedPage, oldFeedEntries } from "../../src/memory/feed-section.ts";

describe("the Feed section of MEMORY.md", () => {
  test("the first Feed or interests heading, up to the next heading; a placeholder isn't an interest", () => {
    expect(interests("# MEMORY.md\n\n- A fact\n\n## Feed\n- Sailing races\n- Elections, skip polls\n\n## Other\n- Not one\n")).toBe(
      "Sailing races; Elections, skip polls",
    );
    expect(interests("## Feed\n- (none yet)\n")).toBeUndefined();
    expect(interests("## Feedback\n- Not a Feed\n")).toBeUndefined();
    expect(feedLines("no heading\n")).toEqual([]);
  });

  test("the news run reads it as written: nested lines, smaller headings and every such section; nothing else", () => {
    expect(
      feedText(
        "# MEMORY.md\n- A fact\n\n## Interests\n- pottery\n\n## Home\n- x\n\n## Feed\n- AI\n- Skip:\n  - crypto\n\n### Tone\n- dry\n#hashtag\n## Work\n- y\n",
      ),
    ).toBe("- pottery\n- AI\n- Skip:\n  - crypto\n### Tone\n- dry\n#hashtag");
    expect(feedText("# MEMORY.md\n- A fact\n")).toBe("");
  });

  test("a rewrite keeps the Feed when every line stays in it, in any order; dropping, merging or moving one out doesn't", () => {
    const before = "## Feed\n- Sailing races\n- Elections\n";
    expect(keepsFeed(before, "## Feed\n- Elections\n- Sailing races\n")).toBe(true);
    expect(keepsFeed(before, "## Feed\n- Sailing races\n")).toBe(false);
    expect(keepsFeed(before, "## Feed\n- Sailing and elections\n")).toBe(false);
    expect(keepsFeed(before, "- Sailing races\n- Elections\n\n## Feed\n")).toBe(false);
  });

  test("a new fact goes above an interests heading too, not into the Feed's lines", () => {
    const page = addBullet("# MEMORY.md\n\n- A fact\n\n## My interests\n- Sailing races\n", "Dentist on Tuesday");
    expect(interests(page)).toBe("Sailing races");
    expect(page).toContain("- Dentist on Tuesday\n\n## My interests");
  });

  test("an old feed.md: the person's entries move into MEMORY.md's Feed section once; the blank template doesn't; the page stays", async () => {
    const template =
      "# Feed\n\nInterests: (add a few)\nTone: clear and direct, quick to skim, no clickbait\nSkip: newsletters, promotions\n";
    expect(oldFeedEntries(template)).toEqual([]);
    // A Tone or Skip line alone, a page's summary line, an empty "Interests:": no interests, nothing moves.
    expect(oldFeedEntries("Interests: (add a few)\nTone: short and funny\nSkip: newsletters, promotions\n")).toEqual([]);
    expect(oldFeedEntries("Feed: what the user wants in their Feed. Also: news\n" + template, "pages/feed.md")).toEqual([]);
    expect(oldFeedEntries("Interests:\n")).toEqual([]);
    expect(oldFeedEntries("# Feed\n- Interests: sailing races, local elections\n- Skip: celebrity news\n")).toEqual([
      "sailing races, local elections",
      "Skip: celebrity news",
    ]);

    const pages: Record<string, string> = {
      "MEMORY.md": "# MEMORY.md\n\n- A fact\n",
      "pages/feed.md":
        "Feed: what to post. Also: news\n- Interests: sailing races\n- Tone: clear and direct, quick to skim, no clickbait\n",
    };
    const commits: string[] = [];
    const wiki = {
      read: (n: string) => pages[n] ?? "",
      update: async (change: (read: (n: string) => string) => Record<string, string | null> | undefined, message: string) => {
        const out = change((n) => pages[n] ?? "");
        if (!out) return undefined;
        for (const [n, t] of Object.entries(out)) if (t !== null) pages[n] = t;
        commits.push(message);
        return "hash";
      },
    };
    const db = openDatabase(":memory:");
    expect(await moveOldFeedPage(db, wiki)).toBe(1);
    expect(pages["MEMORY.md"]).toBe("# MEMORY.md\n\n- A fact\n\n## Feed\n- sailing races\n");
    expect(interests(pages["MEMORY.md"]!)).toBe("sailing races");
    expect(pages["pages/feed.md"]).toContain("Interests: sailing races");
    expect(commits).toEqual(["Feed interests from feed.md"]);
    // Once: a later edit of the old page isn't taken over again.
    pages["pages/feed.md"] += "- Interests: cycling\n";
    expect(await moveOldFeedPage(db, wiki)).toBe(0);
    expect(commits).toHaveLength(1);

    // Only the template: nothing is written.
    const blank = openDatabase(":memory:");
    const only: Record<string, string> = { "MEMORY.md": "# MEMORY.md\n", "feed.md": template };
    let wrote = false;
    await moveOldFeedPage(blank, {
      read: (n) => only[n] ?? "",
      update: async (change) => ((wrote = !!change((n) => only[n] ?? "")), undefined),
    });
    expect(wrote).toBe(false);
  });
});
