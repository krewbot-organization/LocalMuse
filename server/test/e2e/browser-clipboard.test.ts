// Copy, cut, paste and select all in the live view work as in a browser window (decisions of 2026-11-16):
// the page's own copy and paste handlers run, a password field never gives its text, a long press selects a
// word on text but stays a press and hold elsewhere, and a site's copy button reaches the device's clipboard.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Browsers } from "../../src/browser/browsers.ts";
import type { Tab } from "../../src/browser/tab.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";

const dir = mkdtempSync(join(tmpdir(), "browser-clipboard-"));
const db = openDatabase(join(dir, "db.sqlite"));
// Stands in for the Mac's clipboard: what navigator.clipboard writes in Chrome lands there.
const mac = { count: 1, text: "" };
const browsers = new Browsers({
  profileDir: join(dir, "profile"),
  events: new EventHub(db),
  engine: () => "chromium",
  pasteboard: async (since) => ({ count: mac.count, ...(since !== undefined && since !== mac.count ? { text: mac.text } : {}) }),
});
let id = "";
let page: Tab;

beforeAll(async () => {
  ({ id, page } = await browsers.openPage("chat", "about:blank"));
  browsers.setTakenOver(id, true);
}, 60_000);
afterAll(async () => {
  try {
    await browsers.stop();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

async function show(html: string): Promise<void> {
  await page.setContent(html);
  await page.waitForLoad("load");
  await Bun.sleep(200);
}
const centerOf = (sel: string) =>
  page.evaluate((s: string) => {
    const r = document.querySelector(s)!.getBoundingClientRect();
    return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
  }, sel);
const input = (p: Parameters<Browsers["input"]>[1]) => browsers.input(id, p);
const value = (sel: string) => page.evaluate((s: string) => (document.querySelector(s) as HTMLInputElement).value, sel);

test("select all and copy in a field gives its text; cut empties it", async () => {
  await show(`<input id=f value="Order 4417">`);
  await input({ kind: "click", ...(await centerOf("#f")) });
  expect((await input({ kind: "selectAll" })).selected).toBe(true);
  expect((await input({ kind: "copy" })).copied).toBe("Order 4417");
  expect((await input({ kind: "cut" })).copied).toBe("Order 4417");
  expect(await value("#f")).toBe("");
}, 30_000);

test("a drag selects text on the page, and copy gives it", async () => {
  await show(`<p style="font: 20px monospace"><span id=p>hello wide world</span></p>`);
  const r = await page.evaluate(() => {
    const b = document.getElementById("p")!.getBoundingClientRect();
    return { x: b.x + 1, y: b.y + b.height / 2, w: b.width };
  });
  await input({ kind: "down", x: r.x, y: r.y });
  await input({ kind: "move", x: r.x + r.w / 2, y: r.y });
  expect((await input({ kind: "up", x: r.x + r.w / 2, y: r.y })).selected).toBe(true);
  expect((await input({ kind: "copy" })).copied).toMatch(/^hello wi/);
}, 30_000);

test("a password field never gives its text, even selected", async () => {
  await show(`<input id=pw type=password value="hunter2-pass">`);
  await input({ kind: "click", ...(await centerOf("#pw")) });
  await input({ kind: "selectAll" });
  expect((await input({ kind: "copy" })).copied).toBeUndefined();
  expect((await input({ kind: "cut" })).copied).toBeUndefined();
}, 30_000);

test("paste goes in where the cursor is; a one-line field drops line breaks; a password field takes it", async () => {
  await show(`<input id=a><textarea id=t></textarea><input id=pw type=password>`);
  await input({ kind: "click", ...(await centerOf("#a")) });
  await input({ kind: "paste", text: "one\ntwo" });
  expect(await value("#a")).toBe("onetwo");
  await input({ kind: "click", ...(await centerOf("#t")) });
  await input({ kind: "paste", text: "one\ntwo" });
  expect(await value("#t")).toBe("one\ntwo");
  await input({ kind: "click", ...(await centerOf("#pw")) });
  await input({ kind: "paste", text: "s3cret" });
  expect(await value("#pw")).toBe("s3cret");
}, 30_000);

test("the page's paste handler gets it first: a code split over boxes", async () => {
  await show(`<div id=code><input maxlength=1><input maxlength=1><input maxlength=1></div>
    <script>
      code.addEventListener("paste", (e) => {
        e.preventDefault();
        [...e.clipboardData.getData("text")].forEach((c, i) => code.children[i] && (code.children[i].value = c));
      });
    </script>`);
  await input({ kind: "click", ...(await centerOf("#code input")) });
  await input({ kind: "paste", text: "429" });
  expect(await page.evaluate(() => [...document.querySelectorAll("#code input")].map((i: any) => i.value).join(""))).toBe("429");
}, 30_000);

test("the page's copy handler decides what's copied", async () => {
  await show(`<p><span id=p>visible</span> text</p>
    <script>document.addEventListener("copy", (e) => { e.preventDefault(); e.clipboardData.setData("text/plain", "from the site"); });</script>`);
  await input({ kind: "click", clicks: 2, ...(await centerOf("#p")) });
  expect((await input({ kind: "copy" })).copied).toBe("from the site");
}, 30_000);

test("a long press on text selects the word; on a button it's still a press and hold, nothing selected", async () => {
  await show(`<p style="font: 24px sans-serif"><span id=p>alpha</span></p><div id=log style="height:20px"></div>
    <button id=b onmousedown="log.textContent='held'" onclick="log.textContent+=' clicked'">Press and hold</button>`);
  expect((await input({ kind: "word", ...(await centerOf("#p")) })).selected).toBe(true);
  expect((await input({ kind: "copy" })).copied).toBe("alpha");
  const b = await centerOf("#b");
  await input({ kind: "down", ...b });
  await input({ kind: "up", ...b });
  expect((await input({ kind: "word", ...b })).selected).toBe(false);
  expect(await page.evaluate(() => document.getElementById("log")!.textContent)).toBe("held clicked");
}, 30_000);

test("a site's copy button reaches the device: through the copy event, or the Mac's clipboard", async () => {
  await show(`<input id=code value="ABC-123" readonly><button id=legacy>Copy</button><button id=modern>Copy link</button>
    <script>
      legacy.onclick = () => { code.select(); document.execCommand("copy"); };
      // navigator.clipboard writes to the computer's clipboard without an event: the stand-in plays Chrome.
      modern.onclick = () => navigator.clipboard.writeText("https://example.com/x").catch(() => {});
    </script>`);
  expect((await input({ kind: "click", ...(await centerOf("#legacy")) })).copied).toBe("ABC-123");
  mac.count++;
  mac.text = "https://example.com/x";
  // Changed during the click (the stand-in changes it before; the server compares before and after).
  const realPasteboard = browsers["o"].pasteboard!;
  let calls = 0;
  browsers["o"].pasteboard = async (since) => (calls++ === 0 ? { count: mac.count - 1 } : realPasteboard(since));
  expect((await input({ kind: "click", ...(await centerOf("#modern")) })).copied).toBe("https://example.com/x");
  browsers["o"].pasteboard = realPasteboard;
  // A click that copies nothing gives nothing, though the Mac's clipboard changed before it.
  expect((await input({ kind: "click", ...(await centerOf("#code")) })).copied).toBeUndefined();
}, 30_000);
