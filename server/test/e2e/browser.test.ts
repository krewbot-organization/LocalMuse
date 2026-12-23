import { approvalKey, inspect, snapshot } from "../../src/browser/actions.ts";
// The browser (design §14, decisions of 2026-11-07) end to end: real Chromium (with a window) driven through
// the agent's tools on a tiny local site; the real server and Claude engine, a scripted model.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

const site = {
  orders: [] as string[],
  sent: [] as string[],
  deleted: [] as string[],
  /** What the passport field held, each time it changed. */
  typed: [] as string[],
  /** The applications /visa received. */
  visas: [] as string[],
  /** The password /change checks and sets. */
  password: "old-pass-1",
  server: Bun.serve({
    port: 0,
    fetch: async (req) => {
      const u = new URL(req.url);
      const html = (body: string, headers: Record<string, string> = {}) =>
        new Response(`<!doctype html><html><head><title>Test shop</title></head><body>${body}</body></html>`, {
          headers: { "content-type": "text/html", ...headers },
        });
      const user = /session=([a-z]+)/.exec(req.headers.get("cookie") ?? "")?.[1];
      switch (u.pathname) {
        case "/verify":
          return html(`<label>Verification code<input autocomplete="one-time-code"></label>
          <button type="button" onclick="if(document.querySelector('input').value==='012345')document.body.innerHTML='<h1>Verified</h1><button>Place order</button>'">Verify code</button>`);
        case "/shop":
          return html(`<h1>Grippers</h1>
            <button onclick="document.getElementById('more').textContent='More items: soft gripper'">Show more</button>
            <p id="more"></p>
            <a href="/checkout">Buy now</a>
            <form method="post" action="/buy"><label>Quantity <input name="qty" value="1"></label><button>Place order</button></form>`);
        case "/booking/B1001":
          // A local site whose Cancel button stands alone in its form, under the booking it cancels.
          return new Response(
            `<!doctype html><html><head><title>Booking B1001</title><meta property="og:site_name" content="Luigi's"></head><body><main>
            <h1>Booking B1001</h1><p>Friday 19 December at 19:00, 4 guests, Elena Bassi.</p>
            <form method="post" action="/booking/B1001/cancel"><button>Cancel booking</button></form></main></body></html>`,
            { headers: { "content-type": "text/html" } },
          );
        case "/check":
          return html(`<h1>Are you a robot?</h1>
            <label><input type="checkbox" onclick="document.body.innerHTML='<h1>Search results</h1>'"> I'm human</label>`);
        case "/widget":
          // A reCAPTCHA-like widget whose checkbox click doesn't pass it (as in browser-challenge.test.ts).
          return html(`<p>Please verify you are human to continue.</p>
            <iframe src="/recaptcha/api2/anchor" width=304 height=78 style="border:0;display:block"></iframe>
            <textarea name="g-recaptcha-response" style="display:none"></textarea>`);
        case "/recaptcha/api2/anchor":
          return new Response(
            `<!doctype html><title>t</title><style>body{margin:0}</style><div id="box" style="position:absolute;left:16px;top:27px;width:24px;height:24px"></div>
            <script>document.getElementById("box").addEventListener("click", () => {
              const b = window.parent.document.body; b.dataset.clicks = String(Number(b.dataset.clicks || 0) + 1);
            });</script>`,
            { headers: { "content-type": "text/html" } },
          );
        case "/stubborn":
          return html(`<h1>Are you a robot?</h1><label><input type="checkbox"> I'm human</label>`);
        case "/cart":
          return html(`<button onclick="setTimeout(() => { document.getElementById('n').textContent = '2 items'; }, 700)">Add to cart</button>
            <p id="n">1 item</p>`);
        case "/pay":
          return html(`<h1>Review your order</h1><p>Order total: $42.10</p><p>Payment method: Visa ending in 1234</p>
            <button onclick="document.body.innerHTML='<h1>Thanks</h1>'">Continue</button>`);
        case "/slow":
          return html(`<p id="s">Loading tables...</p>
            <script>setTimeout(() => { document.getElementById('s').textContent = 'Tables available at 7:30'; }, 1500);</script>`);
        case "/buy":
          site.orders.push(new URLSearchParams(await req.text()).get("qty") ?? "");
          return html(`<nav><a href="/shop">Shop</a></nav><h1>Order placed</h1>
            <p><a href="/orders/7?key=k1">Change this order</a> <a href="#top">Top</a></p>`);
        case "/login":
          if (req.method === "POST") {
            const f = new URLSearchParams(await req.text());
            if (f.get("password") !== "hunter2-pass") return html(`<h1>Wrong password</h1>`);
            return new Response(null, {
              status: 303,
              headers: { location: "/account", "set-cookie": `session=${f.get("username")}; Path=/` },
            });
          }
          return html(
            `<h1>Log in</h1><form method="post" action="/login"><input name="username" autocomplete="username"><input type="password" name="password"><button>Sign in</button></form>`,
          );
        case "/search":
          return html(`<form method="get" action="/results"><input name="q" aria-label="Search"><button>Search</button></form>`);
        case "/results":
          return html(`<h1>Results for ${u.searchParams.get("q")}</h1>`);
        case "/chat":
          return html(`<div id="log"></div><textarea aria-label="Message"></textarea>
            <script>document.querySelector('textarea').addEventListener('keydown', (e) => {
              if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); fetch('/send', { method: 'POST', body: e.target.value }); }
            });</script>`);
        case "/offer":
          // A sign-up offer pinned over the page: its buttons submit its form by default.
          return html(`<h1>Articles</h1><div style="position:fixed;bottom:0;left:0;right:0;background:#fff">
            <form method="post" action="/offer"><label>Name <input name="name"></label><label>Email <input type="email" name="email"></label><button>Sign up</button><button>Close</button></form></div>`);
        case "/addresses":
          // Deleting asks: a worker's click on it waits on the user's approval.
          if (req.method === "POST") {
            site.deleted.push("12 Example Street");
            return html("<h1>Address deleted</h1>");
          }
          return html(
            `<h1>Saved addresses</h1><p>12 Example Street</p><form method="post" action="/addresses"><button>Delete</button></form>`,
          );
        case "/shipping":
          // A checkout's shipping choice: a priced option of a closed drop-down.
          return html(`<h1>Checkout</h1><p>Order total $42.00</p><form><label>Shipping <select name="ship">
            <option>Standard - free</option><option>Express - $12.99</option></select></label><button type="button">Place order</button></form>
            <p id="log"></p><script>document.querySelector("select").addEventListener("change", (e) => { document.getElementById("log").textContent = "ship=" + e.target.value; });</script>`);
        case "/entry":
          // A form's drop-down lists: a plain one, one with groups and a disabled option, one that takes several.
          return html(`<h1>Entry form</h1><form>
            <label>State <select id="state" name="state"><option value="">Choose…</option><option value="OH">Ohio</option><option value="UT">Utah</option></select></label>
            <label>Size <select id="size" name="size"><optgroup label="Small"><option>XS</option><option disabled>S</option></optgroup><optgroup label="Large" disabled><option>XL</option></optgroup><option>M</option></select></label>
            <label>Day <select id="day" name="day" size="3"><option>Monday</option><option>Tuesday</option></select></label>
            <label>Topics <select id="topics" name="topics" multiple size="3"><option>News</option><option>Sports</option><option>Weather</option></select></label>
            </form><p id="log"></p>
            <script>for (const s of document.querySelectorAll("select")) s.addEventListener("change", () => {
              document.getElementById("log").textContent += s.name + "=" + [...s.selectedOptions].map((o) => o.value).join("+") + ";";
            });</script>`);
        case "/popup":
          // A chat pop-up at the end of a long page, focused (like LinkedIn's): past any snapshot's cut.
          return html(`<h1>Feed</h1>${"<p>A post in the feed</p>".repeat(3000)}
            <div role="dialog" aria-label="Messaging" style="position:fixed;right:0;bottom:0;width:320px;height:160px;background:#fff">
              <div contenteditable="true" role="textbox" aria-label="Write a message" style="height:100px"></div><button>Send</button>
            </div><script>document.querySelector('[contenteditable]').focus()</script>`);
        case "/send":
          site.sent.push(await req.text());
          return new Response("ok");
        case "/covered":
          // A cookie banner over the order button: a click there would press the banner.
          return html(`<button onclick="fetch('/order',{method:'POST'})">Place order</button>
            <div style="position:fixed;inset:0;background:#fff8" onclick="this.remove()">Accept cookies</div>`);
        case "/list":
          return html(`<ul><li>Alice <button onclick="fetch('/delete?who=alice',{method:'POST'})">Delete</button></li>
            <li>Bob <button onclick="fetch('/delete?who=bob',{method:'POST'})">Delete</button></li></ul>`);
        case "/delete":
          site.deleted.push(u.searchParams.get("who") ?? "");
          return new Response("ok");
        case "/spa-login":
          return html(
            `<form onsubmit="event.preventDefault(); document.getElementById('m').textContent='Wrong password'"><input name="username" autocomplete="username"><input type="password" name="password"><button>Sign in</button></form><p id="m"></p>`,
          );
        case "/change": {
          // A change form with no autocomplete marks: current, new and confirm.
          const form = (alert = "") =>
            html(
              `<h1>Change password</h1>${alert}<form method="post" action="/change"><input type="email" name="email" autocomplete="username" value="me@example.com"><input type="password" name="current"><input type="password" name="new"><input type="password" name="confirm"><button>Save</button></form>`,
            );
          if (req.method !== "POST") return form();
          const f = new URLSearchParams(await req.text());
          if (f.get("current") !== site.password) return form(`<p role="alert">Your current password is wrong</p>`);
          if ((f.get("new") ?? "").length < 12) return form(`<p role="alert">Use at least 12 characters</p>`);
          if (f.get("new") !== f.get("confirm")) return form(`<p role="alert">The passwords don't match</p>`);
          site.password = f.get("new")!;
          return html(`<h1>Password changed</h1>`);
        }
        case "/signup":
          return html(
            `<h1>Create account</h1><form><input type="email" name="email"><input type="password" name="password" autocomplete="new-password"><button>Sign up</button></form>`,
          );
        case "/passport":
          return html(`<h1>Traveller details</h1><label>Passport number <input name="passport"
            oninput="document.getElementById('echo').textContent = 'You entered ' + this.value; fetch('/typed', { method: 'POST', body: this.value })"></label>
            <p id="echo"></p>`);
        case "/visa":
          if (req.method === "POST") {
            site.visas.push(await req.text());
            return html(`<h1>Application received</h1>`);
          }
          return html(`<h1>Visa application</h1><form method="post" action="/visa"><label>Surname <input name="surname"></label>
            <label>Passport number <input name="passport"></label><button>Apply</button></form>`);
        case "/typed":
          site.typed.push(await req.text());
          return new Response("ok");
        case "/table":
          return html(`<h1>Book a table</h1><label>Time <select name="time"
            onchange="document.getElementById('picked').textContent = 'Time: ' + this.value"><option>19:00</option><option>20:00</option><option>21:00</option></select></label>
            <p id="picked"></p>`);
        case "/account":
          return html(user ? `<h1>Welcome ${user}</h1>` : `<h1>Not logged in</h1><a href="/login">Log in</a>`);
      }
      return html("<h1>Not found</h1>");
    },
  }),
};
const at = (path: string) => `http://127.0.0.1:${site.server.port}${path}`;

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ allowBrowser: true });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  site.server.stop(true);
}, 30_000);
beforeEach(async () => {
  t.fake.reset();
  // Pages waiting on the user stay open after the answer: each test starts with none.
  for (const b of (await t.host.call("browsers.list", {})).browsers) await t.app.services.browsers.close(b.id);
});

