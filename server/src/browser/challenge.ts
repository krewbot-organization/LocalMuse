/// <reference lib="dom" />
import type { Tab } from "./tab.ts";

/**
 * A bot check the page is showing, and what it needs:
 * - `passes`: an interstitial that checks the browser and usually moves on by itself within seconds
 *   ("Just a moment…", "Checking your browser"). It's waited out before anyone is asked.
 * - `user`: a captcha, "Press & Hold" or similar. Only the user solves it; the agent can't and mustn't.
 * - `block`: the site refuses this browser outright ("Access denied", "You have been blocked"). Nobody
 *   can solve it, so the user isn't asked; the agent says so and tries another way.
 */
export interface Challenge {
  vendor: string;
  kind: "passes" | "user" | "block";
}

/**
 * Whether the page is a bot check the user may be asked to solve, and whose. Invisible checks (a
 * reCAPTCHA v3 badge on an ordinary page) and widgets already passed don't count: only a challenge
 * that's showing. A block page isn't one either (see challengeOn).
 *
 * Returns the vendor's name, or undefined. A page that's navigating counts as no challenge.
 */
export async function detectChallenge(page: Tab): Promise<string | undefined> {
  const c = await challengeOn(page);
  return c && c.kind !== "block" ? c.vendor : undefined;
}

/**
 * The bot check on the page, if any (see Challenge). Vendor markers count only where they mark the check
 * page itself, not the scripts the same vendors put on ordinary pages; generic phrases and captcha frames
 * count only on a short page, since a long page that mentions a check, or has a captcha in one of its
 * forms, is still usable.
 */
