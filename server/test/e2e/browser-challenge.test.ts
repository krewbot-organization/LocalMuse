// A bot check (captcha, "Press & Hold") pauses the agent and brings the user to the browser (design §14);
// once it's gone the browser hands itself back. Real Chrome also mustn't look headless on a Mac.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Browsers } from "../../src/browser/browsers.ts";
import { challengeOn, checkboxOf, detectChallenge } from "../../src/browser/challenge.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import type { BrowserInfo } from "../../src/protocol/models.ts";
import { until } from "../support/wait.ts";

const dir = mkdtempSync(join(tmpdir(), "browser-challenge-"));
const cleared: BrowserInfo[] = [];
const revealed: string[] = [];
const browsers = new Browsers({
  profileDir: join(dir, "profile"),
  events: new EventHub(openDatabase(join(dir, "db.sqlite"))),
  challengePollMs: 100,
  challengeSettleMs: 3_000,
  checkboxWaitMs: { before: 300, after: 1_500 },
  reveal: async (p) => void revealed.push(p.url()),
  onChallengeCleared: (b) => void cleared.push(b),
});
// A captcha widget like reCAPTCHA's: its checkbox, 28 px in and halfway down, is the only spot that passes it
// (or, with ?stuck, does nothing). Clicks are counted on the page, so a second click would show.
const widget = Bun.serve({
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    const page = (body: string) => new Response(`<!doctype html><title>t</title>${body}`, { headers: { "content-type": "text/html" } });
    if (url.pathname === "/recaptcha/api2/anchor")
      return page(`<style>body{margin:0}</style><div id="box" style="position:absolute;left:16px;top:27px;width:24px;height:24px"></div>
        <script>
          const top_ = window.parent.document.body;
          document.getElementById("box").addEventListener("click", (e) => {
            top_.dataset.clicks = String(Number(top_.dataset.clicks || 0) + 1);
            top_.dataset.trusted = String(e.isTrusted);
            if (!${url.searchParams.has("stuck")}) { window.parent.document.title = "Tickets"; window.parent.document.body.innerHTML = "<h1>Session 21: from $95</h1>"; }
          });
        </script>`);
    if (url.pathname === "/recaptcha/api2/bframe") return page("<p>Select all images with traffic lights</p>");
    const q = url.search.slice(1);
    // Cloudflare's full-page check as seen live: "Just a moment...", which then shows its checkbox.
    if (q === "interstitial")
      return new Response(
        `<!doctype html><title>Just a moment...</title><p>Verifying you are human. This may take a few seconds.</p><iframe src="/recaptcha/api2/anchor" width=304 height=78 style="border:0;display:block"></iframe>`,
        { headers: { "content-type": "text/html" } },
      );
    const frame = (path: string, w: number, h: number) =>
      `<iframe src="${path}" width=${w} height=${h} style="border:0;display:block"></iframe>`;
    return page(
      `<p>Please verify you are human to continue.</p>` +
        (q === "invisible"
          ? frame("/recaptcha/api2/anchor?size=invisible", 256, 60)
          : frame(`/recaptcha/api2/anchor${q === "stuck" ? "?stuck" : ""}`, 304, 78)) +
        (q === "puzzle" ? frame("/recaptcha/api2/bframe", 400, 580) : "") +
        `<textarea name="g-recaptcha-response" style="display:none"></textarea>`,
    );
  },
});

afterAll(async () => {
  widget.stop(true);
  await browsers.stop();
  rmSync(dir, { recursive: true, force: true });
});

const html = (body: string) => `data:text/html,${encodeURIComponent(`<title>t</title>${body}`)}`;

test.if(process.platform === "darwin")(
  "Chrome on a Mac has a window and doesn't say it's headless",
  async () => {
    const { page } = await browsers.openPage("chat", html("<p>hi</p>"));
    // Hidden (design §14), the window reports no outer size, as a minimized one does: bot checks still passed
    // (2026-11-20: Skyscanner, Zillow, Walmart, Tripadvisor, G2, Nike, Leboncoin). The page itself has its size.
    const seen = await page.evaluate(() => ({ ua: navigator.userAgent, inner: `${innerWidth}x${innerHeight}` }));
    expect(seen.ua).not.toContain("Headless");
    expect(seen.inner).toBe("1280x832");
  },
  60_000,
);

