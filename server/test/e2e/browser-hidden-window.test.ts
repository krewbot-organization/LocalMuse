// KrewBot's own Chrome works with its window hidden (design §14): on a Mac it paints nothing while hidden,
// and a mouse event waits for a frame (Tab.paintWhile). Through the browser-harness gate (raw CDP, as
// browser-harness sends it) the agent's clicks and wheels land at once and the page never sees DevTools;
// through take-over the live view keeps coming and the user's scroll, click, typing, hold and drag land.
// On Linux (CI) the window isn't hidden; the same checks hold, and a press still gets a frame first (a page
// just loaded on a busy machine may not have shown one).
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Browsers } from "../../src/browser/browsers.ts";
import { HarnessGate } from "../../src/browser/harness-gate.ts";
import { HIDDEN_WINDOWS, type Tab } from "../../src/browser/tab.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { until } from "../support/wait.ts";

const PAGE = `<!doctype html><title>Fixture</title>
<style>body{margin:0;height:20000px;font:16px sans-serif} #b{position:fixed;left:600px;top:380px;width:120px;height:60px}
#hold{position:fixed;left:200px;top:500px;width:200px;height:60px} #track{position:fixed;left:200px;top:650px;width:400px;height:30px}
#knob{position:absolute;left:0;top:0;width:30px;height:30px;background:#333} #f{position:fixed;left:200px;top:300px;width:300px}
#link{position:fixed;left:200px;top:200px} #fixed{position:fixed;left:20px;top:110px;margin:0;font-size:60px}
#flow{margin:800px 20px 0;font-size:60px}</style>
<a id=link href="#jumped">a link</a><input id=f><button id=b>click me</button><p id=fixed>Copyme</p>
<div id=hold>press and hold</div><div id=track><div id=knob></div></div><p id=flow>Flowing</p>
<script>
const log={clicks:0,detected:false,holds:[],drag:null}; setInterval(()=>document.body.dataset.log=JSON.stringify(log),50);
b.onclick=()=>log.clicks++;
// DevTools serializes console arguments (reading an Error's stack) only while Runtime is enabled.
setInterval(()=>{const e=new Error('probe'); Object.defineProperty(e,'stack',{get(){log.detected=true; return ''}}); console.debug(e)},200);
let t0=0; hold.onmousedown=()=>t0=performance.now(); hold.onmouseup=()=>log.holds.push(Math.round(performance.now()-t0));
let dragging=false; knob.onmousedown=()=>dragging=true;
addEventListener('mousemove',(e)=>{if(dragging) knob.style.left=Math.max(0,Math.min(370,e.clientX-215))+'px'});
addEventListener('mouseup',()=>{if(dragging){dragging=false; log.drag=parseInt(knob.style.left)}});
</script>`;

// A frame with a line of text and a field, shown twice: same-site, and cross-site ("localhost", its own process).
const INNER = `<!doctype html><style>body{margin:0}</style>
<p style="position:absolute;left:10px;top:10px;margin:0;width:200px;height:40px">Just text</p>
<input style="position:absolute;left:10px;top:100px;width:200px;height:30px">`;
const FRAMES = (port: number) => `<!doctype html><title>Frames</title>
<style>body{margin:0} iframe{position:fixed;left:0;border:0;width:400px;height:200px}</style>
<iframe src="/inner" style="top:0"></iframe><iframe src="http://localhost:${port}/inner" style="top:250px"></iframe>`;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req): Response => {
    const path = new URL(req.url).pathname;
    const body: string = path === "/inner" ? INNER : path === "/frames" ? FRAMES(server.port!) : PAGE;
    return new Response(body, { headers: { "content-type": "text/html" } });
  },
});
const dir = mkdtempSync(join(tmpdir(), "browser-hidden-"));
const db = openDatabase(join(dir, "db.sqlite"));
const browsers = new Browsers({ profileDir: join(dir, "profile"), events: new EventHub(db), engine: () => "chromium" });
const gate = new HarnessGate(browsers);
let id: string;
let page: Tab;
let ws: WebSocket;
let session: string;

