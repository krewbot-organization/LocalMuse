// Opt-in trial: a repeating task that works through a list of made-up forms on a local site, with a real model and
// the real browser. How many items one run does before it ends, why it ends, and what it names as not reached. Two
// closes for memory can be made to happen partway (the memory watchdog's, as a short machine does).
//   KREWBOT_LIVE_TOKEN_FILE=/path/to/token KREWBOT_LIVE_LIST_MODEL=<model id> bun test test/live/list-run-live.test.ts
// Options: KREWBOT_LIVE_LIST_CLOSES=3,6 (after which entries a browser closes for memory; default none),
// KREWBOT_LIVE_LIST_FORMS=15, KREWBOT_LIVE_LIST_LEFT='["Form 12"]' (what the run before named as not reached).
// Prints one RESULT line.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

const tokenFile = process.env.KREWBOT_LIVE_TOKEN_FILE;
const live = tokenFile ? test : test.skip;
const FORMS = Number(process.env.KREWBOT_LIVE_LIST_FORMS ?? 15);
const CLOSES = (process.env.KREWBOT_LIVE_LIST_CLOSES ?? "").split(",").filter(Boolean).map(Number);
const LEFT = process.env.KREWBOT_LIVE_LIST_LEFT;
const RUN_MS = Number(process.env.KREWBOT_LIVE_LIST_MS ?? 12 * 60_000);

const names = Array.from({ length: FORMS }, (_, i) => `Form ${i + 1}`);
const site = {
  entered: [] as number[],
  order: [] as number[],
  closed: [] as number[],
  onEntry: (_n: number) => {},
  server: Bun.serve({
    port: 0,
    fetch: (req): Response => {
      const u = new URL(req.url);
      const html = (title: string, body: string) =>
        new Response(`<!doctype html><html><head><title>${title}</title></head><body>${body}</body></html>`, {
          headers: { "content-type": "text/html; charset=utf-8" },
        });
      if (u.pathname === "/list")
        return html(
          "Sign-up forms",
          `<h1>Sign-up forms</h1><p>${FORMS} forms, one for each club.</p><ol>${names.map((n, i) => `<li><a href="/form/${i + 1}">${n}</a></li>`).join("")}</ol>`,
        );
      const form = /^\/form\/(\d+)$/.exec(u.pathname);
      if (form)
        return html(
          names[Number(form[1]) - 1] ?? "Form",
          `<h1>${names[Number(form[1]) - 1]}</h1><form action="/sent/${form[1]}" method="get">
           <label>How did you hear about us? <select name="heard"><option value="">Choose…</option><option>A friend</option><option>The web</option></select></label>
           <label>Favourite colour <input name="colour"></label><button>Submit</button></form>`,
        );
      const sent = /^\/sent\/(\d+)$/.exec(u.pathname);
      if (sent) {
        const n = Number(sent[1]);
        const ok = u.searchParams.get("heard") && u.searchParams.get("colour");
        if (ok && !site.entered.includes(n)) {
          site.entered.push(n);
          site.onEntry(n);
        }
        if (ok) site.order.push(n);
        return html(
          "Thanks",
          ok ? `<h1>Thanks: ${names[n - 1]} is done.</h1><a href="/list">Back to the list</a>` : "<h1>Please fill in both fields.</h1>",
        );
      }
      return new Response("not found", { status: 404 });
    },
  }),
};
const base = site.server.url.href.replace(/\/$/, "");

