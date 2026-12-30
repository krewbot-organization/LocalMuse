// The browser-harness gate's own rules, without a browser. Security review 2026-11-25: taps, touch events and
// Page.reload's scriptToEvaluateOnLoad went to Chrome unchecked, and only a left-button press was checked.
// Security audit 2026-12-03 (#11, #19): a denylist let Network events hand over cookies, replayXHR, DOMStorage and
// Page.setDocumentContent through, input in a frame's session skipped the hit test, a key code 13 wasn't Enter,
// and js() could read a typed password back in a form masking misses.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { accessKeysOf, fillLogin, focusedForKey, focusTarget, isPurchase, pressedByAccessKey } from "../../src/browser/actions.ts";
import type { Browsers } from "../../src/browser/browsers.ts";
import type { Tab } from "../../src/browser/tab.ts";
import {
  ALLOWED,
  CAPTCHA_FRAMES,
  checkedPress,
  commitKey,
  HARNESS_READS,
  HarnessGate,
  refused,
  scrubEvent,
} from "../../src/browser/harness-gate.ts";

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

/**
 * Every CDP method browser-harness 0.1.13 (the version NOTICE.md pins) sends, from its source
 * (browser_harness/daemon.py, helpers.py, recorder.py, video_render.py; the wheel's sha256 2491459e…d769):
 * those it sends on a page's session, and those it sends to the browser.
 */
const HARNESS_ON_PAGE = [
  "Page.enable",
  "DOM.enable",
  "Runtime.enable",
  "Network.enable",
  "Network.disable",
  "Page.navigate",
  "Page.reload",
  "Page.captureScreenshot",
  "Page.bringToFront",
  "Emulation.setEmulatedMedia",
  "Runtime.evaluate",
  "DOM.getDocument",
  "DOM.querySelector",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
];
const HARNESS_TO_BROWSER = [
  "Browser.getVersion",
  "Target.getTargets",
  "Target.createTarget",
  "Target.attachToTarget",
  "Target.activateTarget",
  "Target.closeTarget",
  "Target.detachFromTarget",
  "Target.getTargetInfo",
];
/** What it sends that stays refused, as before the allowlist: file upload, and its video export's download folder. */
const HARNESS_REFUSED = ["DOM.setFileInputFiles", "Browser.setDownloadBehavior"];

describe("the allowlist (#11)", () => {
  test("everything browser-harness sends on a page goes through", () => {
    for (const m of HARNESS_ON_PAGE) expect(refused(m)).toBe(false);
    for (const m of HARNESS_REFUSED) expect(refused(m)).toBe(true);
    // Nothing more than the harness's own and the read-only history and layout.
    const extra = [...ALLOWED].filter((m) => !HARNESS_ON_PAGE.includes(m)).sort();
    expect(extra).toEqual([
      "DOM.describeNode",
      "DOM.getBoxModel",
      "DOM.querySelectorAll",
      "Page.getLayoutMetrics",
      "Page.getNavigationHistory",
    ]);
  });

  test("what the denylist let through is refused", () => {
    for (const m of [
      "Network.replayXHR",
      "Network.getResponseBody",
      "Network.getRequestPostData",
      "DOMStorage.getDOMStorageItems",
      "DOMStorage.setDOMStorageItem",
      "IndexedDB.requestData",
      "CacheStorage.requestEntries",
      "Page.setDocumentContent",
      "Target.setAutoAttach",
      "Storage.getCookies",
      "Runtime.getProperties",
    ])
      expect(refused(m)).toBe(true);
  });

  test("Enter and Space by key code too", () => {
    expect(commitKey({ key: "Unidentified", windowsVirtualKeyCode: 13 })).toBe("Enter");
    expect(commitKey({ key: "Unidentified", windowsVirtualKeyCode: 32 })).toBe("Space");
    expect(commitKey({ code: "NumpadEnter" })).toBe("Enter");
    expect(commitKey({ key: "Enter" })).toBe("Enter");
    expect(commitKey({ key: "a", code: "KeyA", windowsVirtualKeyCode: 65 })).toBeUndefined();
  });

  test("Network events carry no cookies; *ExtraInfo never goes", () => {
    expect(scrubEvent("Network.requestWillBeSentExtraInfo", { headers: { Cookie: "sid=1" } })).toBeUndefined();
    expect(scrubEvent("Network.responseReceivedExtraInfo", { headers: { "set-cookie": "sid=1" } })).toBeUndefined();
    expect(
      scrubEvent("Network.requestWillBeSent", {
        requestId: "1",
        request: { url: "https://a.example/", headers: { Cookie: "sid=1", Accept: "*/*" } },
      }),
    ).toEqual({ requestId: "1", request: { url: "https://a.example/", headers: { Accept: "*/*" } } });
    expect(
      scrubEvent("Network.responseReceived", {
        response: {
          headers: { "Set-Cookie": "sid=1", "content-type": "text/html" },
          requestHeaders: { cookie: "a" },
          headersText: "Set-Cookie: sid=1",
        },
      }),
    ).toEqual({ response: { headers: { "content-type": "text/html" }, requestHeaders: {} } });
    // Other domains' events are untouched.
    const p = { frame: { id: "f", url: "https://a.example/" } };
    expect(scrubEvent("Page.frameNavigated", p)).toBe(p);
  });
});

