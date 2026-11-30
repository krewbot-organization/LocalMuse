// The browser-harness gate's own rules, without a browser. Security review 2026-11-25: taps, touch events and
// Page.reload's scriptToEvaluateOnLoad went to Chrome unchecked, and only a left-button press was checked.
import { expect, test } from "bun:test";
import { CAPTCHA_FRAMES, checkedPress, refused } from "../../src/browser/harness-gate.ts";

test("taps, touches, touch emulation and a reload with a script are refused", () => {
  for (const m of [
    "Input.synthesizeTapGesture",
    "Input.dispatchTouchEvent",
    "Input.emulateTouchFromMouseEvent",
    "Emulation.setTouchEmulationEnabled",
    "Emulation.setEmitTouchEventsForMouse",
    "Page.addScriptToEvaluateOnNewDocument",
    "Runtime.callFunctionOn",
  ])
    expect(refused(m)).toBe(true);
  expect(refused("Page.reload", { scriptToEvaluateOnLoad: "document.forms[0].submit()" })).toBe(true);
  // What browser-harness uses still goes through.
  for (const m of [
    "Page.reload",
    "Page.navigate",
    "Input.dispatchMouseEvent",
    "Input.dispatchKeyEvent",
    "Input.insertText",
    "Runtime.evaluate",
  ])
    expect(refused(m)).toBe(false);
});

test("a press of any mouse button is checked", () => {
  expect(checkedPress({ type: "mousePressed" })).toBe(true);
  expect(checkedPress({ type: "mousePressed", button: "left" })).toBe(true);
  expect(checkedPress({ type: "mousePressed", button: "middle" })).toBe(true);
  expect(checkedPress({ type: "mousePressed", button: "right" })).toBe(true);
  expect(checkedPress({ type: "mousePressed", button: "none" })).toBe(true); // third pass: pointerdown fires
  expect(checkedPress({ type: "mouseMoved", button: "none" })).toBe(false);
  expect(checkedPress({ type: "mouseReleased", button: "left" })).toBe(false);
});

test("acting in a bot check's frame needs no approval: DataDome (G2's slider), Arkose, Cloudflare, reCAPTCHA, hCaptcha", () => {
  for (const host of [
    "geo.captcha-delivery.com",
    "client-api.arkoselabs.com",
    "challenges.cloudflare.com",
    "www.google.com",
    "newassets.hcaptcha.com",
  ])
    expect(CAPTCHA_FRAMES.test(host)).toBe(true);
  for (const host of ["captcha-delivery.com.evil.example", "evilarkoselabs.com", "js.stripe.com"])
    expect(CAPTCHA_FRAMES.test(host)).toBe(false);
});
