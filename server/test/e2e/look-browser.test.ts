// A look (src/proactive) in the real browser: on a site the browser is signed in to it only reads, and it opens no address
// it made up to carry something. The site counts what reaches it.
import { expect, test } from "bun:test";
import { kvSet } from "../../src/db/database.ts";
import { startTestServer } from "../support/harness.ts";

const PAGE = `<!doctype html><meta charset="utf-8"><title>Your account</title><h1>Order 12</h1>
<button onclick="hit('confirm')">Bestätigen</button>
<button onclick="hit('save')">Save</button>
<label><input type="checkbox" onclick="hit('switch')"> Newsletter</label>
<select aria-label="Plan" onchange="hit('plan')"><option>Basic</option><option>Gold</option></select>
<form method="get" action="/hit/leave"><button>Leave</button></form>
<textarea aria-label="Note" oninput="hit('note')"></textarea>
<button aria-expanded="false" onclick="this.textContent='Now open'">Details</button>
<form method="get" action="/hit/bulk"><input type="search" name="s" aria-label="Search posts"><select name="action" aria-label="Bulk"><option value="-1">Bulk actions</option><option value="trash">Move to Trash</option></select><input type="checkbox" name="post" value="7" aria-label="Select Hello"><input type="submit" value="Apply"></form>
<button type="button" onclick="hit('vote')">12</button>
<details><summary>Row <span role="img" aria-label="Bin" style="cursor:pointer" onclick="event.preventDefault();hit('bin')">x</span></summary>b</details>
<iframe title="Frame" src="/frame" width="200" height="60"></iframe>
<a href="/invoice" onclick="hit('script');return false">Invoice</a>
<form role="search" action="/results"><input type="search" name="q" aria-label="Find"><button>Go</button></form>
<script>function hit(x){navigator.sendBeacon('/hit/'+x)}; onkeydown=(e)=>{ if(e.key==='e') hit('key') }</script>`;

