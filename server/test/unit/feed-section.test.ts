import { describe, expect, test } from "bun:test";
import { interests } from "../../src/feed/news-pass.ts";
import { feedLines, keepsFeed } from "../../src/memory/feed-section.ts";

describe("the Feed section of MEMORY.md", () => {
  test("its lines under sub-headings count, up to the next heading of the same level", () => {
    const md = "# MEMORY.md\n\n- A fact\n\n## Feed\n### Sport\n- Sailing races\n### Local\n- Elections, skip polls\n\n## Other\n- Not an interest\n";
    expect(interests(md)).toBe("Sport; Sailing races; Local; Elections, skip polls");
  });

  test("an empty heading before it doesn't hide a Feed section further down; a placeholder isn't an interest", () => {
    expect(interests("## Interests\n\n## Feed\n- Sailing races\n")).toBe("Sailing races");
    expect(interests("## Feed\n- (none yet)\n")).toBeUndefined();
    expect(interests("# MEMORY.md\n\n- A fact\n")).toBeUndefined();
  });

  test("a rewrite keeps the Feed when every line stays in it, in any order; dropping, merging or moving one out doesn't", () => {
    const before = "## Feed\n- Sailing races\n- Elections\n";
    expect(keepsFeed(before, "## Feed\n### Topics\n- Elections\n- Sailing races\n")).toBe(true);
    expect(keepsFeed(before, "## Feed\n- Sailing races\n")).toBe(false);
    expect(keepsFeed(before, "## Feed\n- Sailing and elections\n")).toBe(false);
    expect(keepsFeed(before, "- Sailing races\n- Elections\n\n## Feed\n")).toBe(false);
    expect(feedLines("no heading\n")).toEqual([]);
  });
});