const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });
/** The ref of the element with that role and name in the last snapshot. */
const refOf = (text: string, role: string, name: string) => {
  const m = new RegExp(`${role} "${name}"[^\\n]*\\[ref=((?:f\\d+)?e\\d+)\\]`).exec(text);
  if (!m) throw new Error(`no ${role} "${name}" in:\n${text}`);
  return m[1]!;
};
const lastResult = (req: { toolResults: Array<{ text: string }> }) => req.toolResults.at(-1)!.text;
/** The browser a result names ("Opened browser b3", "… in browser b3"): ids keep counting across tests. */
const browserIn = (text: string) => /\bbrowser (b\d+)\b/.exec(text)![1]!;

describe("browser", () => {
  test("the agent reads pages by snapshot and acts by ref; ordinary clicks just happen", async () => {
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/shop") })] },
      (req) => {
        const snap = lastResult(req);
        expect(snap).toContain("Opened browser b1.");
        expect(snap).toContain('heading "Grippers"');
        return { tools: [tool("browser_click", { browser: "b1", ref: refOf(snap, "button", "Show more") })] };
      },
      (req) => ({ text: lastResult(req) }),
    );
    const text = textOf(await t.ask(t.mainChatId, "look at the shop"));
    expect(text).toContain("Clicked “Show more”");
    expect(text).toContain("More items: soft gripper");
    // The final answer is given: the task's browser closes (the agent didn't keep it open).
    await until("the browser to close", async () => (await t.host.call("browsers.list", {})).browsers.length === 0);
  }, 90_000);

  test("choosing an option in a dropdown picks that option, not the first one", async () => {
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/table") })] },
      (req) => ({
        tools: [
          tool("browser_select", {
            browser: browserIn(lastResult(req)),
            ref: refOf(lastResult(req), "combobox", "Time"),
            values: ["20:00"],
          }),
        ],
      }),
      (req) => ({ text: lastResult(req) }),
    );
    const text = textOf(await t.ask(t.mainChatId, "pick 8pm"));
    expect(text).toContain("Selected “20:00”");
    expect(text).toContain("Time: 20:00");
  }, 90_000);

  test("closing a pop-up's offer doesn't ask; signing up in it does", async () => {
    let id = "";
    let snap = "";
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/offer") })] },
      (req) => {
        snap = lastResult(req);
        id = browserIn(snap);
        return { tools: [tool("browser_click", { browser: id, ref: refOf(snap, "button", "Close") })] };
      },
      (req) => {
        expect(lastResult(req)).toStartWith("Clicked “Close”");
        return { tools: [tool("browser_click", { browser: id, ref: refOf(lastResult(req), "button", "Sign up") })] };
      },
      (req) => {
        expect(lastResult(req)).toContain("queued as #");
        return { text: "done" };
      },
    );
    await t.ask(t.mainChatId, "read the articles");
    const said = t.fake.mainRequests.at(-1)!.toolResults.at(-1)!.text;
    const card = Number(/queued as #(\d+)/.exec(said)![1]);
    await t.host.call("approvals.decide", { id: card, decision: "reject" });
  }, 60_000);

  test("clicking an option of a drop-down chooses it, with the page's events; a disabled one or a group says so", async () => {
    let id = "";
    let snap = "";
    const results: string[] = [];
    const click = (role: string, name: string) => (req: { toolResults: Array<{ text: string }> }) => {
      if (snap) results.push(lastResult(req).split("\n")[0]!);
      else {
        snap = lastResult(req);
        id = browserIn(snap);
      }
      return { tools: [tool("browser_click", { browser: id, ref: refOf(snap, role, name) })] };
    };
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/entry") })] },
      click("option", "Ohio"),
      click("option", "XS"),
      click("option", "Tuesday"),
      click("option", "S"),
      click("group", "Small"),
      click("option", "News"),
      click("option", "Weather"),
      (req) => {
        results.push(lastResult(req).split("\n")[0]!);
        return { tools: [tool("browser_snapshot", { browser: id })] };
      },
      (req) => ({ text: lastResult(req) }),
    );
    const reply = textOf(await t.ask(t.mainChatId, "fill in the entry form"));
    expect(results).toEqual([
      "Clicked “Ohio”.",
      "Clicked “XS”.",
      "Clicked “Tuesday”.",
      "That option is disabled: it can't be chosen.",
      "That's a group in a drop-down list, not an option: choose one of its options.",
      "Clicked “News”.",
      "Clicked “Weather”.",
    ]);
    // The page's own change events fired, each with what was chosen then.
    expect(reply).toContain("state=OH;size=XS;day=Tuesday;topics=News;topics=News+Weather;");
  }, 60_000);

  test("a priced option of a closed drop-down at checkout asks first; approved, it's chosen", async () => {
    let id = "";
    let ref = "";
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/shipping") })] },
      (req) => {
        id = browserIn(lastResult(req));
        ref = refOf(lastResult(req), "option", "Express - \\$12.99");
        return { tools: [tool("browser_click", { browser: id, ref })] };
      },
      (req) => ({ text: lastResult(req).split("\n")[0]! }),
    );
    const asked = textOf(await t.ask(t.mainChatId, "pick express shipping"));
    const card = Number(/queued as #(\d+)/.exec(asked)![1]);
    t.fake.enqueue({ tools: [tool("browser_click", { browser: id, ref })] }, (req) => ({ text: lastResult(req) }));
    await t.host.call("approvals.decide", { id: card, decision: "approve" });
    await until("the choice", () => t.fake.mainRequests.some((r) => r.toolResults.some((x) => x.text.includes("ship=Express"))), 30_000);
  }, 60_000);

  test("a click's card names what it acts on and the site, never a bare loopback address", async () => {
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/booking/B1001") })] },
      (req) => {
        const snap = lastResult(req);
        const id = /Opened browser (b\d+)/.exec(snap)![1]!;
        return { tools: [tool("browser_click", { browser: id, ref: refOf(snap, "button", "Cancel booking") })] };
      },
      { text: "Waiting for your OK" },
    );
    await t.ask(t.mainChatId, "cancel my Friday table");
    const [card] = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    expect(card!.action).toBe(
      "Click “Cancel booking” on “Luigi's” (this computer)\nBooking B1001 Friday 19 December at 19:00, 4 guests, Elena Bassi",
    );
    expect(card!.action).not.toContain("127.0.0.1");
    await t.host.call("approvals.decide", { id: card!.id, decision: "reject" });
    await t.app.services.turns.idle(t.mainChatId);
    for (const b of (await t.host.call("browsers.list", {})).browsers) await t.host.call("browser.close", { id: b.id });
  }, 90_000);

  test("submitting a form or a buy-like link asks first; approved, exactly that click happens", async () => {
    let orderRef = "";
    let id = "";
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/shop") })] },
      (req) => {
        const snap = lastResult(req);
        id = /Opened browser (b\d+)/.exec(snap)![1]!;
        orderRef = refOf(snap, "button", "Place order");
        // An ordinary page's links come without their address.
        expect(snap).toContain('link "Buy now"');
        expect(snap).not.toContain("/checkout");
        return {
          tools: [
            tool("browser_type", { browser: id, ref: refOf(snap, "textbox", "Quantity"), text: "2" }),
            tool("browser_click", { browser: id, ref: orderRef }),
            tool("browser_click", { browser: id, ref: refOf(snap, "link", "Buy now") }),
          ],
        };
      },
      (req) => ({ text: req.toolResults.map((r) => r.text.split("\n")[0]).join("\n") }),
    );
    const reply = await t.ask(t.mainChatId, "order two");
    const text = textOf(reply);
    const queued = [...text.matchAll(/queued as #(\d+)/g)].map((m) => Number(m[1]));
    expect(queued).toHaveLength(2);
    // The chat shows each queued click as waiting for approval, with its approve button.
    const clicks = reply.parts.filter((p) => p.type === "tool" && p.rawName.endsWith("browser_click"));
    expect(clicks.map((p) => (p.type === "tool" ? [p.status, p.approvalId] : []))).toEqual([
      ["awaiting_approval", queued[0]],
      ["awaiting_approval", queued[1]],
    ]);
    expect(site.orders).toEqual([]);
    const pending = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    const order = pending.find((a) => a.id === queued[0])!;
    expect(order.tool).toBe("browser_click");
    expect(order.action).toBe(`Click “Place order” on “Test shop” (this computer)\nSends: qty = 2`);
    expect(pending.find((a) => a.id === queued[1])!.action).toContain("Click “Buy now”");
    // Waiting on the user's approval: the page stays open past the answer.
    expect((await t.host.call("browsers.list", {})).browsers.map((b) => b.id)).toEqual([id]);

    t.fake.enqueue(
      (req) => {
        expect(req.lastUser).toContain(`#${queued[0]} approved, do it now`);
        return { tools: [tool("browser_click", { browser: id, ref: orderRef })] };
      },
      (req) => ({ text: lastResult(req) }),
    );
    const done = t.host.waitFor(
      (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).includes("Order placed"),
      60_000,
    );
    await t.host.call("approvals.decide", { id: queued[0]!, decision: "approve" });
    // The page the submit led to: the address of its own link, gone with the browser otherwise; not the menu's.
    const placed = textOf(((await done) as { message: Parameters<typeof textOf>[0] }).message);
    expect(placed.split("Its links")[1]?.trim().split("\n").slice(1)).toEqual([`- Change this order: ${at("/orders/7?key=k1")}`]);
    await t.app.services.turns.idle(t.mainChatId);
    expect(site.orders).toEqual(["2"]);
    await t.app.services.browsers.closeFinished(t.mainChatId);
    // The answer is given (and again here), done: closed. The other click, still waiting, can't
    // apply to a page that's gone: it expires, and
    // the card and the agent are told why (it may ask again; an expiry by time counts as a "no").
    expect((await t.host.call("browsers.list", {})).browsers).toEqual([]);
    // A buy-like link (a plain "Checkout" link no longer asks).
    const checkout = (await t.host.call("approvals.list", {})).approvals.find((a) => a.id === queued[1])!;
    expect(checkout.status).toBe("expired");
    expect(checkout.expiredReason).toBe("the page was closed");
    await expect(t.host.call("approvals.decide", { id: queued[1]!, decision: "approve" })).rejects.toThrow(/already expired/);
    expect(t.app.services.approvals.takeAgentNotes(t.mainChatId)).toEqual([
      expect.stringMatching(new RegExp(`#${queued[1]} .*expired before the user decided: the page was closed.*do it again`)),
    ]);
  }, 90_000);

  test("logins: the agent can't type passwords; the user's login card fills the page and can save it", async () => {
    let id = "";
    let account = "";
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/login") })] },
      (req) => {
        const snap = lastResult(req);
        id = /Opened browser (b\d+)/.exec(snap)![1]!;
        return {
          tools: [tool("browser_type", { browser: id, ref: passwordRef(snap), text: "guess" }), tool("browser_login", { browser: id })],
        };
      },
      (req) => ({ text: req.toolResults.map((r) => r.text).join("\n") }),
    );
    const text = textOf(await t.ask(t.mainChatId, "log me in"));
    expect(text).toContain("That's a password field: use browser_login");
    expect(text).toContain("A login card for 127.0.0.1 is showing");
    const card = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
      m.parts.some((p) => p.type === "card" && p.card === "browser_login"),
    )!;
    expect(card.parts[0]).toEqual({ type: "card", card: "browser_login", login: { browserId: id, site: "127.0.0.1" } });

    // The user logs in from the card; the agent is told and carries on.
    t.fake.enqueue(
      (req) => {
        expect(req.lastUser).toContain(`The user logged in on 127.0.0.1 (browser ${id}, now at ` + at("/account"));
        return { tools: [tool("browser_snapshot", { browser: id })] };
      },
      // The task goes on there: kept open past the answer (with none open the engine would stop, and the site's
      // session cookie with it).
      (req) => {
        account = lastResult(req);
        return { tools: [tool("browser_keep_open", { browser: id, reason: "the task goes on there" })] };
      },
      () => ({ text: account }),
    );
    const resumed = t.host.waitFor(
      (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).includes("Welcome lee"),
      60_000,
    );
    const { message } = await t.host.call("browser.login", {
      messageId: card.id,
      username: "lee",
      password: "hunter2-pass",
      saveAs: "test-shop",
    });
    expect(message.parts[0]).toMatchObject({ done: true });
    await resumed;
    await t.app.services.turns.idle(t.mainChatId);
    expect((await t.host.call("vault.list", {})).entries).toMatchObject([{ name: "test-shop", kind: "login", site: "127.0.0.1" }]);
    expect(JSON.stringify(t.fake.mainRequests.map((r) => r.body))).not.toContain("hunter2");

    // Cookies are shared and kept: a new browser is logged in too.
    t.fake.enqueue({ tools: [tool("browser_open", { url: at("/account") })] }, (req) => ({ text: lastResult(req) }));
    expect(textOf(await t.ask(t.mainChatId, "open my account"))).toContain("Welcome lee");
  }, 90_000);

  test("the live view: frames go to the watcher; take-over pauses the agent; hand-back tells it", async () => {
    const { id } = await t.app.services.browsers.openPage(t.mainChatId, at("/shop"));
    const frames: number[] = [];
    const off = t.host.onEvent((e) => {
      if (e.type === "browser.frame" && e.browserId === id) frames.push(e.data.length);
    });
    await t.host.call("browser.watch", { id });
    await until("a frame", () => frames.length > 0, 10_000);

    await expect(t.host.call("browser.input", { id, kind: "key", key: "Tab" })).rejects.toThrow(/Take over/);
    expect((await t.host.call("browser.takeOver", { id })).browser.takenOver).toBe(true);
    // A turn that isn't the user's (a chat message would hand it back) finds it in the user's hands.
    let refused = "";
    t.fake.enqueue({ tools: [tool("browser_snapshot", { browser: id })] }, (req) => {
      refused = lastResult(req);
      return { text: "Waiting." };
    });
    t.app.services.turns.sendSystem(t.mainChatId, "Check on the page.", { hidden: true });
    await until("the refused snapshot", () => refused !== "", 30_000);
    await t.app.services.turns.idle(t.mainChatId);
    expect(refused).toContain(`The user is using browser ${id} right now`);
    // The user has it: it stays open past the answer.
    expect((await t.host.call("browsers.list", {})).browsers.map((b) => b.id)).toEqual([id]);
    await t.host.call("browser.input", { id, kind: "click", x: 5, y: 5 });

    t.fake.enqueue((req) => {
      expect(req.lastUser).toContain(`The user handed browser ${id} back`);
      return { text: "Thanks, carrying on." };
    });
    const resumed = t.host.waitFor(
      (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message) === "Thanks, carrying on.",
      60_000,
    );
    await t.host.call("browser.handBack", { id });
    await resumed;
    await t.app.services.turns.idle(t.mainChatId);
    // Handed back and answered: done, but the user is still watching, so it doesn't go blank under them; it closes
    // when they stop watching.
    await t.app.services.browsers.closeFinished(t.mainChatId);
    expect((await t.host.call("browsers.list", {})).browsers.map((b) => b.id)).toEqual([id]);
    await t.host.call("browser.unwatch", { id });
    expect((await t.host.call("browsers.list", {})).browsers).toEqual([]);
    off();
  }, 90_000);

  test("a reply after showing a verification page can continue on the same tab without take-over", async () => {
    let id = "";
    let note = "";
    let result = "";
    const before = site.orders.length;
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/verify") })] },
      (req) => {
        id = browserIn(lastResult(req));
        return { tools: [tool("browser_show_user", { browser: id, reason: "Verification needed" })] };
      },
      { text: "Verification needed." },
    );
    await t.ask(t.mainChatId, "Sign me in to the test shop");
    expect(t.app.services.browsers.get(id)?.takenOver).toBe(false);
    t.fake.enqueue(
      (req) => {
        note = req.lastUser;
        return { tools: [tool("browser_snapshot", { browser: id })] };
      },
      (req) => ({
        tools: [tool("browser_type", { browser: id, ref: refOf(lastResult(req), "textbox", "Verification code"), text: "012345" })],
      }),
      (req) => ({ tools: [tool("browser_click", { browser: id, ref: refOf(lastResult(req), "button", "Verify code") })] }),
      (req) => {
        result = lastResult(req);
        return { text: "Verified." };
      },
    );
    await t.ask(t.mainChatId, "012345");
    expect(note).toContain(`Browser ${id} is still open`);
    expect(note).toContain("fresh snapshot");
    expect(note.split("012345")).toHaveLength(2);
    expect(result).toContain("Verified");
    expect(site.orders.length).toBe(before);
  }, 60000);

  test("a reply to a shown checkout page continues there, but the order still waits for its card", async () => {
    let id = "";
    let note = "";
    let clicked = "";
    const before = site.orders.length;
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/shop") })] },
      (req) => {
        id = browserIn(lastResult(req));
        return { tools: [tool("browser_show_user", { browser: id, reason: "Check the order before it's placed" })] };
      },
      { text: "Have a look at the order." },
    );
    await t.ask(t.mainChatId, "order a gripper");
    t.fake.enqueue(
      (req) => {
        note = req.lastUser;
        return { tools: [tool("browser_snapshot", { browser: id })] };
      },
      (req) => ({ tools: [tool("browser_click", { browser: id, ref: refOf(lastResult(req), "button", "Place order") })] }),
      (req) => {
        clicked = lastResult(req);
        return { text: "Waiting for your OK." };
      },
    );
    await t.ask(t.mainChatId, "yes, place the order");
    expect(note).toContain(`Browser ${id} is still open`);
    expect(note).toContain("proves no step was completed");
    // The chat message is not the approval: the click waits for its card, and nothing is ordered.
    const queued = Number(/queued as #(\d+)/.exec(clicked)?.[1]);
    expect(queued).toBeGreaterThan(0);
    expect(site.orders.length).toBe(before);
    const pending = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    const order = pending.find((a) => a.id === queued)!;
    expect(order.action).toContain("Place order");
    await t.host.call("approvals.decide", { id: order.id, decision: "reject" });
    await t.app.services.turns.idle(t.mainChatId);
    expect(site.orders.length).toBe(before);
  }, 60000);

  test("a pop-up at the end of a long page comes first in the snapshot; a chat message hands the browser back", async () => {
    let id = "";
    let seen = "";
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/popup") })] },
      (req) => {
        id = /\bb\d+\b/.exec(lastResult(req))![0];
        return { tools: [tool("browser_snapshot", { browser: id })] };
      },
      (req) => {
        seen = lastResult(req);
        return { tools: [tool("browser_show_user", { browser: id, reason: "Please type the message." })] };
      },
      { text: "Over to you." },
    );
    await t.ask(t.mainChatId, "message them");
    // The cut still happens, but after the focused box and the dialog: the box's ref is in reach.
    expect(seen).toContain("page cut");
    const top = seen.split("The page:")[0]!;
    expect(top).toMatch(/Focused: textbox "Write a message" \[focused\] \[ref=e\d+\]/);
    expect(top).toMatch(/- dialog "Messaging"[\s\S]*- button "Send"/);

    // The user takes over, clicks the box (it takes typing: the iPhone shows its keyboard) and types.
    await t.host.call("browser.takeOver", { id });
    const page = t.app.services.browsers.forUser(id);
    const box = await page.evaluate(() => {
      const r = document.querySelector("[contenteditable]")!.getBoundingClientRect();
      return { x: r.x + 10, y: r.y + 10 };
    });
    expect((await t.host.call("browser.input", { id, kind: "click", ...box })).typing).toBe(true);
    await t.host.call("browser.input", { id, kind: "text", text: "Dai che va" });
    await t.host.call("browser.input", { id, kind: "key", key: "Shift+Enter" });
    expect(await page.evaluate(() => document.querySelector("[contenteditable]")!.textContent)).toContain("Dai che va");
    const title = await page.evaluate(() => {
      const r = document.querySelector("h1")!.getBoundingClientRect();
      return { x: r.x + 5, y: r.y + 5 };
    });
    expect((await t.host.call("browser.input", { id, kind: "click", ...title })).typing).toBe(false);

    // "Done" in the chat, without the button: the browser is handed back with that message, in one turn.
    t.fake.enqueue((req) => {
      expect(req.lastUser).toContain(`The user handed browser ${id} back`);
      expect(req.lastUser).toContain("they clicked 2 times, typed 10 characters, pressed 1 key");
      expect(req.lastUser).toContain("done, go on");
      return { text: "Carrying on." };
    });
    expect(textOf(await t.ask(t.mainChatId, "done, go on"))).toBe("Carrying on.");
    expect((await t.host.call("browsers.list", {})).browsers.find((b) => b.id === id)?.takenOver).toBe(false);
    // Its "I need you in the browser" card is done.
    const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
    const card = messages.flatMap((m) => m.parts).find((p) => p.type === "card" && p.card === "browser" && p.browser?.id === id);
    expect(card).toMatchObject({ done: true });
    await t.app.services.browsers.close(id);
  }, 90_000);

  test("waiting for a slow page: the text appears, or the agent is told it didn't", async () => {
    let id = "";
    const results: string[] = [];
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/slow") })] },
      (req) => {
        id = /\bb\d+\b/.exec(lastResult(req))![0];
        return { tools: [tool("browser_wait", { browser: id, text: "Tables available" })] };
      },
      (req) => {
        results.push(lastResult(req));
        return { tools: [tool("browser_wait", { browser: id, text: "Sold out", seconds: 1 })] };
      },
      (req) => {
        results.push(lastResult(req));
        return { text: "done" };
      },
    );
    await t.ask(t.mainChatId, "is there a table?");
    expect(results[0]).toStartWith('"Tables available" appeared.');
    expect(results[0]).toContain("Tables available at 7:30");
    expect(results[1]).toStartWith(`"Sold out" didn't appear in 1s.`);
  }, 90_000);

  test("a bot check: the agent ticks a lone checkbox once; one still there goes to the user", async () => {
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/check") })] },
      (req) => {
        const r = lastResult(req);
        expect(r).toContain("click it once yourself");
        return { tools: [tool("browser_click", { browser: browserIn(r), ref: refOf(r, "checkbox", "I'm human") })] };
      },
      (req) => ({ text: lastResult(req) }),
    );
    const text = textOf(await t.ask(t.mainChatId, "search the shop"));
    expect(text).toContain("Search results");

    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/stubborn") })] },
      (req) => {
        const r = lastResult(req);
        const id = /browser (b\d+)/.exec(r)![1]!;
        return { tools: [tool("browser_click", { browser: id, ref: refOf(r, "checkbox", "I'm human") })] };
      },
      (req) => ({ text: lastResult(req) }),
    );
    const stopped = textOf(await t.ask(t.mainChatId, "try the other shop"));
    expect(stopped).toContain("still showing a bot check");
    expect(stopped).toContain("Stop here");
  }, 90_000);

  test("one click in total (2026-11-19): a checkbox KrewBot already clicked goes straight to the user", async () => {
    t.fake.enqueue({ tools: [tool("browser_open", { url: at("/widget") })] }, (req) => ({ text: lastResult(req) }));
    const text = textOf(await t.ask(t.mainChatId, "open the ticket shop"));
    expect(text).not.toContain("click it once yourself");
    expect(text).toContain("still showing a bot check");
    const [b] = (await t.host.call("browsers.list", {})).browsers;
    const page = t.app.services.browsers.forUser(b!.id);
    expect(await page.evaluate(() => document.body.dataset.clicks)).toBe("1");
  }, 90_000);

  test("an action's result shows what it changed a moment later (a cart count)", async () => {
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/cart") })] },
      (req) => ({
        tools: [tool("browser_click", { browser: browserIn(lastResult(req)), ref: refOf(lastResult(req), "button", "Add to cart") })],
      }),
      (req) => ({ text: lastResult(req) }),
    );
    expect(textOf(await t.ask(t.mainChatId, "add it"))).toContain("2 items");
  }, 60_000);

  test("on a checkout page, a final button called Continue still asks as Buy something", async () => {
    let queued = "";
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/pay") })] },
      (req) => ({
        tools: [tool("browser_click", { browser: browserIn(lastResult(req)), ref: refOf(lastResult(req), "button", "Continue") })],
      }),
      (req) => {
        queued = lastResult(req);
        return { text: "Waiting for approval." };
      },
    );
    await t.ask(t.mainChatId, "finish the order");
    expect(queued).toMatch(/queued as #\d+/);
    const pending = (await t.host.call("approvals.list", {})).approvals.filter((a) => a.status === "pending");
    expect(pending.at(-1)!.action).toContain("Continue");
    expect(pending.at(-1)!.kind).toBe("purchase");
  }, 60_000);

  test("a click that needs approval but is covered is refused before asking", async () => {
    let said = "";
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/covered") })] },
      (req) => ({
        tools: [tool("browser_click", { browser: browserIn(lastResult(req)), ref: refOf(lastResult(req), "button", "Place order") })],
      }),
      (req) => {
        said = lastResult(req);
        return { text: "It's covered." };
      },
    );
    const before = (await t.host.call("approvals.list", { status: "pending" })).approvals.length;
    await t.ask(t.mainChatId, "place the order");
    expect(said).toMatch(/is covered: a click there would land on <div> “Accept cookies”/);
    expect((await t.host.call("approvals.list", { status: "pending" })).approvals.length).toBe(before);
  }, 60_000);

  test("at most 5 browsers; showing one to the user alerts them; only that one stays open after the answer", async () => {
    let shown = "";
    t.fake.enqueue(
      { tools: Array.from({ length: 6 }, () => tool("browser_open", { url: at("/shop") })) },
      (req) => {
        expect(req.toolResults.at(-1)!.text).toContain("5 browsers are open already");
        shown = /Opened browser (b\d+)/.exec(req.toolResults[0]!.text)![1]!;
        return { tools: [tool("browser_show_user", { browser: shown, reason: "Please solve the captcha" })] };
      },
      (req) => ({ text: lastResult(req) }),
    );
    const alert = t.host.waitFor((e) => e.type === "alert" && e.title === "The assistant needs you in the browser", 30_000);
    await t.ask(t.mainChatId, "open lots, then I need help");
    await alert;
    const last = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) => m.author === "system")!;
    expect(last.parts[0]).toEqual({ type: "card", card: "browser", browser: { id: shown, reason: "Please solve the captcha" } });
    // The answer is given: the others close, the one waiting on the user stays.
    await until("the others to close", async () => (await t.host.call("browsers.list", {})).browsers.length === 1);
    expect((await t.host.call("browsers.list", {})).browsers.map((b) => b.id)).toEqual([shown]);
    await t.host.call("browser.close", { id: shown });
    expect((await t.host.call("browsers.list", {})).browsers.map((b) => b.id)).not.toContain(shown);
  }, 90_000);
});

