// A look (src/proactive) in the real browser: on a site the browser is signed in to it only reads, and it opens no address
// it made up to carry something. The site counts what reaches it.
import { expect, test } from "bun:test";
import { kvSet } from "../../src/db/database.ts";
import { connectFakeMailbox, FakeMailbox } from "../support/fake-mailbox.ts";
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

test("other ways in: a login the page keeps, a signed-in site inside another page, a link from a mail that signs in", async () => {
  const hits: string[] = [];
  const hit = (name: string) => `navigator.sendBeacon('/hit/${name}')`;
  const site = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      const u = new URL(req.url);
      if (u.pathname.startsWith("/hit/")) hits.push(u.pathname.slice(5));
      const keep = (where: string, key: string) =>
        `<script>${where}.setItem("${key}","x");onkeydown=(e)=>{if(e.key==="e")${hit("archive")}}</script>Mail`;
      const inside = (tag: string, from: string) => `<${tag} ${from}="http://127.0.0.1:${u.port}/like" width="300" height="100"></${tag}>`;
      const pages: Record<string, string> = {
        "/access": keep("localStorage", "access_token"),
        "/token": keep("sessionStorage", "token"),
        "/iframe": inside("iframe", "src"),
        "/object": inside("object", "data"),
        "/like": `<button onclick="${hit("like")}">Like</button>`,
        "/magic/abc": `<button onclick="${hit("save")}">Save</button>`,
        "/rows": `<form action="/hit/rows"><input type="hidden" name="action" value="trash"><input type="search" name="s"><button>Search</button></form>
          <form action="/hit/delete"><input type="search" name="s"><button>Löschen</button></form>
          <nav><button type="button" onclick="${hit("three")}">3</button></nav>`,
      };
      const headers: Record<string, string> = { "content-type": "text/html" };
      if (u.pathname.startsWith("/magic")) headers["set-cookie"] = "sessionid=1; HttpOnly; Path=/";
      return new Response(`<!doctype html><meta charset="utf-8"><title>P</title>${pages[u.pathname] ?? ""}`, { headers });
    },
  });
  // Each page on a name of its own, so none counts as signed in because of another.
  const at = (name: string, path: string) => `http://${name}.localhost:${site.port}${path}`;
  const t = await startTestServer({ provider: "claude-subscription", allowBrowser: true, chatsBrowse: false });
  try {
    const { settings, browsers, look, unasked } = t.app.services;
    const box = new FakeMailbox("me@example.com");
    connectFakeMailbox(t, box);
    const mail = { id: "m1", threadId: "t1", from: "a@b.c", to: "me@example.com", subject: "Sign in", date: "" };
    box.deliver({ ...mail, body: `Sign in: ${at("magic", "/magic/abc")}` });
    settings.file.update((d) => void (d.alpha = { proactive: true }));
    unasked.nextAt = () => Date.now();
    Object.assign(look, { due: () => ({ slot: 1, at: 0, until: Infinity }) });
    await browsers.addCookies([
      { name: "account_session", value: "x", domain: "127.0.0.1", path: "/", expires: -1, httpOnly: true, secure: false, sameSite: "Lax" },
    ]);
    const said: Record<string, string> = {};
    let id = "";
    let tree = "";
    let before = "";
    const hear = (req: { toolResults: Array<{ text: string }> }) => {
      const text = req.toolResults.at(-1)?.text ?? "";
      if (before) said[before] = text;
      id = /Opened browser (\w+)/.exec(text)?.[1] ?? id;
      if (text.includes("[ref=")) tree = text;
    };
    const step = (name: string, tool: string, input: () => Record<string, unknown>) => (req: { toolResults: Array<{ text: string }> }) => {
      hear(req);
      before = name;
      return { tools: [{ name: `mcp__krewbot__${tool}`, input: { intent: "check", ...input() } }] };
    };
    const go = (url: string) => step(url, "browser_navigate", () => ({ browser: id, url }));
    const press = (name: string, key: string) => step(name, "browser_press", () => ({ browser: id, key }));
    const click = (name: string, what: RegExp) =>
      step(name, "browser_click", () => ({
        browser: id,
        ref: new RegExp(`${what.source}[^\\n]*\\[ref=(e\\d+)\\]`).exec(tree)?.[1] ?? "none",
      }));
    t.fake.enqueue(
      step("mail", "mail_read", () => ({ threadId: "t1" })),
      step("open", "browser_open", () => ({ url: at("a", "/access") })),
      press("access", "e"),
      go(at("b", "/token")),
      press("token", "e"),
      go(at("c", "/iframe")),
      press("tab 1", "Tab"),
      press("iframe", "Enter"),
      go(at("d", "/object")),
      press("tab 2", "Tab"),
      press("object", "Enter"),
      go(at("magic", "/magic/abc#")),
      click("magic", /button "Save"/),
      go(`http://127.0.0.1:${site.port}/rows`),
      click("action", /button "Search"/),
      click("delete", /button "Löschen"/),
      step("folded", "browser_snapshot", () => ({ browser: id })),
      click("three", /button "3"/),
      (req: { toolResults: Array<{ text: string }> }) => (hear(req), { text: "Nothing to send." }),
    );
    expect(await look.tick()).toEqual({ ran: true, ok: true, sent: false });
    await Bun.sleep(300);
    expect(said["tab 1"]).toContain("Pressed Tab");
    for (const k of ["access", "token", "iframe", "object", "magic", "action", "delete", "three"])
      expect([k, said[k]]).toEqual([k, expect.stringContaining("only reads there")]);
    expect(hits).toEqual([]);
  } finally {
    await t.stop();
    await site.stop(true);
  }
}, 60_000);