describe("through the gate, with a stand-in page", () => {
  const sent: { method: string; params: any; sessionId?: string }[] = [];
  let tap: (method: string, params: unknown, sessionId?: string) => void = () => {};
  const page = {
    targetId: "T1",
    session: "S-top",
    secretTyped: false,
    cdp: {
      send: async (method: string, params: any, sessionId?: string) => {
        sent.push({ method, params, sessionId });
        return method === "Target.attachToTarget" ? { sessionId: "H1" } : {};
      },
      tap: (fn: typeof tap) => ((tap = fn), () => {}),
    },
    paint: async () => {},
    paintWhile: <T>(p: Promise<T>) => p,
  };
  const browsers = { list: () => [{ id: "b1", title: "", url: "" }], forUser: () => page, forAgent: () => page } as unknown as Browsers;
  const gate = new HarnessGate(browsers);
  let ws: WebSocket;
  const inbox: any[] = [];
  let next = 0;
  const call = async (method: string, params: object = {}, sessionId?: string) => {
    const id = ++next;
    ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    for (let i = 0; i < 200; i++) {
      const r = inbox.find((m) => m.id === id);
      if (r) return r;
      await Bun.sleep(5);
    }
    throw new Error(`no answer to ${method}`);
  };
  const forwarded = (method: string) => sent.filter((s) => s.method === method);

  beforeAll(async () => {
    gate.start();
    (gate as any).tokens.set("tok", "chat1");
    ws = new WebSocket(`ws://127.0.0.1:${(gate as any).port}/tok`);
    ws.onmessage = (e) => inbox.push(JSON.parse(String(e.data)));
    await new Promise((r) => (ws.onopen = r));
    // The harness's own start: its session on the page, and the domains it enables.
    expect((await call("Target.attachToTarget", { targetId: "T1", flatten: true })).result).toEqual({ sessionId: "H1" });
  });
  afterAll(() => ws.close());

  test("the harness's browser-level calls are answered", async () => {
    for (const m of HARNESS_TO_BROWSER) {
      const params =
        m === "Target.createTarget" ? { url: "about:blank" } : m === "Target.detachFromTarget" ? { sessionId: "H1" } : { targetId: "T1" };
      if (m === "Target.createTarget" || m === "Target.closeTarget") continue; // they open and close KrewBot browsers (hooks)
      expect((await call(m, params)).error).toBeUndefined();
    }
    expect((await call("Browser.setDownloadBehavior", { behavior: "allow" })).error.message).toContain("isn't available");
  });

  test("a command off the list never reaches the page", async () => {
    const r = await call("Network.replayXHR", { requestId: "1" }, "H1");
    expect(r.error.message).toContain("isn't available");
    expect(forwarded("Network.replayXHR")).toEqual([]);
    expect((await call("Network.enable", {}, "H1")).error).toBeUndefined();
    expect(forwarded("Network.enable")).toHaveLength(1);
  });

  test("Network events reach the harness without cookies, and *ExtraInfo not at all", async () => {
    const before = inbox.length;
    tap("Network.requestWillBeSentExtraInfo", { requestId: "1", headers: { Cookie: "sid=secret" } }, "H1");
    tap("Network.requestWillBeSent", { requestId: "1", request: { headers: { Cookie: "sid=secret", Accept: "*/*" } } }, "H1");
    await Bun.sleep(50);
    const events = inbox.slice(before);
    expect(events.map((e) => e.method)).toEqual(["Network.requestWillBeSent"]);
    expect(JSON.stringify(events)).not.toContain("sid=secret");
  });

  test("a key let through counts for its own char only: after Tab moved the focus to Send, its char is held", async () => {
    const send = { tag: "button", name: "Send", button: true, editable: false, fields: [], context: "" };
    const now: { info?: unknown } = {};
    (page as any).focusAll = async () => [{ top: true, has: true, frame: false, info: now.info }];
    gate.hooks = { approve: async () => "KrewBot: Not pressed: queued as #1" } as never;
    const n = forwarded("Input.dispatchKeyEvent").length;
    expect((await call("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter" }, "H1")).error).toBeUndefined();
    expect((await call("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Tab", code: "Tab" }, "H1")).error).toBeUndefined();
    now.info = send;
    const r = await call("Input.dispatchKeyEvent", { type: "char", text: "\r" }, "H1");
    expect(r.error?.message).toStartWith("KrewBot: Not pressed");
    expect(forwarded("Input.dispatchKeyEvent")).toHaveLength(n + 2);
    gate.hooks = undefined;
    delete (page as any).focusAll;
  });

  test("a char goes on only to what its key-down went to: the focus moved by another session, it's checked again", async () => {
    const send = { tag: "button", name: "Send", button: true, editable: false, fields: [], context: "" };
    const now: { info?: unknown } = {};
    (page as any).focusAll = async () => [{ top: true, has: true, frame: false, info: now.info }];
    gate.hooks = { approve: async () => "KrewBot: Not pressed: queued as #1" } as never;
    expect((await call("Input.dispatchKeyEvent", { type: "rawKeyDown", key: "Enter", code: "Enter" }, "H1")).error).toBeUndefined();
    now.info = send;
    expect((await call("Input.dispatchKeyEvent", { type: "char", text: "\r" }, "H1")).error?.message).toStartWith("KrewBot: Not pressed");
    // A carriage return anywhere in a key's text presses as Enter.
    for (const text of ["\r\n", "\rx"])
      expect((await call("Input.dispatchKeyEvent", { type: "char", text }, "H1")).error?.message).toStartWith("KrewBot: Not pressed");
    gate.hooks = undefined;
    delete (page as any).focusAll;
  });

  test("a page's shortcut key is checked like a click on what it presses; its char goes on only to the same", async () => {
    const menu = { tag: "button", name: "Menu", button: true, editable: false, fields: [], context: "" };
    const pay = { ...menu, name: "Pay €84", pays: true };
    const now: { found: unknown[]; unread?: boolean } = { found: [menu] };
    (page as any).withAttribute = async (_a: string, _m: unknown, _f: string, unread: () => void) => (
      now.unread && unread(),
      now.found.map((info) => ({ top: true, host: "shop.example", info }))
    );
    gate.hooks = { approve: async () => "KrewBot: Not pressed: queued as #1" } as never;
    const alt = { key: "p", code: "KeyP", modifiers: process.platform === "darwin" ? 3 : 1 };
    expect((await call("Input.dispatchKeyEvent", { type: "rawKeyDown", ...alt }, "H1")).error).toBeUndefined();
    expect((await call("Input.dispatchKeyEvent", { type: "char", ...alt, text: "p" }, "H1")).error).toBeUndefined();
    now.found = [pay];
    expect((await call("Input.dispatchKeyEvent", { type: "char", ...alt, text: "p" }, "H1")).error?.message).toContain("queued as #1");
    expect(
      (await call("Input.dispatchKeyEvent", { type: "keyDown", ...alt, text: "p", unmodifiedText: "p" }, "H1")).error?.message,
    ).toContain("queued");
    now.found = [];
    now.unread = true;
    expect((await call("Input.dispatchKeyEvent", { type: "keyDown", ...alt, text: "p" }, "H1")).error?.message).toContain("couldn't check");
    // Without Alt, the page isn't looked at.
    expect((await call("Input.dispatchKeyEvent", { type: "keyDown", key: "p", text: "p" }, "H1")).error).toBeUndefined();
    gate.hooks = undefined;
    delete (page as any).withAttribute;
  });

  test("text or a digit typed into a card's field is refused; a vault placeholder and other fields go through", async () => {
    const field = (label: string) => ({ auto: "", words: label, label, contact: false, empty: true, others: [], framed: false, host: "" });
    let focused = field("card number");
    (page as any).evaluateAll = async () => [{ top: true, facts: focused }];
    const typedBefore = forwarded("Input.insertText").length;
    for (const [method, params] of [
      ["Input.insertText", { text: "4242424242424242" }],
      ["Input.dispatchKeyEvent", { type: "keyDown", key: "4", text: "4" }],
      // A whole number in one key event.
      ["Input.dispatchKeyEvent", { type: "char", text: "4242424242424242" }],
    ] as const) {
      const r = await call(method, params, "H1");
      expect(r.error.message).toContain("card details are the user's to enter");
    }
    expect(forwarded("Input.insertText")).toHaveLength(typedBefore);
    // Clearing it, or a key that isn't a digit (Tab, Backspace), goes on.
    expect((await call("Input.insertText", { text: "" }, "H1")).error).toBeUndefined();
    focused = field("full name");
    expect((await call("Input.insertText", { text: "Ada Quill" }, "H1")).error).toBeUndefined();
    // A card-like number elsewhere: refused only when the page is a checkout.
    focused = field("notes");
    let isCheckout = false;
    (page as any).evaluate = async () => isCheckout;
    expect((await call("Input.insertText", { text: "4242 4242 4242 4242" }, "H1")).error).toBeUndefined();
    isCheckout = true;
    expect((await call("Input.insertText", { text: "4242 4242 4242 4242" }, "H1")).error.message).toContain("card details");
    delete (page as any).evaluateAll;
    delete (page as any).evaluate;
  });

  test("mouse and keys only on the page's own session, never a frame's", async () => {
    tap("Target.attachedToTarget", { sessionId: "C1", targetInfo: { type: "iframe", targetId: "F1" } }, "H1");
    await Bun.sleep(20);
    const r = await call("Input.dispatchMouseEvent", { type: "mousePressed", x: 10, y: 10, button: "left" }, "C1");
    expect(r.error.message).toContain("not inside one of its frames");
    expect(forwarded("Input.dispatchMouseEvent")).toEqual([]);
    expect((await call("Input.dispatchMouseEvent", { type: "mouseMoved", x: 10, y: 10 }, "H1")).error).toBeUndefined();
    expect(forwarded("Input.dispatchMouseEvent")).toHaveLength(1);
  });

  test("js(): side-effect free, only the harness's parameters; after a secret was typed, only its own reads (#19)", async () => {
    await call(
      "Runtime.evaluate",
      { expression: "1+1", returnByValue: true, awaitPromise: true, contextId: 7, includeCommandLineAPI: true },
      "H1",
    );
    expect(forwarded("Runtime.evaluate").at(-1)!.params).toEqual({
      expression: "1+1",
      returnByValue: true,
      awaitPromise: true,
      throwOnSideEffect: true,
    });
    page.secretTyped = true;
    const n = forwarded("Runtime.evaluate").length;
    const r = await call(
      "Runtime.evaluate",
      { expression: "Array.from(document.querySelector('input[type=password]').value, c => c.charCodeAt(0))", returnByValue: true },
      "H1",
    );
    expect(r.error.message).toContain("paused on this page");
    expect(forwarded("Runtime.evaluate")).toHaveLength(n);
    for (const expression of HARNESS_READS)
      expect((await call("Runtime.evaluate", { expression, returnByValue: true }, "H1")).error).toBeUndefined();
    expect(forwarded("Runtime.evaluate")).toHaveLength(n + HARNESS_READS.size);
    page.secretTyped = false;
  });
});