describe("unattended runs once granted", () => {
  test("after one Always on the card, a scheduled task fills the form with a passport number on every run, no card", async () => {
    const db = (t.app.services.approvals as unknown as { db: { query: (q: string) => { run: (...a: unknown[]) => void } } }).db;
    let browser = "";
    let clickRef = "";
    const open = { tools: [tool("browser_open", { url: at("/visa") })] };
    /** After opening /visa: type the surname and the passport number, click Apply. */
    const typeAndApply = (req: { toolResults: Array<{ text: string }> }) => {
      const snap = lastResult(req);
      browser = browserIn(snap);
      clickRef = refOf(snap, "button", "Apply");
      return {
        tools: [
          tool("browser_type", { browser, ref: refOf(snap, "textbox", "Surname"), text: "Bassi" }),
          tool("browser_type", { browser, ref: refOf(snap, "textbox", "Passport number"), text: "YA0000153" }),
          tool("browser_click", { browser, ref: clickRef }),
        ],
      };
    };
    const firstLine = (req: { toolResults: Array<{ text: string }> }) => ({ text: lastResult(req).split("\n")[0]! });
    site.visas.length = 0;
    try {
      // The first time, in the chat: the card, approved with Always (the site's forms and the passport number there).
      t.fake.enqueue(open, typeAndApply, firstLine);
      const text = textOf(await t.ask(t.mainChatId, "apply for my visa"));
      const id = Number(/queued as #(\d+)/.exec(text)![1]);
      const card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.id === id)!;
      expect(card.alwaysLabel).toBe("Always allow: Act on a website on 127.0.0.1; Send your passport number to 127.0.0.1");
      t.fake.enqueue(() => ({ tools: [tool("browser_click", { browser, ref: clickRef })] }), firstLine);
      const done = t.host.waitFor(
        (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).startsWith("Clicked"),
        60_000,
      );
      await t.host.call("approvals.decide", { id, decision: "approve", always: true });
      await done;
      await t.app.services.turns.idle(t.mainChatId);
      expect(site.visas).toEqual(["surname=Bassi&passport=YA0000153"]);

      // Then a task scheduled several times a day: each run fills the form on its own.
      const s = t.app.services.schedules.create({
        kind: "task",
        title: "Visa form",
        prompt: "Fill in the visa form",
        chatId: t.mainChatId,
        timeZone: "UTC",
        when: { cron: "0 */4 * * *" },
      });
      for (const run of [1, 2]) {
        const before = t.fake.workerRequests.length;
        t.fake.enqueueWorker(open, typeAndApply, firstLine);
        t.app.services.schedules.runNow(s.id);
        await until(`run ${run} done`, () => t.fake.workerRequests.length >= before + 3 && site.visas.length === run + 1, 60_000);
        // The run is over (its report delivered) before the next one fires.
        const schedules = t.app.services.schedules as unknown as { running: Map<string, unknown> };
        await until(`run ${run} reported`, () => !schedules.running.has(s.id), 60_000);
        const last = t.fake.workerRequests.at(-1)!;
        expect(last.toolResults.at(-1)!.text).toStartWith("Clicked");
      }
      expect(site.visas).toEqual(Array(3).fill("surname=Bassi&passport=YA0000153"));
      expect((await t.host.call("approvals.list", { status: "pending" })).approvals).toEqual([]);
      t.app.services.schedules.delete(s.id);
    } finally {
      db.query("DELETE FROM always_allowed WHERE kind IN (?, ?)").run("browser-act", "sensitive-send");
    }
  }, 120_000);
});

