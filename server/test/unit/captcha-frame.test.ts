// Security audit 2026-12-03 (#24): the captcha checkbox frame was found with one regex over the frame's whole
// address, quadratic on a page-made address repeating "hcaptcha.com/" (20 s of a blocked server at 520 KB). It's
// parsed now, and an address past a real widget's length isn't looked at.
import { expect, test } from "bun:test";
import { checkboxFrame } from "../../src/browser/challenge.ts";

test("the three vendors' checkbox frames, and not their invisible ones or look-alikes", () => {
  for (const url of [
    "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv0/0/abc/0x4AAA/auto/normal",
    "https://www.google.com/recaptcha/api2/anchor?ar=1&k=6Lc&co=aHR0&hl=en&v=x&size=normal",
    "https://www.recaptcha.net/recaptcha/enterprise/anchor?k=6Lc&size=normal",
    "https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox&id=0x&host=a.example&sitekey=x",
  ])
    expect(checkboxFrame(url)).toBe(true);
  for (const url of [
    "https://www.google.com/recaptcha/api2/anchor?k=6Lc&size=invisible",
    "https://www.google.com/recaptcha/api2/bframe?k=6Lc",
    "https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=challenge",
    "https://evil.example/hcaptcha.com/x#frame=checkbox",
    "not a url",
  ])
    expect(checkboxFrame(url)).toBe(false);
});

test("a page-made 2 MB frame address is answered at once", () => {
  const url = "https://a.example/" + "hcaptcha.com/".repeat(160_000);
  const start = performance.now();
  expect(checkboxFrame(url)).toBe(false);
  expect(checkboxFrame("https://a.example/" + "hcaptcha.com/".repeat(500))).toBe(false);
  expect(performance.now() - start).toBeLessThan(100);
});
