// A hosted browser's video includes Chromium's native dialogs, but browser.input can only act on the page.
// A sign-in page requesting a passkey on load used to block every tap and key in the live view.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Browsers } from "../../src/browser/browsers.ts";
import { chromeSandboxWorks } from "../../src/browser/chrome.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";

test("a hosted page asking for a passkey still takes clicks and password input", async () => {
  const dir = mkdtempSync(join(tmpdir(), "browser-passkey-"));
  const db = openDatabase(join(dir, "db.sqlite"));
  const browsers = new Browsers({
    events: new EventHub(db),
    profileDir: join(dir, "profile"),
    chromeSandbox: chromeSandboxWorks(),
    hosted: () => true,
    engine: () => "chromium",
  });
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () =>
      new Response(
        `<button onclick="this.textContent='clicked'">Try</button>
      <input type="password">
      <script>
        document.body.dataset.support = typeof PublicKeyCredential;
        // Some pages skip feature detection. No credentials or external site are involved.
        navigator.credentials.get({publicKey:{challenge:new Uint8Array(32)}}).catch(e => document.title = e.name);
      </script>`,
        { headers: { "content-type": "text/html" } },
      ),
  });
  try {
    const { id, page } = await browsers.openPage("chat", `http://localhost:${site.port}/`);
    browsers.setTakenOver(id, true);
    await page.waitForLoad("load");
    expect(await page.evaluate(() => document.body.dataset.support)).toBe("undefined");
    expect(await page.title()).toBe("NotAllowedError");
    for (const selector of ["button", "input"]) {
      const point = await page.evaluate((s: string) => {
        const r = document.querySelector(s)!.getBoundingClientRect();
        return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
      }, selector);
      const result = await browsers.input(id, { kind: "click", ...point });
      expect(result.typing).toBe(selector === "input");
    }
    await browsers.input(id, { kind: "text", text: "abc" });
    expect(await page.evaluate(() => document.querySelector("button")!.textContent)).toBe("clicked");
    expect(await page.evaluate(() => document.querySelector("input")!.value.length)).toBe(3);
  } finally {
    site.stop(true);
    await browsers.stop();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60_000);
