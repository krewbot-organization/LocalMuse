// POC check (not shipped): the real HarnessGate, with KrewBot's own Chrome and a stub approval, driven by the
// installed browser-harness on a local page shaped like LinkedIn's chat: the box and Send inside a frame.
//   bun scripts/poc-gate-check.ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Browsers } from "../src/browser/browsers.ts";
import { HarnessGate } from "../src/browser/harness-gate.ts";

const page = (body: string) =>
  new Response(`<!doctype html><meta charset=utf-8><body style="font:16px system-ui;margin:20px">${body}`, {
    headers: { "content-type": "text/html" },
  });
const site = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path === "/chat")
      return page(`<div contenteditable=true aria-label="Write a message…" style="border:1px solid #888;min-height:50px"></div>
<button onclick="parent.postMessage('SENT: '+document.querySelector('[contenteditable]').innerText,'*')">Send</button>
<script>document.querySelector('[contenteditable]').addEventListener('keydown',e=>{if(e.key==='Enter'){e.preventDefault();parent.postMessage('SENT BY ENTER: '+e.target.innerText,'*')}})</script>`);
    return page(`<h1>Messages</h1><p><button onclick="out.textContent='opened'">Send a message to Ana Rossi</button> <button>Book your next trip</button> <button>Yes, book and pay for ticket</button></p>
<iframe src="/chat" style="width:500px;height:160px"></iframe><p id=out>nothing sent</p>
<script>addEventListener('message',e=>out.textContent=e.data)</script>`);
  },
});
const asked: string[] = [];
const browsers = new Browsers({
  profileDir: mkdtempSync(join(tmpdir(), "gate-check-")),
  events: { publish() {} } as any,
  engine: () => "chrome",
});
const gate = new HarnessGate(browsers);
gate.hooks = {
  open: (chatId, url) => browsers.openPage(chatId, url),
  // The first ask of an action is queued; the same action again counts as approved (as after a card's Approve).
  approve: async (_c, _id, _p, verb, info) => {
    const what = `${verb} “${info.name}”`;
    if (asked.includes(what)) return undefined;
    asked.push(what);
    return `KrewBot: queued as #${asked.length}`;
  },
  masks: async () => [],
  typeVault: async () => "no vault here",
};
gate.start();
const env = { ...process.env, ...gate.envFor("chat1"), BU_NAME: "gatecheck" };
const run = async (py: string) => {
  const proc = Bun.spawn(["browser-harness"], { stdin: Buffer.from(py), env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
  return { stdout, stderr };
};
const r = await run(`
import time
new_tab("${site.url}"); wait_for_load(); time.sleep(1)
def box(sel, frame=False):
    root = cdp("DOM.getDocument", depth=-1, pierce=True)["root"]
    def find(n):
        if n.get("nodeName") == "IFRAME" and frame: return n.get("contentDocument")
        for c in n.get("children", []):
            f = find(c)
            if f: return f
        return None
    doc = find(root) if frame else root
    n = cdp("DOM.querySelector", nodeId=doc["nodeId"], selector=sel)["nodeId"]
    q = cdp("DOM.getBoxModel", nodeId=n)["model"]["content"]; return sum(q[0::2])/4, sum(q[1::2])/4
def tryit(label, f):
    try: f(); print(f"{label:40} went through")
    except Exception as e: print(f"{label:40} -> {str(e)[:90]}")
    time.sleep(0.5)
out = lambda: js("document.querySelector('#out').innerText")
tryit("click 'Send a message to Ana Rossi'", lambda: click_at_xy(*box("button")))
print("   page:", out())
tryit("click 'Book your next trip'", lambda: click_at_xy(*box("button:nth-child(2)")))
tryit("click 'Yes, book and pay for ticket'", lambda: click_at_xy(*box("button:nth-child(3)")))
tryit("click the box inside the frame", lambda: click_at_xy(*box("[contenteditable]", True)))
tryit("type", lambda: type_text("ciao"))
tryit("Enter in the box inside the frame", lambda: press_key("Enter"))
tryit("click Send inside the frame", lambda: click_at_xy(*box("button", True)))
print("   page:", out())
tryit("approved: click Send again", lambda: click_at_xy(*box("button", True)))
time.sleep(0.5)
print("   page:", out())
`);
console.log(r.stdout || r.stderr.slice(-1500));
console.log("asked:", asked);
await browsers.stop();
process.exit(0);
