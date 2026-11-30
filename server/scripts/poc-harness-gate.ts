// POC (not shipped): a CDP gate between browser-harness and Chrome. The harness runs unchanged with
// BU_CDP_WS pointed here; the gate holds the only connection to Chrome and enforces what KrewBot needs:
// JavaScript only when it changes nothing, commits (send, buy, submit) held for approval, no cookie reads.
//   bun scripts/poc-harness-gate.ts            gate on ws://127.0.0.1:9444, test page on http://127.0.0.1:59920
//   then type "approve 1" (or "deny 1") on stdin to decide a held action.
const UPSTREAM = process.env.CHROME_WS ?? "ws://127.0.0.1:9222/devtools/browser";
const COMMIT =
  /\b(send|post|publish|reply|comment|message|tweet|share|submit|delete|sign up|buy|purchase|pay|order|checkout|book|reserve|subscribe|donate|transfer)\b|[$€£]\s?\d/i;
const DENY =
  /^(Network\.(getAllCookies|getCookies|setCookies?|deleteCookies|clearBrowserCookies)|Storage\.|Fetch\.|Runtime\.callFunctionOn$|Browser\.(?!getVersion$))/;

type Msg = { id?: number; method?: string; params?: any; sessionId?: string; result?: any; error?: any };
type Held = { n: number; why: string; what: string; sessionId?: string; replay: Msg[] };

let client: any; // the harness daemon's socket
let queue: Promise<unknown> = Promise.resolve();
const pending = new Map<number, (m: Msg) => void>(); // the gate's own calls
let ownId = 1_000_000_000;
const held = new Map<number, Held>();
let heldN = 0;
const skipRelease = new Set<string>(); // a held press drops its matching release

const up = new WebSocket(UPSTREAM);
// Chrome connects only once the user clicks Allow; the harness's requests wait for it.
const upOpen = new Promise((r) => (up.onopen = () => (console.log(`gate: connected to Chrome at ${UPSTREAM}`), r(undefined))));
up.onclose = () => console.log("gate: Chrome closed the connection");
up.onmessage = (e) => {
  const m: Msg = JSON.parse(String(e.data));
  if (m.id !== undefined && pending.has(m.id)) return (pending.get(m.id)!(m), void pending.delete(m.id));
  if (m.method === "Page.frameNavigated" && !m.params?.frame?.parentId) log(`page: ${m.params.frame.url}`);
  // A minimized window stops painting and taking input: focus emulation keeps the tab working like a visible one.
  if (m.method === "Target.attachedToTarget" && m.params?.targetInfo?.type === "page")
    void call("Emulation.setFocusEmulationEnabled", { enabled: true }, m.params.sessionId);
  client?.send(String(e.data));
};
const call = (method: string, params: any, sessionId?: string) =>
  new Promise<Msg>((res) => {
    const id = ownId++;
    pending.set(id, res);
    up.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
  });
const reply = (m: Msg, body: Partial<Msg>) =>
  client?.send(JSON.stringify({ id: m.id, ...body, ...(m.sessionId ? { sessionId: m.sessionId } : {}) }));
const refuse = (m: Msg, message: string) => reply(m, { error: { code: -32000, message } });
const log = (s: string) => console.log(`${new Date().toISOString().slice(11, 19)} ${s}`);

/** What an element is, read by the gate (its own call may use the page freely). */
const DESCRIBE = `function () {
  const el = this.closest('a,button,input,textarea,select,[role=button],[role=link],[contenteditable=true],[contenteditable=""]') || this;
  const name = (el.getAttribute('aria-label') || el.innerText || el.value || el.title || '').trim().replace(/\\s+/g, ' ').slice(0, 80);
  const form = el.form || el.closest('form');
  const editable = el.tagName === 'TEXTAREA' || el.isContentEditable;
  const search = (el.type === 'search') || /search|query|^q$/i.test((el.name || '') + ' ' + (el.getAttribute('aria-label') || '') + ' ' + (el.placeholder || '')) || !!(form && form.getAttribute('role') === 'search');
  return JSON.stringify({ tag: el.tagName.toLowerCase(), type: el.type || '', name, editable, search, inForm: !!form });
}`;
async function describe(sessionId: string | undefined, objectId: string) {
  const r = await call("Runtime.callFunctionOn", { objectId, functionDeclaration: DESCRIBE, returnByValue: true }, sessionId);
  return JSON.parse(r.result?.result?.value ?? "{}");
}
async function elementAt(sessionId: string | undefined, x: number, y: number) {
  const n = await call("DOM.getNodeForLocation", { x: Math.round(x), y: Math.round(y), includeUserAgentShadowDOM: false }, sessionId);
  if (!n.result?.backendNodeId) return undefined;
  const o = await call("DOM.resolveNode", { backendNodeId: n.result.backendNodeId }, sessionId);
  return o.result?.object?.objectId ? describe(sessionId, o.result.object.objectId) : undefined;
}
async function focused(sessionId: string | undefined) {
  const r = await call("Runtime.evaluate", { expression: "document.activeElement" }, sessionId);
  return r.result?.result?.objectId ? describe(sessionId, r.result.result.objectId) : undefined;
}
function hold(m: Msg, why: string, what: string, replay: Msg[]) {
  const n = ++heldN;
  held.set(n, { n, why, what, sessionId: m.sessionId, replay });
  log(`HELD #${n}: ${what} (${why}) — waiting for approval`);
  refuse(
    m,
    `KrewBot: ${what} ${why}, so it needs the user's approval. It's queued as #${n}; don't retry: you'll be told when it's approved.`,
  );
}