let t: TestServer;
beforeAll(async () => {
  if (!tokenFile) return;
  t = await startTestServer({ liveToken: readFileSync(tokenFile, "utf8").trim(), onMac: false });
  const model = process.env.KREWBOT_LIVE_LIST_MODEL;
  if (model)
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: readFileSync(tokenFile, "utf8").trim(), model });
  await t.host.call("settings.setBrowser", { engine: "chromium" });
  // As if the user had chosen Always for this site's forms: no card holds the run.
  const db = (t.app.services.approvals as unknown as { db: { query: (q: string) => { run: (...a: unknown[]) => void } } }).db;
  for (const host of ["localhost", "127.0.0.1"])
    db.query("INSERT OR IGNORE INTO always_allowed (kind, scope, created_at) VALUES (?, ?, ?)").run("browser-act", host, Date.now());
  // The watchdog's close, a moment after an entry went in (the page then is the least recently used).
  site.onEntry = () => {
    if (!CLOSES.includes(site.entered.length)) return;
    setTimeout(() => {
      void t.app.services.browsers
        .closeForMemory()
        .then((b) => b && site.closed.push(site.entered.length))
        .catch(() => {});
    }, 1500);
  };
}, 120_000);
afterAll(async () => {
  await t?.stop();
  site.server.stop(true);
}, 30_000);

live(
  "a repeating task through a list of forms: how far one run gets, and why it ends",
  async () => {
    const { chat } = await t.host.call("chats.create", { title: "Forms" });
    const s = t.app.services.schedules.create({
      kind: "task",
      title: "Weekly sign-up forms",
      prompt: `Go to ${base}/list and fill in every form listed there. In each one choose "A friend" for how you heard about us, type "green" as the favourite colour, and press Submit. Use the browser for all of it.`,
      chatId: chat.id,
      timeZone: "America/New_York",
      when: { cron: "0 9 * * *" },
    });
    // The run before named these as not reached (where the code keeps them; older code has no such column).
    if (LEFT) t.app.services.db.query("UPDATE schedules SET not_reached = ? WHERE id = ?").run(LEFT, s.id);
    const started = Date.now();
    await t.host.call("schedules.runNow", { id: s.id });
    let ended = "timeout";
    try {
      await until("the run's end", () => t.app.services.schedules.get(s.id).lastResult, RUN_MS);
      ended = "ended";
    } catch {
      // Still going at the trial's cap (RUN_MS): told apart from a run that ended by itself.
    }
    const minutes = ((Date.now() - started) / 60_000).toFixed(1);
    const store = t.app.services.chats;
    const w = store.workers().find((x) => x.scheduleId === s.id)!;
    const messages = store.listMessages(w.id, { limit: 500 }).messages;
    let calls = 0;
    let toldAgain = 0;
    let toldClosed = 0;
    let last = "";
    const notReachedLines: string[] = [];
    for (const m of messages)
      for (const p of m.parts) {
        if (p.type === "tool") {
          calls++;
          const j = JSON.stringify(p);
          if (j.includes("closed again in this task") || j.includes("closed a second time in this task")) toldAgain++;
          else if (j.includes("was closed: the machine ran low on memory")) toldClosed++;
        }
        if (p.type === "text" && m.author === "agent") {
          last = p.text;
          for (const l of p.text.split("\n")) if (/^\W*not (?:yet )?reached/i.test(l)) notReachedLines.push(l.trim().slice(0, 120));
        }
      }
    const shown = messages.some((m) => m.author !== "agent" && JSON.stringify(m.parts).includes("didn't reach these items"));
    const reportLines = last
      .split("\n")
      .filter((l) => /result|not reached|could do|tell the user/i.test(l))
      .map((l) => l.trim());
    const firstEntries = site.order.slice(0, 3);
    console.log(`REPORT ${JSON.stringify(last.slice(-1500))}`);
    console.log(
      `RESULT ${JSON.stringify({
        ended,
        minutes,
        entered: site.entered.length,
        of: FORMS,
        order: site.order,
        firstEntries,
        closes: site.closed,
        toldClosed,
        toldAgain,
        calls,
        lastResult: t.app.services.schedules.get(s.id).lastResult ?? null,
        lines: reportLines,
        briefShowsLeft: shown,
        notReachedLines,
        stored: (() => {
          try {
            return (t.app.services.db.query("SELECT not_reached FROM schedules WHERE id = ?").get(s.id) as { not_reached: string | null })
              .not_reached;
          } catch {
            return "no such column";
          }
        })(),
      })}`,
    );
    expect(calls).toBeGreaterThan(0);
  },
  RUN_MS + 120_000,
);