export async function challengeOn(page: Tab): Promise<Challenge | undefined> {
  const url = page.url();
  if (/\/sttc\/px\/captcha|\/px\/captcha|captcha-delivery\.com|\/cdn-cgi\/challenge-platform|google\.[a-z.]+\/sorry\//.test(url))
    return { vendor: vendorOf(url), kind: /challenge-platform/.test(url) ? "passes" : "user" };
  return page
    .evaluate((): Challenge | undefined => {
      const shown = (el: Element | null) => {
        if (!el) return false;
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 20 && r.height > 20 && s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0.1;
      };
      const has = (selector: string) => document.querySelector(selector) !== null;
      const frame = (re: RegExp, not?: RegExp) =>
        [...document.querySelectorAll("iframe")].some((f) => re.test(f.src) && !(not && not.test(f.src)) && shown(f));
      // A widget whose answer field has a token has been passed: the page carries on with its form.
      const passed = (selector: string) =>
        [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(selector)].some((el) => el.value.length > 0);
      const turnstileDone = passed("input[name='cf-turnstile-response']");
      const recaptchaDone = passed("textarea[name='g-recaptcha-response']");
      const hcaptchaDone = passed("textarea[name='h-captcha-response']");

      // What the page shows, not its scripts' text: AXS's "Just a moment…" page carries a lot of it (seen live).
      const text = (document.body?.innerText ?? "").slice(0, 3000).replace(/\s+/g, " ").trim().toLowerCase();
      const title = document.title.trim().toLowerCase();
      const short = text.length < 1500;
      const is = (vendor: string, kind: Challenge["kind"]): Challenge => ({ vendor, kind });

      // Refusals: nothing to solve.
      if (has("#cf-error-details, .cf-error-code") && /blocked|error 10(0[0-9]|20)|access denied/.test(text))
        return is("Cloudflare", "block");
      if (/incapsula incident id/.test(text)) return is("Imperva", "block");
      if (/^access denied/.test(title) && /reference #\s*\d+\.[0-9a-f]+/.test(text)) return is("Akamai", "block");

      // Cloudflare's interstitial. Its ids are common words ("challenge-form"), so they count with its script
      // or frame, or on a short page. A cookie banner can make the page long: its own script still says so.
      const cloudflare = frame(/challenges\.cloudflare\.com/) || has("script[src*='/cdn-cgi/challenge-platform/']");
      if (
        (cloudflare || short) &&
        has("#challenge-form, #challenge-running, #challenge-stage, #cf-challenge-running, .cf-browser-verification")
      )
        return is("Cloudflare", "passes");
      const challengePage = has("script[src*='/cdn-cgi/challenge-platform/'][src*='/orchestrate/']");
      if (/^(just a moment|attention required)/.test(title) && (short || challengePage))
        return is(cloudflare || challengePage ? "Cloudflare" : "a bot check", "passes");

      if (shown(document.querySelector("#px-captcha")) || has("#px-captcha-wrapper")) return is("HUMAN (PerimeterX)", "user");
      if (frame(/captcha-delivery\.com/)) return is("DataDome", "user");
      if (frame(/arkoselabs\.com|funcaptcha\.com/)) return is("Arkose", "user");
      if (short && frame(/_Incapsula_Resource/)) return is("Imperva", "user");
      // Akamai can leave its check's elements, hidden, on the page after it passed.
      if (short && has("#sec-if-cpt-container, #sec-cpt-if, #sec-container")) return is("Akamai", "passes");
      // Sites using AWS WAF load its script on every page; only its own page has the container right in the body.
      if (has("head > script[src*='.awswaf.com/'][src$='/captcha.js']") && has("body > #captcha-container")) return is("AWS WAF", "user");
      if (has("head > script[src*='.awswaf.com/'][src$='/challenge.js']") && has("body > #challenge-container"))
        return is("AWS WAF", "passes");

      if (!short) return undefined;
      if (!turnstileDone && frame(/challenges\.cloudflare\.com/)) return is("Cloudflare Turnstile", "user");
      // Turnstile's frame is usually in a closed shadow root this world can't see: its answer field without a
      // token says it's there, and the browser then checks that a frame really shows (an invisible one passes
      // by itself).
      if (!turnstileDone && has("input[name='cf-turnstile-response']")) return is("Cloudflare Turnstile?", "user");
      if (!recaptchaDone && frame(/\/recaptcha\/(api2|enterprise)\/(anchor|bframe)/, /size=invisible/)) return is("reCAPTCHA", "user");
      if (!hcaptchaDone && frame(/hcaptcha\.com\/.*(checkbox|challenge)/, /size=invisible/)) return is("hCaptcha", "user");
      if (
        /you have been blocked|your request (has been|was) blocked|request blocked/.test(text) ||
        /^(access denied|403 forbidden)/.test(title)
      )
        return is("the site", "block");
      // Seen live: AXS's "Ensuring a fair fan experience", titled "Just a moment...".
      if (
        /checking (if the site connection is secure|your browser)|verifying you are human|please wait while we (verify|check)|fair fan experience|needs to review the security of your connection/.test(
          text,
        )
      )
        return is("a bot check", "passes");
      // A page keeps its words once its widget has passed.
      if (turnstileDone || recaptchaDone || hcaptchaDone) return undefined;
      if (
        /press (&|and) hold|verify (that )?you are (a )?human|are you a robot|unusual traffic|confirm you('| a)re not a robot|bot or not|complete the security check/.test(
          text,
        )
      )
        return is("a bot check", "user");
      return undefined;
    })
    .catch(() => undefined)
    .then(async (c) => {
      if (c?.vendor !== "Cloudflare Turnstile?") return c;
      const shown = await page.frameBoxes((url) => url.includes("challenges.cloudflare.com")).catch(() => []);
      return shown.length ? { vendor: "Cloudflare Turnstile", kind: "user" as const } : undefined;
    });
}

/**
 * A captcha widget that hasn't drawn itself yet, on a page that shows little else: its placeholder is there,
 * but not its frame or its answer field. Widgets load their script after the page (seen live: the page went
 * to the agent a second before Turnstile appeared). Says which load of the page (when it
 * began), so one that never draws itself is waited for once.
 */
export async function widgetLoading(page: Tab): Promise<number | undefined> {
  return page
    .evaluate(() => {
      const holder = document.querySelector(".cf-turnstile, .g-recaptcha, .h-captcha, [data-sitekey]");
      if (!holder || (document.body?.innerText ?? "").length > 1500) return undefined;
      const drawn = holder.querySelector("iframe, input[name='cf-turnstile-response'], textarea") || holder.shadowRoot;
      return drawn ? undefined : performance.timeOrigin;
    })
    .catch(() => undefined);
}

/**
 * Captcha widgets with an "I'm human" checkbox: Turnstile, reCAPTCHA's and hCaptcha's checkbox frames. Parsed, not
 * one regex over the whole address: a page's frame address is up to 2 MB, and the regex was quadratic on it
 * (security audit 2026-12-03, #24). A real widget's address is short.
 */
export function checkboxFrame(url: string): boolean {
  if (url.length > 8192 || url.includes("size=invisible") || !URL.canParse(url)) return false;
  const u = new URL(url);
  if (u.hostname === "challenges.cloudflare.com") return true;
  if (/^\/recaptcha\/(api2|enterprise)\/anchor/.test(u.pathname)) return true;
  return /(^|\.)hcaptcha\.com$/.test(u.hostname) && (u.search + u.hash).includes("frame=checkbox");
}

/**
 * Where to click a captcha's "I'm human" checkbox, when that's all it shows: one normal-size widget, in
 * view, not yet passed, and no image puzzle open (only a person solves those). The box sits 28 px from the
 * widget's left edge, halfway down, on all three.
 */
export async function checkboxOf(page: Tab): Promise<{ x: number; y: number } | undefined> {
  const state = await page
    .evaluate(() => {
      const filled = (selector: string) =>
        [...document.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(selector)].some((el) => el.value.length > 0);
      const puzzle = [...document.querySelectorAll("iframe")].some((f) => {
        if (!/\/recaptcha\/(api2|enterprise)\/bframe|hcaptcha\.com\/.*frame=challenge/.test(f.src)) return false;
        const r = f.getBoundingClientRect();
        return r.width > 100 && r.height > 100 && getComputedStyle(f).visibility !== "hidden";
      });
      return {
        puzzle,
        passed: filled("input[name='cf-turnstile-response'], textarea[name='g-recaptcha-response'], textarea[name='h-captcha-response']"),
        width: innerWidth,
        height: innerHeight,
      };
    })
    .catch(() => undefined);
  if (!state || state.puzzle || state.passed) return undefined;
  const boxes = await page.frameBoxes(checkboxFrame).catch(() => []);
  for (const b of boxes) {
    if (b.width < 200 || b.width > 420 || b.height < 50 || b.height > 100) continue;
    if (b.left < 0 || b.top < 0 || b.left + b.width > state.width || b.top + b.height > state.height) continue;
    return { x: Math.round(b.left + 28), y: Math.round(b.top + b.height / 2) };
  }
  return undefined;
}

function vendorOf(url: string): string {
  if (/px\/captcha/.test(url)) return "HUMAN (PerimeterX)";
  if (/captcha-delivery/.test(url)) return "DataDome";
  if (/cdn-cgi/.test(url)) return "Cloudflare";
  return "Google";
}