test("the login card's fill marks the page, so the harness's js() waits for the next one (#19)", async () => {
  let url = "https://bank.example/login";
  const page = {
    secretTyped: false,
    url: () => url,
    evaluate: async () => true,
    press: async (key: string) => void (key === "Enter" && (url = "https://bank.example/home")),
    type: async () => {},
    paint: async () => {},
    waitForLoad: async () => {},
  };
  expect(await fillLogin(page as unknown as Tab, undefined, "hunter2")).toBe(true);
  expect(page.secretTyped).toBe(true);
});

describe("where a key goes", () => {
  const btn = { tag: "button" } as never;
  const box = { tag: "input" } as never;
  const at = (top: boolean, has: boolean, frame: boolean, info?: never) => ({ top, has, frame, info });
  const target = (...all: ReturnType<typeof at>[]) => {
    const f = focusTarget(all);
    return f === "unknown" ? f : f?.info;
  };
  test("the frame with the focus", () => {
    expect(target(at(true, true, true), at(false, true, false, box))).toBe(box);
    expect(target(at(true, true, false))).toBeUndefined();
    // Nested: the middle frame's focus is a frame too.
    expect(target(at(true, true, true), at(false, true, true), at(false, true, false, btn))).toBe(btn);
  });
  test("no frame has it (the window isn't in front): the top frame's element, or the one inside its focused frame", () => {
    expect(target(at(true, false, false, btn))).toBe(btn);
    expect(target(at(true, false, true), at(false, false, false, box))).toBe(box);
  });
  test("can't tell: no top frame, a focused frame that couldn't be read, or not one frame inside", () => {
    expect(target()).toBe("unknown");
    expect(target(at(true, true, true))).toBe("unknown");
    expect(target(at(true, false, true))).toBe("unknown");
    expect(target(at(true, false, true), at(false, false, false, box), at(false, false, false, btn))).toBe("unknown");
  });
  test("a frame under a closed shadow root: its host says it isn't a frame, the frame inside wins", () => {
    expect(target(at(true, true, false, btn), at(false, true, false, box))).toBe(box);
    expect(target(at(true, true, false, btn), at(false, true, false, box), at(false, true, false, btn))).toBe("unknown");
    expect(target(at(true, false, false, btn), at(false, false, false, box))).toBe("unknown");
  });
  test("a frame with nothing focused inside: nothing, when every frame was read", () => {
    expect(focusTarget([at(true, false, true), at(false, false, false)])).toBeUndefined();
    expect(focusTarget([at(true, false, true), at(false, false, false)], true)).toBe("unknown");
  });
});