test("bot checks are told apart from ordinary pages", async () => {
  const { id, page } = await browsers.openPage("chat", html("<h1>Flights</h1>"));
  expect(await detectChallenge(page)).toBeUndefined();
  // An invisible reCAPTCHA badge on an ordinary page isn't a challenge.
  await page.setContent(
    `<h1>Login</h1><iframe src="https://www.google.com/recaptcha/api2/anchor?size=invisible" width=256 height=60></iframe>`,
  );
  expect(await detectChallenge(page)).toBeUndefined();
  await page.setContent(
    `<p>Press &amp; Hold to confirm you are a human (and not a bot).</p><div id="px-captcha" style="width:300px;height:100px"></div>`,
  );
  expect(await detectChallenge(page)).toBe("HUMAN (PerimeterX)");
  await page.setContent(`<p>Please verify you are human</p>`);
  expect(await detectChallenge(page)).toBe("a bot check");
  // AXS's interstitial, as the agent met it live: "Just a moment..." and no captcha widget.
  await page.setContent(
    `<title>Just a moment...</title><h2>Ensuring a fair fan experience</h2><p>If you still need assistance, our customer support team is here to help!</p>`,
  );
  expect(await challengeOn(page)).toEqual({ vendor: "a bot check", kind: "passes" });
  // The same with a lot of script text in the page, as AXS's real one has: still a short page.
  await page.setContent(`<title>Just a moment...</title><h2>Ensuring a fair fan experience</h2><script>/*${"x".repeat(20_000)}*/</script>`);
  expect(await challengeOn(page)).toEqual({ vendor: "a bot check", kind: "passes" });
  // An article that talks about bot checks isn't one.
  await page.setContent(`<title>How sites check you're human</title><p>${"Captchas ask you to verify you are human. ".repeat(60)}</p>`);
  expect(await detectChallenge(page)).toBeUndefined();
  // A captcha already passed: the page keeps its words, but there's nothing left to solve.
  await page.setContent(`<p>Please verify you are human</p><textarea name="g-recaptcha-response">03AFcWeA</textarea>`);
  expect(await detectChallenge(page)).toBeUndefined();
  // AWS WAF's script on an ordinary page isn't its check.
  await page.setContent(`<script src="https://x.token.awswaf.com/x/captcha.js"></script><h1>Shop</h1><div id="captcha-container"></div>`);
  expect(await detectChallenge(page)).toBeUndefined();
  await browsers.close(id);
}, 60_000);

test("a block page is a refusal, not a check to ask the user about", async () => {
  const { id, page } = await browsers.openPage("chat", html("<p>x</p>"));
  await page.setContent(`<title>Access Denied</title><h1>Access Denied</h1><p>Reference #18.4f2e1302.1731700000.1a2b3c</p>`);
  expect(await challengeOn(page)).toEqual({ vendor: "Akamai", kind: "block" });
  expect(await detectChallenge(page)).toBeUndefined();
  await page.setContent(`<h1>Sorry, you have been blocked</h1><p>You are unable to access this site.</p>`);
  expect(await challengeOn(page)).toEqual({ vendor: "the site", kind: "block" });
  await browsers.close(id);
}, 60_000);

test("a check that passes by itself is waited out; one that stays is returned", async () => {
  const { id, page } = await browsers.openPage(
    "chat",
    html(`<p>Checking your browser before accessing the site.</p>
      <script>setTimeout(() => { document.title = "Tickets"; document.body.innerHTML = "<h1>Session 21: from $95</h1>"; }, 1200)</script>`),
  );
  expect(await challengeOn(page)).toEqual({ vendor: "a bot check", kind: "passes" });
  expect(await browsers.challengeLeft(page)).toBeUndefined();
  // A captcha doesn't go away by waiting: it's returned at once.
  await page.setContent(`<div id="px-captcha" style="width:300px;height:100px"></div>`);
  const t0 = Date.now();
  expect(await browsers.challengeLeft(page)).toEqual({ vendor: "HUMAN (PerimeterX)", kind: "user" });
  expect(Date.now() - t0).toBeLessThan(1_000);
  // One that would pass but doesn't: still there after the wait.
  await page.setContent(`<title>Just a moment...</title><p>Ensuring a fair fan experience</p>`);
  expect(await browsers.challengeLeft(page)).toEqual({ vendor: "a bot check", kind: "passes" });
  await browsers.close(id);
}, 60_000);

test("a captcha widget that never draws itself is waited for once per page, not at every look", async () => {
  const { id, page } = await browsers.openPage("chat", html(`<div class="cf-turnstile"></div><p>Welcome</p>`));
  const look = async () => {
    const t0 = Date.now();
    expect(await browsers.challengeLeft(page)).toBeUndefined();
    return Date.now() - t0;
  };
  expect(await look()).toBeGreaterThan(3_500);
  expect(await look()).toBeLessThan(2_000);
  // Loaded again: it may draw itself this time.
  await page.goto(html(`<div class="cf-turnstile"></div><p>Welcome back</p>`));
  expect(await look()).toBeGreaterThan(3_500);
  await browsers.close(id);
}, 60_000);

