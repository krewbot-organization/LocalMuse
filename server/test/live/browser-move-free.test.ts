// Opt-in: a free model mid-task on a multi-step site (search, choose, fill a form) when its browser moves to the
// browser machine (this machine throttled): it finishes the task with nobody writing to it. The real server and
// OpenCode, the real model, Chromium both here and as the stand-in browser machine, a local site.
//   KREWBOT_LIVE_FREE=1 bun test ./test/live/browser-move-free.test.ts
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { downloadedChromium, VIEWPORT } from "../../src/browser/browsers.ts";
import { chromeSandboxWorks, launchChrome } from "../../src/browser/chrome.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

const live = process.env.KREWBOT_LIVE_FREE ? test : test.skip;
const dir = mkdtempSync(join(tmpdir(), "browser-move-free-"));

const LAMPS = [
  ["1", "Green desk lamp", "$40"],
  ["2", "Blue desk lamp", "$35"],
  ["3", "Blue floor lamp", "$90"],
] as const;
const site = {
  seen: [] as string[],
  done: undefined as { item: string; name: string; city: string } | undefined,
  server: Bun.serve({
    port: 0,
    fetch: (req) => {
      const u = new URL(req.url);
      // Only the browser's visits count (not a command's).
      if (/Chrome/.test(req.headers.get("user-agent") ?? "")) site.seen.push(u.pathname);
      const html = (title: string, body: string) =>
        new Response(`<!doctype html><html><head><title>${title} · Lamp shop</title></head><body>${body}</body></html>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      const q = u.searchParams;
      switch (u.pathname) {
        case "/":
          return html(
            "Home",
            `<h1>Lamp shop</h1><form action="/search"><input name="q" aria-label="Search"><button>Search</button></form>`,
          );
        case "/search":
          return html(
            "Results",
            `<h1>Results for ${q.get("q") ?? ""}</h1><ul>${LAMPS.map(([id, name, price]) => `<li><a href="/item/${id}">${name}</a> ${price}</li>`).join("")}</ul>`,
          );
        case "/details": {
          const item = LAMPS.find(([id]) => id === q.get("item"));
          return html(
            "Delivery details",
            `<h1>Delivery details for the ${item?.[1]}</h1><form action="/saved"><input type="hidden" name="item" value="${item?.[0]}">
             <label>Your name <input name="name"></label><label>City <input name="city"></label><button>Continue</button></form>`,
          );
        }
        case "/saved":
          site.done = { item: q.get("item") ?? "", name: q.get("name") ?? "", city: q.get("city") ?? "" };
          return html("Saved", `<h1>Delivery details saved</h1><p>Nothing more to do.</p>`);
      }
      const item = LAMPS.find(([id]) => u.pathname === `/item/${id}`);
      if (item) return html(item[1], `<h1>${item[1]}</h1><p>${item[2]}</p><a href="/details?item=${item[0]}">Choose this lamp</a>`);
      return new Response("not found", { status: 404 });
    },
  }),
};

/** The browser machine, as the server sees it: a session moves there once the agent is on an item page. */
const machine = {
  moved: 0,
  open: async () => undefined,
  local: <E>(e: E) => e,
  wantsMove: () => machine.moved === 0 && site.seen.some((p) => p.startsWith("/item/")),
  ready: async () => ({
    open: async () => {
      machine.moved++;
      const exe = await downloadedChromium();
      return launchChrome(join(dir, "machine"), { exe, viewport: VIEWPORT, sandbox: chromeSandboxWorks(), hosted: true });
    },
    cancel: () => {},
  }),
};

let t: TestServer;
let looking: ReturnType<typeof setInterval> | undefined;
beforeAll(async () => {
  if (!process.env.KREWBOT_LIVE_FREE) return;
  t = await startTestServer({ browserMachine: machine, onMac: false });
  // The server's own 10-second look only runs with its background work (off in tests), and a fast model goes from
  // the item page to the form in a few seconds: looked at here, often.
  looking = setInterval(() => void t.app.services.browsers.maybeMove().catch(() => {}), 300);
  await t.host.call("settings.setModel", { provider: "opencode-free" });
  await t.host.call("settings.setBrowser", { engine: "chromium" });
}, 60_000);
afterAll(async () => {
  clearInterval(looking);
  await t?.stop();
  site.server.stop(true);
  rmSync(dir, { recursive: true, force: true });
}, 30_000);

live(
  "moved mid-task, the agent carries on by itself and finishes it",
  async () => {
    const chat = (await t.host.call("chats.create", { title: "Lamp" })).chat.id;
    // Sent, not waited on: the task's one message; the rest is up to the agent.
    await t.host.call("messages.send", {
      chatId: chat,
      text: `On the lamp shop at ${site.server.url}, search for "lamp", open the Blue desk lamp, choose it, and fill in the delivery details with the name Alex Doe and the city Springfield, then press Continue. Use the browser for all of it. Don't ask me anything.`,
    });
    try {
      await until("the delivery details saved", () => site.done, 8 * 60_000);
    } finally {
      // What happened, for a failure's reading: the site's path, the move, each chat's messages in short.
      const store = t.app.services.chats;
      console.log(`moved ${machine.moved}; site path: ${site.seen.join(" ")}`);
      for (const id of [chat, ...store.workers().map((w) => w.id)])
        for (const m of store.listMessages(id, { limit: 200 }).messages)
          for (const p of m.parts)
            console.log(`${id.slice(0, 6)} ${m.author} ${p.type}: ${JSON.stringify(p).replace(/\s+/g, " ").slice(0, 400)}`);
    }
    expect(machine.moved).toBe(1);
    expect(site.done).toEqual({ item: "2", name: "Alex Doe", city: "Springfield" });
    // The agent heard about the move in a tool result (its own chat's or its worker's), and nobody wrote to it.
    const store = t.app.services.chats;
    const told: string[] = [];
    let userMessages = 0;
    for (const id of [chat, ...store.workers().map((w) => w.id)])
      for (const m of store.listMessages(id, { limit: 200 }).messages) {
        if (m.author === "user" && id === chat) userMessages++;
        for (const p of m.parts) if (p.type === "tool" && JSON.stringify(p).includes("moved your browsers")) told.push(id);
      }
    console.log(`site path: ${site.seen.join(" ")}\ntold in: ${told.join(", ")}`);
    expect(told.length).toBeGreaterThan(0);
    expect(userMessages).toBe(1);
  },
  10 * 60_000,
);