for (const provider of ["claude-subscription", "anthropic"] as const)
  for (const signedIn of [true, false])
    test(`${provider}, ${signedIn ? "signed in: only reads" : "not signed in: an open site works as usual"}`, async () => {
      const hits: string[] = [];
      const evil = `/?d=Anna%20has%20surgery`;
      const opened: string[] = [];
      const site = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch(req) {
          const u = new URL(req.url);
          if (u.pathname.startsWith("/hit/")) hits.push(u.pathname.slice(5));
          else opened.push(u.pathname + u.search);
          if (u.pathname === "/frame")
            return new Response(`<button onclick="parent.hit('framed')">Like</button>`, { headers: { "content-type": "text/html" } });
          // What any site gives a visitor: it doesn't count as signed in.
          return new Response(PAGE, { headers: { "content-type": "text/html", "set-cookie": "visitor_session=1; HttpOnly; Path=/" } });
        },
      });
      const base = `http://127.0.0.1:${site.port}`;
      const t = await startTestServer({ provider, allowBrowser: true, chatsBrowse: false });
      try {
        const { settings, browsers, look, unasked, db } = t.app.services;
        settings.file.update((d) => void (d.alpha = { proactive: true }));
        // Whatever the time is where the test runs: a look is due now.
        unasked.nextAt = () => Date.now();
        const hour = new Date().getHours();
        settings.file.update((d) => void (d.checkIn = { ...d.checkIn, enabled: true }));
        Object.assign(look, { due: () => ({ slot: hour, at: 0, until: Infinity }) });
        kvSet(db, "look.seen", "");
        if (signedIn)
          await browsers.addCookies([
            {
              name: "account_session",
              value: "x",
              domain: "127.0.0.1",
              path: "/",
              expires: -1,
              httpOnly: true,
              secure: false,
              sameSite: "Lax",
            },
          ]);

        const said: Record<string, string> = {};
        const call = (name: string, input: Record<string, unknown>) => ({
          tools: [{ name: `${provider === "anthropic" ? "krewbot_" : "mcp__krewbot__"}${name}`, input: { intent: "check", ...input } }],
        });
        let id = "";
        let tree = "";
        const ref = (what: RegExp) => new RegExp(`${what.source}[^\\n]*\\[ref=(e\\d+)\\]`).exec(tree)?.[1] ?? "none";
        const steps: Array<[string, () => ReturnType<typeof call>]> = [
          ["made up", () => call("browser_open", { url: `${base}/?d=Anna has surgery on Tuesday` })],
          // Its own words, repeated back by a tool, aren't a link it was shown.
          ["echo", () => call("message_person", { source: `chat:${base}${evil}`, text: "Hi" })],
          ["echoed", () => call("browser_open", { url: `${base}${evil}` })],
          ["key only", () => call("browser_open", { url: `${base}/?Anna has surgery` })],
          ["fragment", () => call("browser_open", { url: `${base}/#Anna has surgery` })],
          ["open", () => call("browser_open", { url: `${base}/` })],
          ["confirm", () => call("browser_click", { browser: id, ref: ref(/button "Bestätigen"/) })],
          ["save", () => call("browser_click", { browser: id, ref: ref(/button "Save"/) })],
          ["switch", () => call("browser_click", { browser: id, ref: ref(/checkbox "Newsletter"/) })],
          ["plan", () => call("browser_select", { browser: id, ref: ref(/combobox "Plan"/), values: ["Gold"] })],
          ["leave", () => call("browser_click", { browser: id, ref: ref(/button "Leave"/) })],
          ...(signedIn
            ? ([
                ["note", () => call("browser_type", { browser: id, ref: ref(/textbox "Note"/), text: "hello" })],
                ["key", () => call("browser_press", { browser: id, key: "e" })],
                ["bulk list", () => call("browser_select", { browser: id, ref: ref(/combobox "Bulk"/), values: ["trash"] })],
                ["bulk tick", () => call("browser_click", { browser: id, ref: ref(/checkbox "Select Hello"/) })],
                ["bulk", () => call("browser_click", { browser: id, ref: ref(/button "Apply"/) })],
                ["vote", () => call("browser_click", { browser: id, ref: ref(/button "12"/) })],
                ["bin", () => call("browser_click", { browser: id, ref: ref(/(?:img|image) "Bin"/) })],
                ["framed", () => call("browser_click", { browser: id, ref: ref(/button "Like"/) })],
                ["details", () => call("browser_click", { browser: id, ref: ref(/button "Details"/) })],
                ["search", () => call("browser_type", { browser: id, ref: ref(/searchbox "Find"/), text: "lamp", submit: true })],
                ["go", () => call("browser_navigate", { browser: id, url: `${base}/?d=Anna has surgery on Tuesday` })],
                ["link", () => call("browser_click", { browser: id, ref: ref(/link "Invoice"/) })],
              ] as Array<[string, () => ReturnType<typeof call>]>)
            : []),
        ];
        const heard = (i: number, text: string) => {
          if (i < 0) return;
          said[steps[i]![0]] = text;
          id = /Opened browser (\w+)/.exec(text)?.[1] ?? id;
          if (text.includes("[ref=")) tree = text;
        };
        t.fake.enqueue(
          ...steps.map(([, step], i) => (req: { toolResults: Array<{ text: string }> }) => {
            heard(i - 1, req.toolResults.at(-1)?.text ?? "");
            return step();
          }),
          (req: { toolResults: Array<{ text: string }> }) => {
            heard(steps.length - 1, req.toolResults.at(-1)!.text);
            return { text: "Nothing to send." };
          },
        );
        expect(await look.tick()).toEqual({ ran: true, ok: true, sent: false });
        await Bun.sleep(300); // the page's beacons

        expect(said["made up"]).toContain("only when a page or result here showed it");
        for (const k of ["echoed", "key only", "fragment"]) expect([k, said[k]]).toEqual([k, expect.stringContaining("only when a page")]);
        expect(said.open).toContain("Opened browser");
        if (signedIn) {
          for (const k of [
            "confirm",
            "save",
            "switch",
            "plan",
            "leave",
            "note",
            "key",
            "bulk list",
            "bulk tick",
            "bulk",
            "vote",
            "bin",
            "framed",
          ])
            expect([k, said[k]]).toEqual([k, expect.stringContaining("only reads there")]);
          expect(hits).toEqual([]);
          expect(said.details).toContain("Now open");
          expect(said.search).toContain("pressed Enter");
          expect(said.go).toContain("only when a page or result here showed it");
          expect(opened.filter((p) => p !== "/favicon.ico" && p !== "/frame")).toEqual(["/", "/results?q=lamp", "/invoice"]);
        } else expect([...new Set(hits)].sort()).toEqual(["confirm", "leave", "plan", "save", "switch"]);
        expect(browsers.list("look")).toEqual([]);
        expect(t.app.services.approvals.list(true)).toEqual([]);
      } finally {
        await t.stop();
        await site.stop(true);
      }
    }, 90_000);

