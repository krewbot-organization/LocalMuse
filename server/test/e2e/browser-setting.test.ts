// settings.json browser.engine picks the browser (design §14): chrome is the default, chromium is a choice.
// There is no silent fallback: with `chrome` and no Chrome installed, the error says what to do.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Browsers } from "../../src/browser/browsers.ts";
import { findChrome, noScreen } from "../../src/browser/chrome.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";

const dir = mkdtempSync(join(tmpdir(), "browser-setting-"));
const events = new EventHub(openDatabase(join(dir, "db.sqlite")));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const PAGE = "data:text/html,<title>Hello</title><h1>Hi</h1>";

test("never headless: on Linux without a screen the browser refuses, and says how to get one", () => {
  expect(noScreen({}, "linux")).toMatch(/needs a screen.*Xvfb/);
  expect(noScreen({ DISPLAY: ":99" }, "linux")).toBeUndefined();
  expect(noScreen({ WAYLAND_DISPLAY: "wayland-0" }, "linux")).toBeUndefined();
  expect(noScreen({}, "darwin")).toBeUndefined();
});

test("findChrome honours KREWBOT_CHROME and doesn't guess when it points nowhere", () => {
  expect(findChrome({ KREWBOT_CHROME: "/nonexistent/chrome" })).toBeUndefined();
  expect(findChrome({ KREWBOT_CHROME: process.execPath })).toBe(process.execPath);
});

test("engine chrome with no Chrome installed fails with a message that says what to do", async () => {
  const saved = process.env.KREWBOT_CHROME;
  process.env.KREWBOT_CHROME = "/nonexistent/chrome";
  const browsers = new Browsers({ profileDir: join(dir, "chrome-profile"), events, engine: () => "chrome" });
  try {
    // The Mac app has no bundled Chromium fallback. Its next step is installing Chrome.
    const guidance =
      process.platform === "darwin"
        ? /Chrome isn't installed.*Install Google Chrome.*KREWBOT_CHROME/
        : /Chrome isn't installed.*browser\.engine = chromium/;
    await expect(browsers.openPage("chat", PAGE)).rejects.toThrow(guidance);
    // The failed launch left nothing open and doesn't poison the next try.
    expect(browsers.list()).toEqual([]);
  } finally {
    if (saved === undefined) delete process.env.KREWBOT_CHROME;
    else process.env.KREWBOT_CHROME = saved;
    await browsers.stop();
  }
});

test("engine chromium runs the downloaded Chromium whether or not Chrome is installed", async () => {
  const saved = process.env.KREWBOT_CHROME;
  process.env.KREWBOT_CHROME = "/nonexistent/chrome";
  const browsers = new Browsers({ profileDir: join(dir, "pw-profile"), events, engine: () => "chromium" });
  try {
    const { page } = await browsers.openPage("chat", PAGE);
    expect(await page.title()).toBe("Hello");
  } finally {
    if (saved === undefined) delete process.env.KREWBOT_CHROME;
    else process.env.KREWBOT_CHROME = saved;
    await browsers.stop();
  }
}, 60_000);
