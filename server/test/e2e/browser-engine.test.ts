// The shared Chromium stops once no page is open, and starts again on the next open. An open that comes
// while it's still stopping waits for it: Chromium can't start on a profile that's still in use, and
// the page would die with the old engine (seen live: "Target page, context or browser has been closed").
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Browsers } from "../../src/browser/browsers.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { until } from "../support/wait.ts";

const dir = mkdtempSync(join(tmpdir(), "browser-engine-"));
const db = openDatabase(join(dir, "db.sqlite"));
const browsers = new Browsers({ profileDir: join(dir, "profile"), events: new EventHub(db) });
afterAll(async () => {
  try {
    await browsers.stop();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

const PAGE = "data:text/html,<title>Hello</title><h1>Hi</h1>";

test("a browser opened while the engine is stopping works", async () => {
  const first = await browsers.openPage("chat", PAGE);
  await browsers.close(first.id);
  // The idle sweep stops the engine (no pages left); an open arrives before it has finished.
  const stopping = (browsers as unknown as { sweep(): Promise<void> }).sweep();
  const second = await browsers.openPage("chat", PAGE);
  await stopping;
  expect(await second.page.title()).toBe("Hello");
  expect(browsers.list("chat").map((b) => b.id)).toEqual([second.id]);
  // Still alive a moment later: it didn't go down with the old engine.
  await Bun.sleep(500);
  expect(await second.page.evaluate(() => document.querySelector("h1")?.textContent)).toBe("Hi");
}, 60_000);

test("after Chromium goes away, its pages are forgotten and the next open starts a new one", async () => {
  const b = await browsers.openPage("chat", PAGE);
  b.page.cdp.close(); // as if Chromium crashed or was closed under us
  await until("its pages to be forgotten", () => browsers.list("chat").length === 0);
  const again = await browsers.openPage("chat", PAGE);
  expect(await again.page.title()).toBe("Hello");
}, 60_000);