async function onClient(raw: string) {
  const m: Msg = JSON.parse(raw);
  const p = m.params ?? {};
  if (m.method && DENY.test(m.method))
    return (
      log(`refused ${m.method}`),
      refuse(m, `KrewBot: ${m.method} isn't allowed (cookies and page scripts with effects stay with KrewBot).`)
    );
  // shortcut: Chrome's allowlist refuses some pure reads too (getElementById, getBoundingClientRect); the agent uses querySelector / CDP instead.
  if (m.method === "Runtime.evaluate") m.params = { ...p, throwOnSideEffect: true };
  if (m.method === "Input.dispatchMouseEvent" && p.type === "mouseReleased" && skipRelease.delete(`${p.x},${p.y}`))
    return reply(m, { result: {} });
  if (m.method === "Input.dispatchMouseEvent" && p.type === "mousePressed") {
    const el = await elementAt(m.sessionId, p.x, p.y);
    if (el && !el.editable && !(el.search && el.tag !== "button") && COMMIT.test(el.name)) {
      skipRelease.add(`${p.x},${p.y}`);
      return hold(m, "commits (send, buy or submit)", `Click “${el.name}”`, [
        { method: "Input.dispatchMouseEvent", params: p, sessionId: m.sessionId },
        { method: "Input.dispatchMouseEvent", params: { ...p, type: "mouseReleased" }, sessionId: m.sessionId },
      ]);
    }
    if (el) log(`click “${el.name || el.tag}”`);
  }
  const enter = p.key === "Enter" || p.code === "Enter";
  if (m.method === "Input.dispatchKeyEvent" && p.type !== "keyUp" && (enter || p.key === " " || p.code === "Space")) {
    const el = await focused(m.sessionId);
    // Enter or Space on a button or link is a click on it.
    if (el && /^(button|a)$/.test(el.tag) && COMMIT.test(el.name))
      return hold(m, "commits (send, buy or submit)", `Press ${enter ? "Enter" : "Space"} on “${el.name}”`, [
        { method: "Input.dispatchKeyEvent", params: { ...p, type: "keyDown" }, sessionId: m.sessionId },
        { method: "Input.dispatchKeyEvent", params: { ...p, type: "keyUp" }, sessionId: m.sessionId },
      ]);
    // Enter in a box that holds a message may send it, whatever the box is called (permissions D21); fail safe.
    if (enter && el && (el.editable || (el.inForm && !el.search && el.tag !== "button" && el.tag !== "a"))) {
      return hold(m, el.editable ? "may send what's in the box" : "submits a form", `Press Enter in “${el.name || el.tag}”`, [
        { method: "Input.dispatchKeyEvent", params: { ...p, type: "keyDown" }, sessionId: m.sessionId },
        { method: "Input.dispatchKeyEvent", params: { ...p, type: "keyUp" }, sessionId: m.sessionId },
      ]);
    }
  }
  if (m.method === "Input.insertText") log(`typed ${String(p.text ?? "").length} characters`);
  if (m.method === "Page.navigate" || m.method === "Target.createTarget") log(`open ${p.url}`);
  // The assistant's tabs live in a minimized window of their own, out of the user's way (as KrewBot does today).
  if (m.method === "Target.createTarget") m.params = { ...p, newWindow: true, background: true, windowState: "minimized" };
  up.send(JSON.stringify(m));
}

Bun.serve({
  hostname: "127.0.0.1",
  port: 9444,
  fetch(req, server) {
    if (server.upgrade(req)) return;
    return new Response("gate", { status: 404 });
  },
  websocket: {
    open(ws) {
      client = ws;
      log("harness connected");
    },
    message(_ws, data) {
      // In order: a mouse press checked asynchronously mustn't be overtaken by its release.
      queue = queue
        .then(() => upOpen)
        .then(() => onClient(String(data)))
        .catch((e) => log(`gate error: ${e}`));
    },
    close() {
      client = undefined;
      log("harness disconnected");
    },
  },
});

// A test page like a chat site: a message box in a form without a method (LinkedIn's), a Send button, a search.
Bun.serve({
  hostname: "127.0.0.1",
  port: 59920,
  fetch: () =>
    new Response(
      `<!doctype html><meta charset=utf-8><title>Gate test</title><body style="font:16px system-ui;margin:30px">
<h1>Gate test</h1>
<form role=search action=/search><input name=q aria-label="Search people" placeholder="Search"><button>Search</button></form>
<form id=chat onsubmit="event.preventDefault()"><div contenteditable=true aria-label="Write a message…" style="border:1px solid #888;min-height:60px;padding:6px"></div>
<button type=button onclick="document.getElementById('out').textContent='SENT: '+document.querySelector('[contenteditable]').innerText">Send</button></form>
<p><button onclick="document.getElementById('out').textContent='opened profile'">View profile</button> <button>Buy now $10</button></p>
<p id=out>nothing sent</p>
<script>document.querySelector('[contenteditable]').addEventListener('keydown',e=>{if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();document.getElementById('out').textContent='SENT BY ENTER: '+e.target.innerText}})</script>`,
      { headers: { "content-type": "text/html" } },
    ),
});
log("gate on ws://127.0.0.1:9444, test page on http://127.0.0.1:59920 — type 'approve N' or 'deny N'");

for await (const line of console) {
  const [verb, num] = line.trim().split(/\s+/);
  const h = held.get(Number(num));
  if (!h) continue;
  held.delete(h.n);
  if (verb === "approve") {
    for (const r of h.replay) await call(r.method!, r.params, r.sessionId);
    log(`approved #${h.n}: ${h.what} — done`);
  } else log(`denied #${h.n}: ${h.what}`);
}