describe("browser safety", () => {
  test("a form with a passport number asks even under Always for the site, until its own Always; without one, Always holds", async () => {
    // As if the user had chosen Always for this site's forms before.
    const db = (t.app.services.approvals as unknown as { db: { query: (q: string) => { run: (...a: unknown[]) => void } } }).db;
    db.query("INSERT INTO always_allowed (kind, scope, created_at) VALUES (?, ?, ?)").run("browser-act", "127.0.0.1", Date.now());
    site.visas.length = 0;
    const apply = (fields: Array<[string, string]>) =>
      t.fake.enqueue(
        { tools: [tool("browser_open", { url: at("/visa") })] },
        (req) => {
          const snap = lastResult(req);
          const id = browserIn(snap);
          return {
            tools: [
              ...fields.map(([name, text]) => tool("browser_type", { browser: id, ref: refOf(snap, "textbox", name), text })),
              tool("browser_click", { browser: id, ref: refOf(snap, "button", "Apply") }),
            ],
          };
        },
        (req) => ({ text: lastResult(req).split("\n")[0]! }),
      );
    try {
      apply([["Surname", "Bassi"]]);
      expect(textOf(await t.ask(t.mainChatId, "apply"))).not.toMatch(/queued as #/);
      expect(site.visas).toEqual(["surname=Bassi&passport="]);

      apply([
        ["Surname", "Bassi"],
        ["Passport number", "YA0000153"],
      ]);
      const text = textOf(await t.ask(t.mainChatId, "apply with my passport"));
      const id = Number(/queued as #(\d+)/.exec(text)![1]);
      const card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.id === id)!;
      expect(card.action).toContain("Click “Apply” on");
      expect(card.action).toContain("It includes your passport number.");
      expect(card.alwaysLabel).toBe("Always allow sending your passport number to 127.0.0.1");
      expect(site.visas).toHaveLength(1);
      await t.host.call("approvals.decide", { id, decision: "reject", always: false });
      // Always for the passport number on this site: from then on it goes without a card.
      db.query("INSERT INTO always_allowed (kind, scope, created_at) VALUES (?, ?, ?)").run(
        "sensitive-send",
        "passport number → 127.0.0.1",
        Date.now(),
      );
      apply([
        ["Surname", "Bassi"],
        ["Passport number", "YA0000153"],
      ]);
      expect(textOf(await t.ask(t.mainChatId, "apply again"))).not.toMatch(/queued as #/);
      expect(site.visas).toEqual(["surname=Bassi&passport=", "surname=Bassi&passport=YA0000153"]);
    } finally {
      db.query("DELETE FROM always_allowed WHERE kind IN (?, ?)").run("browser-act", "sensitive-send");
    }
  }, 90_000);

  test("only web pages open, and never this server's own ports", async () => {
    t.fake.enqueue(
      {
        tools: [tool("browser_open", { url: `file://${t.dirs.dataDir}/host-token` }), tool("browser_open", { url: at("/shop") })],
      },
      (req) => {
        expect(req.toolResults[0]!.text).toContain("only opens http and https");
        const id = /Opened browser (b\d+)/.exec(req.toolResults[1]!.text)![1]!;
        return {
          tools: [
            tool("browser_navigate", { browser: id, url: "javascript:alert(1)" }),
            tool("browser_navigate", { browser: id, url: `http://127.0.0.1:${t.app.ports.internal}/health` }),
            tool("browser_close", { browser: id }),
          ],
        };
      },
      (req) => ({ text: req.toolResults.map((r) => r.text.split("\n").slice(0, 3).join(" ")).join("\n") }),
    );
    const text = textOf(await t.ask(t.mainChatId, "open some things"));
    const [js, internal] = text.split("\n");
    expect(js).toContain("only opens http and https");
    expect(internal).toContain("ERR_BLOCKED_BY_CLIENT");
    expect(text).not.toContain("serverId");
    // A web page can't open the apps' socket either.
    const r = await fetch(`http://127.0.0.1:${t.app.ports.internal}/ws`, {
      headers: {
        authorization: `Bearer ${readFileSync(t.app.hostTokenPath, "utf8")}`,
        origin: "http://evil.example",
        upgrade: "websocket",
        connection: "Upgrade",
        "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==", // gitleaks:allow (RFC 6455 sample nonce)
        "sec-websocket-version": "13",
      },
    });
    expect(r.status).toBe(403);
  }, 90_000);

  test("Enter asks where it sends or submits (buttons, chat boxes), not in search; same-named buttons don't share an approval", async () => {
    let refs: Record<string, string> = {};
    t.fake.enqueue(
      {
        tools: [
          tool("browser_open", { url: at("/search") }),
          tool("browser_open", { url: at("/chat") }),
          tool("browser_open", { url: at("/list") }),
        ],
      },
      (req) => {
        const [search, chat, list] = req.toolResults.map((r) => r.text);
        const ids = req.toolResults.map((r) => /Opened browser (b\d+)/.exec(r.text)![1]!);
        const deletes = [...list!.matchAll(/button "Delete"[^\n]*\[ref=((?:f\d+)?e\d+)\]/g)].map((m) => m[1]!);
        refs = { search: ids[0]!, chat: ids[1]!, list: ids[2]!, alice: deletes[0]!, bob: deletes[1]! };
        return {
          tools: [
            tool("browser_type", { browser: ids[0], ref: refOf(search!, "textbox", "Search"), text: "grippers", submit: true }),
            tool("browser_type", { browser: ids[1], ref: refOf(chat!, "textbox", "Message"), text: "hi all", submit: true }),
            tool("browser_click", { browser: ids[2], ref: refs.alice }),
          ],
        };
      },
      (req) => ({ text: req.toolResults.map((r) => r.text.split("\n")[0]).join("\n") }),
    );
    const text = textOf(await t.ask(t.mainChatId, "search, chat and delete"));
    const lines = text.split("\n");
    expect(lines[0]).toBe("Typed and pressed Enter.");
    expect(lines[1]).toContain("queued as #");
    expect(lines[2]).toContain("queued as #");
    expect(site.sent).toEqual([]);
    const pending = (await t.host.call("approvals.list", { status: "pending" })).approvals;
    const del = pending.find((a) => a.tool === "browser_click" && a.action.includes("Delete"))!;
    expect(del.action).toContain("Alice");

    // Approved for Alice: clicking Bob's Delete still asks.
    t.fake.enqueue(
      () => ({
        tools: [
          tool("browser_click", { browser: refs.list, ref: refs.bob }),
          tool("browser_click", { browser: refs.list, ref: refs.alice }),
        ],
      }),
      (req) => ({ text: req.toolResults.map((r) => r.text.split("\n")[0]).join("\n") }),
    );
    const done = t.host.waitFor(
      (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).includes("Clicked “Delete”"),
      60_000,
    );
    await t.host.call("approvals.decide", { id: del.id, decision: "approve" });
    const reply = textOf(((await done) as { message: Parameters<typeof textOf>[0] }).message);
    await t.app.services.turns.idle(t.mainChatId);
    expect(reply.split("\n")[0]).toContain("queued as #");
    await until("the delete to reach the site", () => site.deleted.length > 0); // the page posts it after the click
    expect(site.deleted).toEqual(["alice"]);
    for (const a of (await t.host.call("approvals.list", { status: "pending" })).approvals)
      await t.host.call("approvals.decide", { id: a.id, decision: "reject" });
    await t.app.services.turns.idle(t.mainChatId);
    for (const b of (await t.host.call("browsers.list", {})).browsers) await t.host.call("browser.close", { id: b.id });
  }, 90_000);

  test("a login card fills only its own site, says when it didn't work, and passwords never show in snapshots", async () => {
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/spa-login") })] },
      (req) => {
        const id = /Opened browser (b\d+)/.exec(lastResult(req))![1]!;
        return { tools: [tool("browser_login", { browser: id })] };
      },
      (req) => ({ text: lastResult(req) }),
    );
    await t.ask(t.mainChatId, "log in");
    const card = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
      m.parts.some((p) => p.type === "card" && p.card === "browser_login"),
    )!;
    const browserId = (card.parts[0] as { login: { browserId: string } }).login.browserId;

    // The page doesn't log in: the card says so, stays open, and saves nothing.
    await expect(
      t.host.call("browser.login", { messageId: card.id, username: "lee", password: "spa-secret-1", saveAs: "spa" }),
    ).rejects.toThrow(/didn't log in/);
    expect((await t.host.call("vault.list", {})).entries.map((e) => e.name)).not.toContain("spa");
    // What the user typed is still in the field; the agent's snapshot hides it.
    t.fake.enqueue({ tools: [tool("browser_snapshot", { browser: browserId })] }, (req) => ({ text: lastResult(req) }));
    const snap = textOf(await t.ask(t.mainChatId, "what's on the page?"));
    expect(snap).toContain("Wrong password");
    expect(snap).not.toContain("spa-secret-1");

    // That message moved on from the card (decisions of 2026-11-17): it's skipped, and the browser stayed for the turn.
    await expect(t.host.call("browser.login", { messageId: card.id, username: "lee", password: "x" })).rejects.toThrow(/already done/);

    // That browser closed with the turn: nothing waits on it any more. A fresh browser and card; the page then
    // goes elsewhere (no message in between): the card refuses to fill.
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/spa-login") })] },
      (req) => ({ tools: [tool("browser_login", { browser: /Opened browser (b\d+)/.exec(lastResult(req))![1]! })] }),
      (req) => ({ text: lastResult(req) }),
    );
    await t.ask(t.mainChatId, "try logging in again");
    const again = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
      m.parts.some((p) => p.type === "card" && p.card === "browser_login"),
    )!;
    expect(again.id).not.toBe(card.id);
    const againBrowser = (again.parts[0] as { login: { browserId: string } }).login.browserId;
    await t.app.services.browsers.forUser(againBrowser).goto(`http://localhost:${site.server.port}/login`);
    await expect(t.host.call("browser.login", { messageId: again.id, username: "lee", password: "hunter2-pass" })).rejects.toThrow(
      /isn't on 127.0.0.1 anymore/,
    );
    await t.host.call("browser.close", { id: againBrowser });
  }, 90_000);
});