test("a key on something inside a payment provider's frame pays, whatever it says", async () => {
  const page = {
    focusAll: async () => [
      { top: true, has: true, frame: true, host: "shop.example" },
      { top: false, has: true, frame: false, host: "js.stripe.com", info: { tag: "button", name: "Continue", context: "" } },
    ],
  } as unknown as Tab;
  const info = await focusedForKey(page);
  expect(info !== "unknown" && info && isPurchase(info)).toBe(true);
});

test("a key on something whose closed shadow root couldn't be read isn't let through; one that was read is checked", async () => {
  const button = { tag: "button", name: "Pay", button: true, context: "" };
  const page = (closed: boolean) =>
    ({ focusAll: async () => [{ top: true, has: true, frame: false, closed, info: button }] }) as unknown as Tab;
  expect(await focusedForKey(page(true))).toBe("unknown");
  expect(await focusedForKey(page(false))).toEqual(button as never);
});

test("a page's shortcut key: Alt with what the key types (Control+Alt on a Mac), lowercased as the browser does", () => {
  expect(accessKeysOf({ key: "p", text: "p", modifiers: 1 }, 1)).toEqual(["p"]);
  expect(accessKeysOf({ key: "P", text: "P", unmodifiedText: "p", modifiers: 9 }, 1)).toEqual(["p"]);
  // Several characters typed at once are matched whole; non-ASCII keeps its case, as in the browser.
  expect(accessKeysOf({ key: "Unidentified", text: "pay", unmodifiedText: "Pay", modifiers: 1 }, 1)).toEqual(["pay"]);
  expect(accessKeysOf({ key: "É", text: "É", modifiers: 1 }, 1)).toEqual(["É"]);
  expect(accessKeysOf({ key: "m", modifiers: 3 }, 3)).toEqual(["m"]);
  expect(accessKeysOf({ key: "m", modifiers: 3 }, 1)).toEqual([]);
  expect(accessKeysOf({ key: "p", text: "p", modifiers: 2 }, 1)).toEqual([]);
  expect(accessKeysOf({ key: "ArrowLeft", modifiers: 1 }, 1)).toEqual([]);
  expect(accessKeysOf({ key: "p", text: "p" }, 1)).toEqual([]);
  // A raw key-down types nothing: its char (or a keyDown with text) is what presses.
  expect(accessKeysOf({ type: "rawKeyDown", key: "p", modifiers: 1 }, 1)).toEqual([]);
});

test("what a shortcut key presses: each match, a payment provider's frame paying; a page not read isn't let through", async () => {
  const pay = { tag: "button", name: "Continue", button: true, context: "" };
  const els = [
    { attr: "P", top: false, host: "js.stripe.com", info: pay },
    { attr: "Y", top: true, host: "shop.example", info: { ...pay, name: "Help" } },
    { attr: "x y", top: true, host: "shop.example", info: { ...pay, name: "Two keys" } },
    { attr: "q", top: true, host: "shop.example", info: { ...pay, name: "Quit" } },
  ];
  const page = (fail = false) =>
    ({
      withAttribute: async (name: string, matches: (v: string) => boolean, _fn: string, unread: () => void) => {
        if (fail) unread();
        return name === "accesskey" ? els.filter((e) => matches(e.attr)) : [];
      },
    }) as unknown as Tab;
  const found = await pressedByAccessKey(page(), ["p", "y"]);
  expect(found !== "unknown" && found.map((f) => [f.name, !!f.paymentFrame])).toEqual([
    ["Continue", true],
    ["Help", false],
  ]);
  expect(await pressedByAccessKey(page(), [])).toEqual([]);
  expect(await pressedByAccessKey(page(true), ["p"])).toBe("unknown");
});