test("a captcha's \"I'm human\" checkbox is clicked once by KrewBot; puzzles and hidden widgets are left alone", async () => {
  const at = (q = "") => `http://127.0.0.1:${widget.port}/${q ? `?${q}` : ""}`;
  const { id, page } = await browsers.openPage("chat", at());
  expect(await challengeOn(page)).toEqual({ vendor: "reCAPTCHA", kind: "user" });
  // The checkbox's frame is drawn a moment after the page loads (on a busy machine, later).
  expect(await until("the checkbox to be drawn", () => checkboxOf(page), 10_000)).toBeDefined();
  // Clicked once, with a real click on the checkbox: it passes, and nothing is left for the user.
  expect(await browsers.challengeLeft(page)).toBeUndefined();
  expect(await page.evaluate(() => document.body.innerText)).toContain("Session 21");
  expect(await page.evaluate(() => ({ ...document.body.dataset }))).toEqual({ clicks: "1", trusted: "true" });

  // A widget the click doesn't pass: the user is asked, and KrewBot never clicks it a second time.
  await page.goto(at("stuck"));
  expect(await browsers.challengeLeft(page)).toEqual({ vendor: "reCAPTCHA", kind: "user" });
  expect(await browsers.challengeLeft(page)).toEqual({ vendor: "reCAPTCHA", kind: "user" });
  expect(await page.evaluate(() => document.body.dataset.clicks)).toBe("1");

  // An interstitial that doesn't pass by itself but shows a checkbox: clicked once, after its wait.
  await page.goto(at("interstitial"));
  expect(await challengeOn(page)).toEqual({ vendor: "a bot check", kind: "passes" });
  expect(await browsers.challengeLeft(page)).toBeUndefined();
  expect(await page.evaluate(() => document.body.dataset.clicks)).toBe("1");

  // An image puzzle is the user's: no click at all.
  await page.goto(at("puzzle"));
  expect(await checkboxOf(page)).toBeUndefined();
  expect(await browsers.challengeLeft(page)).toEqual({ vendor: "reCAPTCHA", kind: "user" });
  expect(await page.evaluate(() => document.body.dataset.clicks)).toBeUndefined();

  // An invisible widget (the badge on a form) isn't a checkbox to click.
  await page.goto(at("invisible"));
  expect(await checkboxOf(page)).toBeUndefined();
  await browsers.close(id);
}, 60_000);

test("a bot check pauses the agent until it's gone, then hands the browser back", async () => {
  const { id, page } = await browsers.openPage("chat", html(`<div id="px-captcha" style="width:300px;height:100px"></div>`));
  const vendor = await detectChallenge(page);
  expect(vendor).toBe("HUMAN (PerimeterX)");
  await browsers.pauseForChallenge(id, vendor!);
  expect(revealed.length).toBe(1);
  expect(browsers.get(id)?.takenOver).toBe(true);
  expect(() => browsers.forAgent(id, "chat")).toThrow(/The user is using browser/);
  // Still there: nothing is handed back.
  await Bun.sleep(400);
  expect(cleared).toEqual([]);
  // The user solves it: the site moves on.
  await browsers.forUser(id).setContent("<h1>Results</h1>");
  for (let i = 0; i < 50 && !cleared.length; i++) await Bun.sleep(100);
  expect(cleared.map((b) => b.id)).toEqual([id]);
  expect(browsers.get(id)?.takenOver).toBe(false);
  expect(browsers.forAgent(id, "chat")).toBe(page);
}, 60_000);

test("taken over, the user can press and hold (Press & Hold) and drag (sliders) in the live view", async () => {
  const { id, page } = await browsers.openPage(
    "chat",
    html(`<div id="hold" style="position:absolute;left:0;top:0;width:200px;height:200px"></div>
      <script>
        // In the DOM: the assistant's code runs in an isolated world and can't see the page's variables.
        let down = 0; const d = document.body.dataset; const path = [];
        const h = document.getElementById("hold");
        h.addEventListener("pointerdown", (e) => { down = performance.now(); d.trusted = e.isTrusted; });
        h.addEventListener("pointermove", (e) => { if (e.buttons) { path.push(Math.round(e.clientX)); d.path = path.join(","); } });
        addEventListener("pointerup", () => { d.held = Math.round(performance.now() - down); });
      </script>`),
  );
  // Only while taken over.
  await expect(browsers.input(id, { kind: "down", x: 50, y: 50 })).rejects.toThrow("Take over");
  browsers.setTakenOver(id, true);
  await browsers.input(id, { kind: "down", x: 50, y: 50 });
  for (const x of [80, 110, 140]) await browsers.input(id, { kind: "move", x, y: 50 });
  await Bun.sleep(1200);
  await browsers.input(id, { kind: "up", x: 140, y: 50 });
  const r = await page.evaluate(() => ({ ...document.body.dataset }));
  expect(Number(r.held)).toBeGreaterThanOrEqual(1100);
  expect(r.path).toBe("80,110,140");
  // Real input to the page, as a person's would be.
  expect(r.trusted).toBe("true");
  browsers.setTakenOver(id, false);
  await browsers.close(id);
}, 60_000);