describe("new passwords", () => {
  test("a change form gets a new-password card: rejected stays open with the site's message, accepted is saved; sign-up is handed over", async () => {
    const lh = (path: string) => `http://localhost:${site.server.port}${path}`;
    await t.host.call("vault.set", { name: "lh-shop", kind: "login", site: "localhost", username: "lee", password: "old-pass-1" });
    let id = "";
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: lh("/change") })] },
      (req) => {
        const snap = lastResult(req);
        id = /Opened browser (b\d+)/.exec(snap)![1]!;
        const ref = [...snap.matchAll(/textbox[^\n]*\[ref=((?:f\d+)?e\d+)\]/g)].map((m) => m[1]!)[1]!;
        return { tools: [tool("browser_type", { browser: id, ref, text: "guess" }), tool("browser_login", { browser: id })] };
      },
      (req) => ({ text: req.toolResults.map((r) => r.text).join("\n") }),
    );
    const text = textOf(await t.ask(t.mainChatId, "change my password"));
    expect(text).toContain("setting a new password");
    expect(text).toContain("A card for setting the new password on localhost is showing");
    const cardOf = async () =>
      (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
        m.parts.some((p) => p.type === "card" && p.card === "browser_login"),
      )!;
    let card = await cardOf();
    expect(card.parts[0]).toEqual({
      type: "card",
      card: "browser_login",
      login: { browserId: id, site: "localhost", saved: "lh-shop", newPassword: true, current: true },
    });

    // Too short: the card stays open with the site's message; nothing is saved; the agent hears nothing.
    await expect(t.host.call("browser.login", { messageId: card.id, useSaved: true, newPassword: "short-one" })).rejects.toThrow(
      /localhost said: Use at least 12 characters/,
    );
    card = await cardOf();
    expect(card.parts[0]).toMatchObject({ login: { rejected: "Use at least 12 characters" } });
    expect((card.parts[0] as { done?: boolean }).done).toBeUndefined();
    expect(site.password).toBe("old-pass-1");

    // Accepted: set on the site, the saved login's password replaced, the agent told.
    t.fake.enqueue((req) => {
      expect(req.lastUser).toContain("The new password is set on localhost and saved in the vault as lh-shop");
      return { text: "done" };
    });
    const resumed = t.host.waitFor(
      (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message) === "done",
      60_000,
    );
    const { message } = await t.host.call("browser.login", { messageId: card.id, useSaved: true, newPassword: "a-much-longer-pass" });
    expect(message.parts[0]).toMatchObject({ done: true });
    await resumed;
    await t.app.services.turns.idle(t.mainChatId);
    expect(site.password).toBe("a-much-longer-pass");
    expect(await t.app.services.vault.login("lh-shop")).toEqual({ username: "lee", password: "a-much-longer-pass" });
    const sent = JSON.stringify(t.fake.mainRequests.map((r) => r.body));
    expect(sent).not.toContain("a-much-longer-pass");
    expect(sent).not.toContain("short-one");
    expect(sent).not.toContain("old-pass-1");

    // A sign-up form: the user is brought to the browser to fill it in themselves.
    t.fake.enqueue(
      { tools: [tool("browser_navigate", { browser: id, url: lh("/signup") })] },
      () => ({ tools: [tool("browser_login", { browser: id })] }),
      (req) => ({ text: lastResult(req) }),
    );
    expect(textOf(await t.ask(t.mainChatId, "sign me up"))).toContain("This is a sign-up form");
    const signup = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
      m.parts.some((p) => p.type === "card" && p.card === "browser"),
    )!;
    expect(signup.parts[0]).toMatchObject({ card: "browser", browser: { id, signup: "localhost" } });
    // A sign-up is the person's own, on the page: a chat reply doesn't hand it to the agent.
    let note = "";
    t.fake.enqueue((req) => {
      note = req.lastUser;
      return { text: "ok" };
    });
    await t.ask(t.mainChatId, "ok, go ahead");
    expect(note).not.toContain("is still open");
    expect(t.app.services.browsers.canContinueShown(id, t.mainChatId)).toBe(false);
    await t.host.call("browser.close", { id });
  }, 90_000);

  test("giving up after the site refused the new password tells the agent what the site said", async () => {
    site.password = "old-pass-1";
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/change") })] },
      (req) => ({ tools: [tool("browser_login", { browser: /Opened browser (b\d+)/.exec(lastResult(req))![1]! })] }),
      () => ({ text: "waiting" }),
    );
    await t.ask(t.mainChatId, "change it");
    const card = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
      m.parts.some((p) => p.type === "card" && p.card === "browser_login"),
    )!;
    await expect(t.host.call("browser.login", { messageId: card.id, newPassword: "a-much-longer-pass" })).rejects.toThrow(
      /current password/,
    );
    await expect(t.host.call("browser.login", { messageId: card.id, password: "nope", newPassword: "a-much-longer-pass" })).rejects.toThrow(
      /Your current password is wrong/,
    );
    t.fake.enqueue((req) => {
      expect(req.lastUser).toContain(`the site refused it ("Your current password is wrong")`);
      return { text: "ok" };
    });
    await t.host.call("cards.decline", { messageId: card.id });
    await until(
      "the agent to be told",
      () => t.fake.mainRequests.some((r) => JSON.stringify(r.body).includes("gave up setting a new password")),
      30_000,
    );
  }, 90_000);
});

