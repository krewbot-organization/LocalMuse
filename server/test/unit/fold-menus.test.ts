// An action's page read folds the site's menus so the content fits (2026-11-19).
import { expect, test } from "bun:test";
import { foldMenus } from "../../src/browser/actions.ts";

test("menus fold to one line; paging and the content stay", () => {
  const tree = [
    '- navigation "Shortcuts menu" [ref=e1]:',
    '  - heading "Skip to" [level=2] [ref=e2]',
    "  - list [ref=e3]:",
    '    - link "main content" [ref=e4]',
    "- dialog [ref=e5]:",
    "  - text: 2 items",
    '- navigation "pagination" [ref=e6]:',
    '  - link "Next" [ref=e7]',
    "- main [ref=e8]:",
    '  - button "Add to cart" [ref=e9]',
  ].join("\n");
  const folded = foldMenus(tree);
  expect(folded).toContain('- navigation "Shortcuts menu" [ref=e1] (menu folded: browser_snapshot shows it)');
  expect(folded).not.toContain("Skip to");
  expect(folded).toContain("2 items");
  expect(folded).toContain('link "Next" [ref=e7]');
  expect(folded).toContain('button "Add to cart" [ref=e9]');
});