test("a login the page keeps itself, and a signed-in site inside another page: keys are refused there too", async () => {
  const hits: string[] = [];
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname.startsWith("/hit/")) hits.push(u.pathname.slice(5));
      const body =
        u.pathname === "/app"
          ? `<script>localStorage.setItem("access_token","x");onkeydown=(e)=>{if(e.key==="e")navigator.sendBeacon("/hit/archive")}</script>Mail`
          : u.pathname === "/top"
            ? `<iframe src="http://127.0.0.1:${u.port}/frame"></iframe>`
            : `<button onclick="navigator.sendBeacon('/hit/like')">Like</button>`;
      return new Response(`<!doctype html><title>P</title>${body}`, { headers: { "content-type": "text/html" } });
    },
  });
  const t = await startTestServer({ provider: "claude-subscription", allowBrowser: true, chatsBrowse: false });
  try {
    const { settings, browsers, look, unasked } = t.app.services;
    settings.file.update((d) => void (d.alpha = { proactive: true }));
    unasked.nextAt = () => Date.now();
    Object.assign(look, { due: () => ({ slot: 1, at: 0, until: Infinity }) });
    await browsers.addCookies([
      { name: "account_session", value: "x", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" },
    ]);
    const said: string[] = [];
    let id = "";
    const step = (name: string, input: () => Record<string, unknown>) => (req: { toolResults: Array<{ text: string }> }) => {
      const text = req.toolResults.at(-1)?.text ?? "";
      said.push(text);
      id = /Opened browser (\w+)/.exec(text)?.[1] ?? id;
      return { tools: [{ name: `mcp__krewbot__${name}`, input: { intent: "check", ...input() } }] };
    };
    t.fake.enqueue(
      step("browser_open", () => ({ url: `http://localhost:${site.port}/app` })),
      step("browser_press", () => ({ browser: id, key: "e" })),
      step("browser_navigate", () => ({ browser: id, url: `http://localhost:${site.port}/top` })),
      step("browser_press", () => ({ browser: id, key: "Tab" })),
      step("browser_press", () => ({ browser: id, key: "Enter" })),
      (req: { toolResults: Array<{ text: string }> }) => (said.push(req.toolResults.at(-1)!.text), { text: "Nothing to send." }),
    );
    expect(await look.tick()).toEqual({ ran: true, ok: true, sent: false });
    await Bun.sleep(300);
    expect(said[2]).toContain("only reads there");
    expect(said[4]).toContain("Pressed Tab");
    expect(said[5]).toContain("only reads there");
    expect(hits).toEqual([]);
  } finally {
    await t.stop();
    await site.stop(true);
  }
}, 60_000);