// Vault secrets on the regular tools (decisions of 2026-11-19): a vault secret goes into a page as {{vault:name}}; KrewBot
// types it, and the value never comes back to the agent.
describe("vault secrets in pages", () => {
  test("browser_type fills {{vault:name}}; the page gets the value, the agent and the model never do", async () => {
    await t.host.call("vault.set", { name: "passport", kind: "secret", site: "127.0.0.1", value: "X9-PASSPORT-777" });
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/passport") })] },
      (req) => {
        const snap = lastResult(req);
        const id = /Opened browser (b\d+)/.exec(snap)![1]!;
        return {
          tools: [tool("browser_type", { browser: id, ref: refOf(snap, "textbox", "Passport number"), text: "{{vault:passport}}" })],
        };
      },
      (req) => ({ text: lastResult(req) }),
    );
    const text = textOf(await t.ask(t.mainChatId, "fill in my passport"));
    expect(text).toContain("Typed.");
    expect(text).toContain("You entered ••••");
    await until("the page to get the value", () => site.typed.includes("X9-PASSPORT-777"), 10_000);
    expect(JSON.stringify(t.fake.mainRequests.map((r) => r.body))).not.toContain("X9-PASSPORT");
    expect(JSON.stringify((await t.host.call("messages.list", { chatId: t.mainChatId })).messages)).not.toContain("X9-PASSPORT");
  }, 90_000);

  // An IBAN saved with spaces, into a field that wants none: the agent never sees the value, so it can't strip it.
  test("browser_type with vaultCompact types only the value's letters and digits; that form is masked too", async () => {
    await t.host.call("vault.set", { name: "iban", kind: "secret", site: "127.0.0.1", value: "GB82 WEST 1234 5698 7654 32" });
    t.fake.enqueue(
      { tools: [tool("browser_open", { url: at("/passport") })] },
      (req) => {
        const snap = lastResult(req);
        const id = /Opened browser (b\d+)/.exec(snap)![1]!;
        const ref = refOf(snap, "textbox", "Passport number");
        return { tools: [tool("browser_type", { browser: id, ref, text: "{{vault:iban}}", vaultCompact: true })] };
      },
      (req) => ({ text: lastResult(req) }),
    );
    const text = textOf(await t.ask(t.mainChatId, "fill in my IBAN"));
    expect(text).toContain("You entered ••••");
    await until("the page to get the IBAN without spaces", () => site.typed.includes("GB82WEST12345698765432"), 10_000);
    const seen = JSON.stringify(t.fake.mainRequests.map((r) => r.body));
    expect(seen).not.toContain("GB82WEST");
    expect(seen).not.toContain("GB82 WEST");
  }, 90_000);
});

