// A scheduled run's closing lines in close wordings: a watch's "Notify user: no" was taken for a report and its text sent
// to the user, and a run that wrote no line at all was told too.
import { expect, test } from "bun:test";
import { runLines, shortReport } from "../../src/schedules/run-lines.ts";

test.each([
  ["Tell the user: yes", "yes"],
  ["Tell the user: no", "no"],
  ["Notify user: no", "no"],
  ["Tell user: yes", "yes"],
  ["**Tell the user:** Yes", "yes"],
  ["- TELL THE USER - no", "no"],
  ["Report to the user: The violin is ready.", "yes"],
  ["Inform the user: NO, nothing changed", "no"],
] as const)("%p → %p", (line, tell) => {
  expect(runLines(`Checked the inbox.\nResult: checked\n${line}`).tell).toBe(tell);
});

test("no tell line: none; the labels leave the report, a sentence given as the tell line stays", () => {
  expect(runLines("Nothing new in the inbox.").tell).toBeUndefined();
  expect(runLines("They answered.\nResult: answer\nNotify user: yes\n**Found:** yes")).toEqual({
    tell: "yes",
    found: true,
    report: "They answered.",
  });
  expect(runLines("Result: 1 reply\nReport to the user: The violin is ready.").report).toBe("The violin is ready.");
  expect(runLines("Found: no").found).toBe(false);
});

// A report kept by its first characters lost the new item behind an opening on what hadn't changed.
test("a watch's kept report holds the start of every line, so a new item after a long opening stays", () => {
  const report = [
    "Checked the shop, the forum and the mailing list. " + "The kiln, the glaze order and the workshop dates are as they were. ".repeat(6),
    "",
    "**New this time:**",
    `- **Glaze recall:** the supplier recalls batch 14 of the blue glaze. ${"Return it in its box. ".repeat(12)}`,
    "- **Forum:** Ines asks who can lend a wheel in March.",
  ].join("\n");
  const kept = shortReport(report);
  expect(kept).toContain("the supplier recalls batch 14 of the blue glaze");
  expect(kept).toContain("Ines asks who can lend a wheel in March.");
  expect(kept).toStartWith("Checked the shop");
  expect(kept.length).toBeLessThanOrEqual(800);
  // Too many lines: the items, not the prose around them.
  const long = shortReport(
    [...Array.from({ length: 9 }, (_, i) => `Shelf ${i} is unchanged.`), "- Shelf 12 is new.", "- So is 13."].join("\n"),
  );
  expect(long).toBe("- Shelf 12 is new. - So is 13.");
  // More items than fit: the rest is counted, within the limit.
  const items = Array.from({ length: 14 }, (_, i) => `- Kiln slot ${i + 1}: ${"free from noon ".repeat(9)}`);
  const many = shortReport(["Slots this week:", ...items].join("\n"));
  expect(many).toContain("- Kiln slot 10: free");
  expect(many).toEndWith("… and 4 more");
  expect(many.length).toBeLessThanOrEqual(800);
  expect(shortReport(items.slice(0, 10).join("\n"))).not.toContain(" more");
  expect(shortReport("They answered: delivery Friday.")).toBe("They answered: delivery Friday.");
});

// Every "Found:" line left the report, so a list item starting with it ("- Found: 2 flats…") was lost to the user.
test("only the Found: yes/no line leaves the report; a finding that starts with Found stays", () => {
  const r = runLines("New listings:\n- Found: 2 flats on Elm St at $1,800\n**Found:** yes\nResult: 2 new\nTell the user: yes");
  expect(r.report).toBe("New listings:\n- Found: 2 flats on Elm St at $1,800");
  expect(r.found).toBe(true);
  expect(runLines("**Result:** no change\nTell the user: no").report).toBe("");
});