/** A CDP call through the gate, as browser-harness makes it. */
let next = 0;
const waiting = new Map<number, (m: { result?: unknown; error?: { message: string } }) => void>();
function cdp<T = unknown>(method: string, params: object = {}, sessionId?: string): Promise<T> {
  const n = ++next;
  ws.send(JSON.stringify({ id: n, method, params, ...(sessionId && { sessionId }) }));
  return new Promise((ok, fail) => waiting.set(n, (m) => (m.error ? fail(new Error(m.error.message)) : ok(m.result as T))));
}
const timed = async (f: () => Promise<unknown>) => {
  const t = Date.now();
  await f();
  return Date.now() - t;
};
const pageLog = async () => JSON.parse((await page.evaluate(() => document.body.dataset.log ?? "{}")) as string);
const value = <T>(js: string) => page.evaluate(new Function(`return ${js}`) as () => T);

beforeAll(async () => {
  browsers.start();
  gate.hooks = {
    open: (chatId: string, url: string) => browsers.openPage(chatId, url),
    approve: async () => undefined,
    masks: async () => [],
    typeVault: async (_c: string, _i: string, _p: unknown, text: string) => ({ text }),
  } as unknown as HarnessGate["hooks"];
  // On whenever browser-harness is installed, never under bun test: the test is the harness here.
  Object.defineProperty(gate, "available", { get: () => true });
  gate.start();
  ({ id, page } = await browsers.openPage("chat", `http://127.0.0.1:${server.port}/`));
  await page.waitForLoad("load");
  ws = new WebSocket(gate.envFor("chat").BU_CDP_WS!);
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id) waiting.get(m.id)?.(m);
  };
  await new Promise((ok) => (ws.onopen = ok));
  ({ sessionId: session } = await cdp<{ sessionId: string }>("Target.attachToTarget", {
    targetId: page.targetId,
    flatten: true,
  }));
}, 60_000);
afterAll(async () => {
  ws?.close();
  try {
    await browsers.stop();
  } finally {
    db.close();
    void server.stop(true);
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

test("the page never sees DevTools: no webdriver flag, and Runtime.enable stops at the gate", async () => {
  await cdp("Runtime.enable", {}, session);
  await Bun.sleep(800);
  expect(await value("navigator.webdriver")).toBe(false);
  expect((await pageLog()).detected).toBe(false);
});

test("the agent's click and wheels land at once", async () => {
  const mouse = (type: string, x: number, y: number, extra = {}) =>
    cdp("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1, ...extra }, session);
  // Clicked about a second after the load, before anything looked at the page: on a loaded machine (CI) the
  // page's first frame may not be shown yet, and Chrome dropped the press unless the gate painted one first.
  const click = await timed(async () => {
    await mouse("mousePressed", 660, 410);
    await mouse("mouseReleased", 660, 410);
  });
  await Bun.sleep(200);
  expect((await pageLog()).clicks).toBe(1);
  expect(click).toBeLessThan(2000);
  for (let i = 0; i < 5; i++) {
    const y0 = await value<number>("scrollY");
    // Without a frame a wheel never resolves (it timed out at 5 s, unscrolled).
    const t = await timed(() => mouse("mouseWheel", 640, 450, { button: "none", deltaX: 0, deltaY: 600 }));
    await Bun.sleep(150);
    expect(t).toBeLessThan(2000);
    expect((await value<number>("scrollY")) - y0).toBe(600);
  }
});

test("taking over: the live view keeps coming; scroll, click, typing, hold and drag land", async () => {
  await page.evaluate(() => scrollTo(0, 0));
  let frames = 0;
  const stop = await browsers.watch(id, "w", () => (frames++, true));
  try {
    if (HIDDEN_WINDOWS) frames = 0;
    await Bun.sleep(2000);
    // A hidden window (the Mac) paints nothing: screenshots keep the still page coming. A window that paints
    // (Linux) sends its first picture (counted from the watch) and then a frame per change, nothing while the
    // page is still (2026-12-04: screenshots of a still page throttled a hosted machine); the scroll below
    // checks the changes come.
    expect(frames).toBeGreaterThanOrEqual(HIDDEN_WINDOWS ? 3 : 1);
    browsers.setTakenOver(id, true);

    expect(await timed(() => browsers.input(id, { kind: "scroll", x: 640, y: 450, deltaY: 800 }))).toBeLessThan(2000);
    await Bun.sleep(200);
    expect(await value("scrollY")).toBe(800);
    await browsers.input(id, { kind: "scroll", x: 640, y: 450, deltaY: -800 });
    await Bun.sleep(200);

    expect(await timed(() => browsers.input(id, { kind: "click", x: 230, y: 208 }))).toBeLessThan(2000);
    await Bun.sleep(200);
    expect(await value("location.hash")).toBe("#jumped");

    await browsers.input(id, { kind: "click", x: 300, y: 310 });
    await browsers.input(id, { kind: "text", text: "hello krewbot" });
    expect(await value("document.getElementById('f').value")).toBe("hello krewbot");

    frames = 0;
    await browsers.input(id, { kind: "scroll", x: 640, y: 450, deltaY: 1 });
    await until("the change's frames", () => frames >= 2);

    // A 2 s press and hold arrives as one; a slider dragged to its end gets there (captcha-like).
    await browsers.input(id, { kind: "down", x: 300, y: 530 });
    await Bun.sleep(2000);
    await browsers.input(id, { kind: "up", x: 300, y: 530 });
    await Bun.sleep(150);
    const [held] = (await pageLog()).holds;
    expect(held).toBeGreaterThan(1800);
    expect(held).toBeLessThan(3500);
    await browsers.input(id, { kind: "down", x: 215, y: 665 });
    for (let x = 225; x <= 585; x += 40) await browsers.input(id, { kind: "move", x, y: 665 });
    await browsers.input(id, { kind: "up", x: 585, y: 665 });
    await Bun.sleep(150);
    expect((await pageLog()).drag).toBeGreaterThanOrEqual(360);

    expect(browsers.handBack(id, "button").note).toMatch(/typed 13 characters/);
  } finally {
    stop();
  }
}, 30_000);

// Past a fixed paragraph's end Chrome extends the selection to whatever is nearest, as with a real mouse:
// not ours to check.
test("a drag selects text", async () => {
  browsers.setTakenOver(id, true);
  const drag = async (sel: string, to: (r: DOMRect) => number) => {
    await page.evaluate(() => getSelection()!.removeAllRanges());
    // The text's own box (a block paragraph's spans the page).
    const r = JSON.parse(
      await value<string>(
        `(() => { const g = document.createRange(); g.selectNodeContents(document.querySelector('${sel}')); return JSON.stringify(g.getBoundingClientRect()) })()`,
      ),
    );
    const y = Math.round(r.top + r.height / 2);
    const end = Math.round(to(r));
    await browsers.input(id, { kind: "down", x: r.left + 3, y });
    for (let i = 1; i <= 5; i++) await browsers.input(id, { kind: "move", x: Math.round(r.left + 3 + ((end - r.left - 3) * i) / 5), y });
    await browsers.input(id, { kind: "up", x: end, y });
    await Bun.sleep(200);
    return value<string>("getSelection().toString().trim()");
  };
  expect(await drag("#fixed", (r) => r.right - 10)).toBe("Copyme");
  await page.evaluate(() => document.getElementById("flow")!.scrollIntoView({ block: "center" }));
  await Bun.sleep(200);
  expect(await drag("#flow", (r) => r.right + 100)).toBe("Flowing");
  browsers.handBack(id, "button");
}, 30_000);

// The iPhone shows its keyboard after a tap only when the page takes typing: a tap in a frame (a captcha, an
// embedded form, an ad) on anything but a field doesn't raise it, same-site or cross-site (2026-12-05: every
// tap on a sweepstakes page raised a keyboard that couldn't be dismissed).
test("a tap takes typing only on a field, inside frames too", async () => {
  const { id: framed, page: tab } = await browsers.openPage("chat", `http://127.0.0.1:${server.port}/frames`);
  try {
    const hosts = async () => (await tab.evaluateAll(() => location.host)).join(" ");
    for (let i = 0; i < 100 && !(await hosts()).includes("localhost"); i++) await Bun.sleep(100);
    browsers.setTakenOver(framed, true);
    const tap = async (x: number, y: number) => (await browsers.input(framed, { kind: "click", x, y })).typing;
    expect(await tap(50, 30)).toBe(false);
    expect(await tap(50, 115)).toBe(true);
    expect(await tap(50, 280)).toBe(false);
    expect(await tap(50, 365)).toBe(true);
    expect(await tap(600, 500)).toBe(false);
  } finally {
    await browsers.close(framed);
  }
}, 30_000);