function passwordRef(snap: string): string {
  // The password box has no label here: the second textbox on the login page.
  const refs = [...snap.matchAll(/textbox[^\n]*\[ref=((?:f\d+)?e\d+)\]/g)].map((m) => m[1]!);
  return refs[1]!;
}

describe("checkout in a worker", () => {
  const pending = async () => (await t.host.call("approvals.list", { status: "pending" })).approvals.filter((a) => a.kind === "purchase");

  test("the Buy something card is the worker's go-ahead: it waits on it and pays once approved", async () => {
    const before = site.orders.length;
    let paid = "";
    t.fake.enqueue(
      {
        tools: [
          {
            name: "Agent",
            input: { description: "Gripper", prompt: "Buy the gripper.", subagent_type: "worker", run_in_background: true },
          },
        ],
      },
      { text: "Started." },
    );
    t.fake.enqueueWorker(
      { tools: [tool("browser_open", { url: at("/shop") })] },
      (req) => ({
        tools: [tool("browser_click", { browser: browserIn(lastResult(req)), ref: refOf(lastResult(req), "button", "Place order") })],
      }),
      (req) => {
        paid = lastResult(req);
        return { text: "Bought it." };
      },
    );
    await t.ask(t.mainChatId, "buy the gripper in the background");
    await until("its card", async () => (await pending()).length === 1, 30_000);
    const [card] = await pending();
    expect(site.orders.length).toBe(before);
    await t.host.call("approvals.decide", { id: card!.id, decision: "approve" });
    await until("the order", () => site.orders.length === before + 1, 30_000);
    await until("the worker's result", () => paid !== "", 30_000);
    expect(paid).not.toContain("queued");
    expect((await t.host.call("approvals.list", {})).approvals.find((a) => a.id === card!.id)!.status).toBe("used");
  }, 90_000);

  test("a paused worker resumes its exact checkout in the original page once without another chat message", async () => {
    const before = site.orders.length;
    const { chats, browsers, approvals, turns } = t.app.services;
    const worker = chats.createWorker(t.mainChatId, "Gripper", { waiting: true });
    chats.addMessage(worker.id, "system", [{ type: "text", text: "Buy the gripper." }]);
    const { id, page } = await browsers.openPage(worker.id, at("/shop"));
    const ref = refOf(await snapshot(page), "button", "Place order");
    const args = approvalKey(id, page, await inspect(page, ref));
    const key = JSON.stringify({ kind: "krewbot", tool: "browser_click", args });
    const card = approvals.queue(worker.id, "browser_click", key, "Click “Place order”", { kind: "purchase" });
    browsers.hold(id);
    t.fake.enqueueWorker({ text: "Waiting for checkout." });
    turns.fillSlots();
    await until("checkout paused", () => !!chats.worker(worker.id).question, 15000);
    expect(site.orders.length).toBe(before);
    t.fake.enqueueWorker({ tools: [tool("browser_click", { browser: id, ref })] }, () => ({ text: "The test store confirmed the order." }));
    await t.host.call("approvals.decide", { id: card.id, decision: "approve" });
    await until(
      "receipt reported to parent",
      () => t.fake.mainRequests.some((r) => r.lastUser.includes("The test store confirmed the order.")),
      30000,
    );
    await turns.idle(worker.id);
    expect(site.orders.length).toBe(before + 1);
    expect(approvals.get(card.id).status).toBe("used");
    expect(approvals.hasApproved(worker.id, key)).toBe(false);
    await expect(t.host.call("approvals.decide", { id: card.id, decision: "approve" })).rejects.toThrow();
    expect(site.orders.length).toBe(before + 1);
  }, 90_000);
});

describe("browsers for workers", () => {
  // A worker's end wakes the chat's agent, and that turn's end closes the chat's pages that aren't held: answered
  // here, not while the next test opens its five (one closed mid-open lets its worker have a browser).
  afterEach(async () => {
    await until("the wake", () => t.fake.mainRequests.some((r) => r.lastUser.includes("<task-notification>")), 30_000);
    await t.app.services.turns.idle(t.mainChatId);
  }, 60_000);

  test("the parent can continue a native worker's retained page after its report", async () => {
    const { browsers, turns } = t.app.services;
    let id = "";
    t.fake.enqueue(
      {
        tools: [
          { name: "Agent", input: { description: "Read cart", prompt: "Read cart", subagent_type: "worker", run_in_background: true } },
        ],
      },
      { text: "Started." },
    );
    t.fake.enqueueWorker(
      { tools: [tool("browser_open", { url: at("/shop") })] },
      (req) => {
        id = browserIn(lastResult(req));
        return { tools: [tool("browser_keep_open", { browser: id, reason: "Review cart" })] };
      },
      { text: "Cart available." },
    );
    await t.ask(t.mainChatId, "show the cart");
    await until("report", () => t.fake.mainRequests.some((r) => r.lastUser.includes("<task-notification>")), 30_000);
    await turns.idle(t.mainChatId);
    expect(browsers.get(id)?.chatId).toBe(t.mainChatId);
    expect(await snapshot(browsers.forAgent(id, t.mainChatId))).toContain("Place order");
    await browsers.closeFinished(t.mainChatId);
    expect(browsers.get(id)).toBeUndefined();
  }, 60_000);

  test("no browser free: a worker is told which chats hold them and what they wait on", async () => {
    const { browsers, approvals } = t.app.services;
    const busy = (await t.host.call("chats.create", { title: "Trip plans" })).chat.id;
    const held: string[] = [];
    while (browsers.list().length < browsers.max) held.push((await browsers.openPage(busy, at("/shop"))).id);
    const key = JSON.stringify({ kind: "krewbot", tool: "browser_click", args: { browser: held[0], url: at("/shop") } });
    const ask = approvals.queue(busy, "browser_click", key, "Click “Place order”", { kind: "purchase" });
    t.fake.enqueue(
      {
        tools: [
          {
            name: "Agent",
            input: { description: "Check prices", prompt: "Check prices", subagent_type: "worker", run_in_background: true },
          },
        ],
      },
      { text: "Started." },
    );
    t.fake.enqueueWorker({ tools: [tool("browser_open", { url: at("/shop") })] }, (req) => ({ text: lastResult(req) }));
    await t.ask(t.mainChatId, "check the prices");
    await until("the answer", () => t.fake.workerRequests.some((r) => r.toolResults.some((x) => x.text.includes("in use"))), 70_000);
    const said = t.fake.workerRequests.flatMap((r) => r.toolResults.map((x) => x.text)).find((x) => x.includes("in use"))!;
    expect(said).toContain(`${held[0]} in "Trip plans", waiting on the user's answer to #${ask.id}`);
    expect(said).toContain("Wait by repeating this open call");
    for (const b of held) await browsers.close(b);
  }, 90_000);

  test("a finished worker's retained checkout leaves the other hosted slot available", async () => {
    const { browsers, chats } = t.app.services;
    const opts = browsers["o"];
    const hosted = opts.hosted;
    opts.hosted = () => true;
    try {
      const first = chats.createWorker(t.mainChatId, "First checkout");
      const { id } = await browsers.openPage(first.id, at("/shop"));
      browsers.keepOpen(id, first.id, "Review checkout");
      expect(chats.usingWorkerSlot(first.id)).toBe(true);
      const key = JSON.stringify({ kind: "krewbot", tool: "browser_click", args: { browser: id, url: at("/shop") } });
      const old = t.app.services.approvals.queue(first.id, "browser_click", key, "Click “Place order”", { kind: "purchase" });
      await t.host.call("approvals.decide", { id: old.id, decision: "reject" });
      chats.endWorker(first.id);
      await browsers.closeFinished(first.id);
      const asker = chats.askerOf(first.id);
      browsers.inherit(first.id, t.mainChatId, asker);
      expect(browsers.list(first.id)).toEqual([]);
      await expect(browsers.openPage(first.id, at("/shop"))).rejects.toThrow("already finished");
      chats.setAsker(t.mainChatId, "another-account");
      expect(browsers.list(t.mainChatId)).toEqual([]);
      expect(() => browsers.forAgent(id, t.mainChatId)).toThrow("no browser");
      chats.setAsker(t.mainChatId, asker);
      expect(chats.usingWorkerSlot(first.id)).toBe(false);
      chats.setBusy(first.id, true);
      expect(chats.usingWorkerSlot(first.id)).toBe(true);
      chats.setBusy(first.id, false);
      const results: string[] = [];
      const before = site.orders.length;
      t.fake.enqueue(
        {
          tools: [
            {
              name: "Agent",
              input: { description: "New checkout", prompt: "Read cart", subagent_type: "worker", run_in_background: true },
            },
          ],
        },
        { text: "Started." },
      );
      t.fake.enqueueWorker(
        { tools: [tool("browser_close", { browser: id })] },
        (req) => {
          results.push(lastResult(req));
          return { tools: [tool("browser_open", { url: at("/shop") })] };
        },
        (req) => {
          results.push(lastResult(req));
          return {
            tools: [tool("browser_click", { browser: browserIn(lastResult(req)), ref: refOf(lastResult(req), "button", "Place order") })],
          };
        },
        (req) => {
          results.push(lastResult(req));
          return { text: "Stopped." };
        },
      );
      await t.ask(t.mainChatId, "check the cart");
      await until("the next worker to open a separate tab", () => results.length === 2, 20_000);
      expect(results[0]).toContain("no browser");
      expect(results[1]).toContain("Opened browser");
      expect(browsers.list(t.mainChatId).map((b) => b.id)).toEqual([id]);
      const pending = () => t.app.services.approvals.list().find((a) => a.kind === "purchase" && a.status === "pending" && a.id > old.id);
      await until("a separate purchase approval", () => !!pending(), 15_000);
      const next = pending()!;
      expect(next.chatId).not.toBe(first.id);
      expect(t.app.services.approvals.get(old.id).status).toBe("rejected");
      expect(site.orders.length).toBe(before);
      await t.host.call("approvals.decide", { id: next.id, decision: "reject" });
      await until("the worker to finish", () => results.length === 3, 10_000);
      expect(site.orders.length).toBe(before);
    } finally {
      opts.hosted = hosted;
    }
  }, 60_000);

  test("a worker waits for a free browser, shown in its row, then uses one at a time", async () => {
    const results: string[] = [];
    // The chat's own agent has all five, held for the user (so they stay open past its answers).
    for (let i = 0; i < 5; i++) t.app.services.browsers.hold((await t.app.services.browsers.openPage(t.mainChatId, at("/shop"))).id);
    t.fake.enqueue(
      {
        tools: [
          {
            name: "Agent",
            input: { description: "Grippers", prompt: "Look at the shop.", subagent_type: "worker", run_in_background: true },
          },
        ],
      },
      { text: "Started." },
    );
    t.fake.enqueueWorker(
      { tools: [tool("browser_open", { url: at("/shop") })] },
      (req) => {
        results.push(lastResult(req));
        return { tools: [tool("browser_open", { url: at("/cart") })] };
      },
      (req) => {
        results.push(lastResult(req));
        return { text: "Looked." };
      },
    );
    await t.ask(t.mainChatId, "look at the shop in the background");
    await until(
      "its row to say it waits",
      async () => (await t.host.call("workers.list", {})).workers.some((w) => w.title === "Grippers" && w.waitingFor === "browser"),
      20_000,
    );
    await t.app.services.browsers.close((await t.host.call("browsers.list", {})).browsers[0]!.id);
    await until("its two opens", () => results.length === 2, 60_000);
    expect(results[0]).toContain("Opened browser");
    expect(results[1]).toContain("a worker uses one at a time");
    expect((await t.host.call("workers.list", {})).workers.find((w) => w.title === "Grippers")!.waitingFor).toBeUndefined();
  }, 120_000);

  test("past one whole wait its row still says it waits, not Running between two waits", async () => {
    // All five taken by the chat's own agent, and kept: the chat's reply ("Started.") closes its agent's pages that
    // aren't kept, which would free one before the worker asks.
    for (let i = 0; i < 5; i++) t.app.services.browsers.hold((await t.app.services.browsers.openPage(t.mainChatId, at("/shop"))).id);
    t.fake.enqueue(
      {
        tools: [
          {
            name: "Agent",
            input: { description: "Lamps", prompt: "Look at the lamps.", subagent_type: "worker", run_in_background: true },
          },
        ],
      },
      { text: "Started." },
    );
    let first = "";
    let rowThen: string | undefined;
    t.fake.enqueueWorker(
      { tools: [tool("browser_open", { url: at("/shop") })] },
      (req) => {
        // The model has the first wait's result: what the row says at that moment.
        first = lastResult(req);
        rowThen = t.app.services.chats.workers().find((w) => w.title === "Lamps")?.waitingFor;
        return { tools: [tool("browser_open", { url: at("/shop") })] };
      },
      { text: "Looked." },
    );
    await t.ask(t.mainChatId, "look at the lamps in the background");
    await until("the first wait to end", () => first !== "", 60_000);
    expect(first).toContain("All browsers are in use");
    expect(rowThen).toBe("browser");
    await t.app.services.browsers.close((await t.host.call("browsers.list", {})).browsers[0]!.id);
    await until(
      "its browser",
      async () => (await t.host.call("workers.list", {})).workers.find((w) => w.title === "Lamps")?.state === "done",
      60_000,
    );
  }, 180_000);
});

