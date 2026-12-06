// KrewBot's own Chrome doesn't announce itself as automated (design §14): remote debugging makes Chrome set
// navigator.webdriver, the first thing bot checks read (Skyscanner's PerimeterX showed its captcha for it,
// measured 2026-11-20), on every platform, so the switch that clears it is passed everywhere.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { findChrome, launchChrome, noScreen } from "../../src/browser/chrome.ts";

const exe = findChrome();
const dir = mkdtempSync(join(tmpdir(), "not-automated-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test.if(!!exe && !noScreen())(
  "a page in KrewBot's own Chrome sees navigator.webdriver false",
  async () => {
    const engine = await launchChrome(join(dir, "profile"), { exe: exe!, viewport: { width: 1280, height: 832 } });
    try {
      const tab = await engine.newTab(() => []);
      await tab.goto("data:text/html,<title>Hi</title>");
      expect(await tab.evaluate(() => navigator.webdriver)).toBe(false);
    } finally {
      await engine.close();
    }
  },
  60_000,
);