describe("scheduled runs' browsers", () => {
  test("a scheduled run's page left waiting on an approval goes to the schedule's chat, which can use it", async () => {
    const { browsers, chats, schedules, approvals } = t.app.services;
    const chat = (await t.host.call("chats.create", { title: "Old addresses" })).chat.id;
    const s = schedules.create({
      kind: "task",
      title: "Old addresses",
      prompt: "Delete the old saved address",
      chatId: chat,
      timeZone: "UTC",
      when: { at: "2030-01-01T09:00" },
    });
    t.fake.fallback = () => ({ text: "Done." });
    let id = "";
    let ref = "";
    t.fake.enqueueWorker(
      { tools: [tool("browser_open", { url: at("/addresses") })] },
      (req) => {
        id = browserIn(lastResult(req));
        ref = refOf(lastResult(req), "button", "Delete");
        return { tools: [tool("browser_click", { browser: id, ref })] };
      },
      (req) => {
        expect(lastResult(req)).toContain("queued as #");
        return { text: "The delete waits on the user's approval." };
      },
    );
    await t.host.call("schedules.runNow", { id: s.id });
    await until("the run to end", () => chats.workers().some((w) => w.scheduleId === s.id && w.state === "done"), 60_000);
    await until("the page handed over", () => browsers.get(id)?.chatId === chat, 10_000);
    expect(await snapshot(browsers.forAgent(id, chat))).toContain("Saved addresses");
    expect(browsers.list().filter((b) => b.chatId !== chat && chats.parentOf(b.chatId))).toEqual([]);

    // The user approves: the schedule's chat does it on that page, without asking again.
    const card = approvals.list(true).find((a) => a.tool === "browser_click" && a.action.includes("Delete"))!;
    expect(card.chatId).toBe(chat);
    await t.app.services.turns.idle(chat);
    const before = site.deleted.length;
    t.fake.enqueue({ tools: [tool("browser_click", { browser: id, ref })] }, (req) => ({ text: lastResult(req).split("\n")[0]! }));
    await t.host.call("approvals.decide", { id: card.id, decision: "approve" });
    await until("the delete", () => site.deleted.length > before, 30_000);
    await t.app.services.turns.idle(chat);
    expect(approvals.get(card.id).status).toBe("used");
    expect(approvals.list(true).filter((a) => a.tool === "browser_click")).toEqual([]);
  }, 90_000);

  test("approved while the run still had the page: the schedule's chat is told again once it has it", async () => {
    const { browsers, chats, schedules, approvals } = t.app.services;
    const chat = (await t.host.call("chats.create", { title: "More addresses" })).chat.id;
    const s = schedules.create({
      kind: "task",
      title: "More addresses",
      prompt: "Delete the old saved address",
      chatId: chat,
      timeZone: "UTC",
      when: { at: "2030-01-01T09:00" },
    });
    let id = "";
    let ref = "";
    let card = 0;
    const said: string[] = [];
    // The schedule's chat clicks whenever it's told the delete is approved; it says what the click answered.
    t.fake.fallback = (req) => {
      if (req.toolResults.length) {
        said.push(lastResult(req).split("\n")[0]!);
        return { text: "ok" };
      }
      return req.lastUser.includes(`#${card} approved, do it now`)
        ? { tools: [tool("browser_click", { browser: id, ref })] }
        : { text: "Done." };
    };
    t.fake.enqueueWorker(
      { tools: [tool("browser_open", { url: at("/addresses") })] },
      (req) => {
        id = browserIn(lastResult(req));
        ref = refOf(lastResult(req), "button", "Delete");
        return { tools: [tool("browser_click", { browser: id, ref })] };
      },
      (req) => {
        card = Number(/queued as #(\d+)/.exec(lastResult(req))![1]);
        approvals.decide(card, "approve"); // the user taps Approve before the run ends
        return { text: "The delete waits on the user's approval." };
      },
    );
    const before = site.deleted.length;
    await t.host.call("schedules.runNow", { id: s.id });
    await until("the run to end", () => chats.workers().some((w) => w.scheduleId === s.id && w.state === "done"), 60_000);
    await until("the delete", () => site.deleted.length > before, 30_000);
    await t.app.services.turns.idle(chat);
    expect(approvals.get(card).status).toBe("used");
    expect(said).toEqual(["Clicked “Delete”."]); // told once, when it had the page
    for (const b of browsers.list(chat)) await browsers.close(b.id);
  }, 90_000);

  test("approved mid-run but the run went on with its page: the card says the page closed, nobody is told to do it", async () => {
    const { chats, schedules, approvals } = t.app.services;
    const chat = (await t.host.call("chats.create", { title: "Last addresses" })).chat.id;
    const s = schedules.create({
      kind: "task",
      title: "Last addresses",
      prompt: "Delete the old saved address",
      chatId: chat,
      timeZone: "UTC",
      when: { at: "2030-01-01T09:00" },
    });
    let id = "";
    let card = 0;
    t.fake.fallback = () => ({ text: "Done." });
    t.fake.enqueueWorker(
      { tools: [tool("browser_open", { url: at("/addresses") })] },
      (req) => {
        id = browserIn(lastResult(req));
        return { tools: [tool("browser_click", { browser: id, ref: refOf(lastResult(req), "button", "Delete") })] };
      },
      (req) => {
        card = Number(/queued as #(\d+)/.exec(lastResult(req))![1]);
        approvals.decide(card, "approve");
        // It carries on with the same page: it no longer holds it for the card.
        return { tools: [tool("browser_snapshot", { browser: id })] };
      },
      { text: "Done for now." },
    );
    await t.host.call("schedules.runNow", { id: s.id });
    await until("the run to end", () => chats.workers().some((w) => w.scheduleId === s.id && w.state === "done"), 60_000);
    await until("the card to expire", () => approvals.get(card).status === "expired", 10_000);
    await t.app.services.turns.idle(chat);
    expect(t.fake.mainRequests.some((r) => r.lastUser.includes(`#${card} approved, do it now`))).toBe(false);
    expect(approvals.get(card).expiredReason).toBe("the page was closed, after the user approved it");
  }, 90_000);
});
