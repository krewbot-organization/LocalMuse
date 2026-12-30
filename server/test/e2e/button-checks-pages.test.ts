// Everyday shop pages (test/support/shop-pages.ts), on which card each button brings and when the assistant is asked
// what a button does; then the held press itself, through the browser tools and the browser-harness gate. Real Chromium.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Approvals } from "../../src/approvals/approvals.ts";
import { actionKind, clickNeedsApproval, describeElementSource, type ElementInfo } from "../../src/browser/actions.ts";
import { Browsers } from "../../src/browser/browsers.ts";
import { HarnessGate, harnessAsks } from "../../src/browser/harness-gate.ts";
import { ButtonAnswers } from "../../src/browser/pays.ts";
import type { Tab } from "../../src/browser/tab.ts";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { McpEndpoint } from "../../src/mcp/endpoint.ts";
import { Reveals } from "../../src/mcp/reveals.ts";
import { howTo, STABLE_CORE } from "../../src/memory/instructions.ts";
import { browserTools } from "../../src/mcp/tools/browser.ts";
import { type Button, type Lang, NOT_LISTED, shopPages, WORDS } from "../support/shop-pages.ts";

const LANGS = Object.keys(WORDS) as Lang[];
let extra = "";
/** Pages shown inside frames, by name; and how often a press in one reached its server. */
const frames: Record<string, string> = {};
let hits = 0;
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch: (req) => {
    const { pathname } = new URL(req.url);
    if (pathname === "/hit") return (hits++, new Response("ok"));
    if (pathname.startsWith("/frame/"))
      return new Response(frames[pathname.slice(7)] ?? "", { headers: { "content-type": "text/html; charset=utf-8" } });
    const [, lang, page] = decodeURIComponent(pathname).split("/");
    const html = lang === "extra" ? extra : lang && lang in WORDS ? shopPages(lang as Lang)[page!]?.html : undefined;
    return new Response(html ?? "", { headers: { "content-type": "text/html; charset=utf-8" } });
  },
});
const dir = mkdtempSync(join(tmpdir(), "button-checks-"));
const db = openDatabase(join(dir, "db.sqlite"));
const events = new EventHub(db);
const chats = new ChatStore(db, events);
const approvals = new Approvals(db, events);
const browsers = new Browsers({
  profileDir: join(dir, "profile"),
  events,
  engine: () => "chromium",
  chromeSandbox: process.getuid?.() !== 0,
});
const gate = new HarnessGate(browsers);
const vault = { list: () => [], allValues: async () => [] } as never;
const off = undefined;
const tools = browserTools(
  browsers,
  approvals,
  chats,
  vault,
  events,
  off,
  off,
  off,
  off,
  off,
  gate,
  off,
  () => true,
  () => false,
);
let chatId: string;
let id: string;
let page: Tab;
let ws: WebSocket;
let session: string;

const say = async (name: string, input: Record<string, unknown>) =>
  (await tools.find((t) => t.name === name)!.handler({ chatId, timeZone: "UTC", turnId: "t" } as never, { browser: id, ...input } as never))
    .text;
const codeIn = (text: string) => /"held":"(\w+)"/.exec(text)?.[1] ?? "none";
/** Clicks, and answers for the press that was held. */
const answer = async (text: string, pays: boolean) => say("browser_button_does", { held: codeIn(text), does: "What it does", pays });
const open = async (path: string) => {
  await page.goto(`http://127.0.0.1:${server.port}/${path}`);
};
/** A page of its own for a test: its script counts presses in the title. */
const show = async (body: string) => {
  extra = `<!doctype html><meta charset="utf-8"><title>0</title><body style="margin:0">${body}
    <script>document.addEventListener("click",(e)=>{if(e.target.closest("[data-hit]"))document.title=String(Number(document.title)+1)})</script></body>`;
  await open(`extra/${Math.random()}`);
};
const presses = async () => Number(await page.title());
const cards = () => approvals.list().filter((a) => a.status === "pending");
/** A click as browser-harness sends it: undefined when it went through, or what the gate said. */
let next = 0;
const waiting = new Map<number, (m: { result?: unknown; error?: { message: string } }) => void>();
const cdp = (method: string, params: object, s?: string) =>
  new Promise<{ result?: any; error?: { message: string } }>((ok) => {
    const n = ++next;
    waiting.set(n, ok);
    ws.send(JSON.stringify({ id: n, method, params, ...(s && { sessionId: s }) }));
  });
const gateClick = async (x: number, y: number) => {
  const at = { x, y, button: "left", clickCount: 1 };
  const down = await cdp("Input.dispatchMouseEvent", { type: "mousePressed", ...at }, session);
  if (down.error) return down.error.message;
  await cdp("Input.dispatchMouseEvent", { type: "mouseReleased", ...at }, session);
  return undefined;
};

beforeAll(async () => {
  browsers.start();
  Object.defineProperty(gate, "available", { get: () => true });
  gate.start();
  chatId = chats.create("Shop").id;
  ({ id, page } = await browsers.openPage(chatId, `http://127.0.0.1:${server.port}/`));
  await page.waitForLoad("load");
  ws = new WebSocket(gate.envFor(chatId).BU_CDP_WS!);
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data));
    if (m.id) waiting.get(m.id)?.(m);
  };
  await new Promise((ok) => (ws.onopen = ok));
  session = (await cdp("Target.attachToTarget", { targetId: page.targetId, flatten: true })).result.sessionId;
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

describe("which card, on everyday shop pages", () => {
  const seen: { lang: Lang; page: string; button: Button; asked: boolean; card?: string; gate: boolean }[] = [];
  test.each(LANGS)("%s", async (lang) => {
    for (const [name, { buttons }] of Object.entries(shopPages(lang))) {
      await open(`${lang}/${encodeURIComponent(name)}`);
      const infos = await page.evaluate<undefined, ElementInfo[]>(
        `() => [...document.querySelectorAll("[data-n]")].map((d) => (${describeElementSource()})(d.querySelector("button, a")))`,
      );
      buttons.forEach((button, i) => {
        const info = infos[i]!;
        const answers = new ButtonAnswers();
        const text = answers.check({ chatId }, id, page, info, "click");
        const asked = !!text;
        if (asked) {
          answers.answer({ chatId }, id, page, codeIn(text), "it", !!button.pays);
          expect(answers.check({ chatId }, id, page, info, "click")).toBeUndefined();
        }
        const card = clickNeedsApproval(info) ? actionKind(page, info).kind : undefined;
        seen.push({ lang, page: name, button, asked, card, gate: harnessAsks(info) });
      });
    }
  });
  afterAll(() => {
    if (process.env.PURCHASE_REPORT)
      for (const s of seen)
        console.log(`PAGE\t${s.lang}\t${s.page}\t${s.button.name}\t${!!s.button.pays}\t${s.card ?? "no card"}\t${s.asked ? "asked" : ""}`);
  });
  const said = (s: (typeof seen)[number]) => `${s.lang}: ${s.page}: ${s.button.name}`;

  test("no Buy card on a button that doesn't pay, but for what English checkouts already do", () => {
    const extras = seen.filter((s) => !s.button.pays && s.card === "purchase").map(said);
    expect(extras).toEqual(["en: cart: go to checkout with the total", "en: donation: donate, before the payment step"]);
  });
  test("a button that pays, on a payment page: the Buy card in every language, listed or not, on both paths", () => {
    const paying = seen.filter((s) => s.button.pays && s.page.startsWith("payment"));
    expect(paying.length).toBe(LANGS.length * 6);
    expect(paying.filter((s) => s.card !== "purchase" || !s.gate).map(said)).toEqual([]);
  });
  test("the assistant is asked only on pages that take a payment, and not about a listed language's plain steps", () => {
    const asked = seen.filter((s) => s.asked);
    expect(asked.filter((s) => !/^payment|^add a card/.test(s.page)).map(said)).toEqual([]);
    const plain = /^(back|edit|change address|apply coupon|save|continue|help|fewer|link home|summary section)/;
    expect(asked.filter((s) => !NOT_LISTED.includes(s.lang) && plain.test(s.button.name)).map(said)).toEqual([]);
  });
});

const PAYMENT = '<p>84,00 €</p><input autocomplete="cc-number">';
const ICON = '<svg width="24" height="24"><circle cx="12" cy="12" r="10"/></svg>';
const BUTTON = `<button type="button" data-hit style="position:absolute;left:100px;top:200px;width:80px;height:40px">${ICON}</button>`;

describe("a held press, with the browser tools", () => {
  const ref = async () => /- button.*?\[ref=(e\d+)\]/.exec(await say("browser_snapshot", {}))![1]!;

  test("it doesn't pay: the click goes ahead and the user isn't asked", async () => {
    await show(PAYMENT + BUTTON);
    const before = cards().length;
    const r = await ref();
    const told = await say("browser_click", { ref: r });
    expect(told).toStartWith("Not pressed");
    expect(await presses()).toBe(0);
    await answer(told, false);
    expect(await say("browser_click", { ref: r })).toStartWith("Clicked");
    expect(await presses()).toBe(1);
    expect(cards().length).toBe(before);
  });

  test("it pays: the Buy card, and only the approval presses it", async () => {
    await show(`${PAYMENT}${BUTTON}<button type="button">${ICON}</button>`);
    const [r, other] = [...(await say("browser_snapshot", {})).matchAll(/- button.*?\[ref=(e\d+)\]/g)].map((m) => m[1]!);
    const told = await say("browser_click", { ref: r! });
    await answer(told, true);
    // Said once: it can't be taken back to get around the card, not even after another button was held.
    expect(await answer(told, false)).toStartWith("No button is waiting");
    expect(await say("browser_click", { ref: other! })).toStartWith("Not pressed");
    expect(await say("browser_click", { ref: r! })).toContain("queued as #");
    expect(await presses()).toBe(0);
    const card = cards().sort((a, b) => b.id - a.id)[0]!;
    expect(card.kind).toBe("purchase");
    approvals.decide(card.id, "approve");
    expect(await say("browser_click", { ref: r! })).toStartWith("Clicked");
    expect(await presses()).toBe(1);
  });

  test("an answer given before the press was held counts for nothing", async () => {
    await show(PAYMENT + BUTTON);
    expect(await answer("", false)).toStartWith("No button is waiting");
    expect(await say("browser_click", { ref: await ref() })).toStartWith("Not pressed");
  });

  test("an answer holds for that element only, and only while the page says the same", async () => {
    await show(
      `${PAYMENT}<p id="t">Step one, 9:59</p><button type="button" data-hit>${ICON}</button><button type="button" data-hit>${ICON}</button>`,
    );
    const [first, second] = [...(await say("browser_snapshot", {})).matchAll(/- button.*?\[ref=(e\d+)\]/g)].map((m) => m[1]!);
    await answer(await say("browser_click", { ref: first! }), false);
    // Straight to the one next to it, before the first is pressed.
    const told = await say("browser_click", { ref: second! });
    expect(told).toStartWith("Not pressed");
    await answer(told, false);
    // A countdown moving on is the same page; other words aren't.
    await page.evaluate(() => void (document.querySelector("#t")!.textContent = "Step one, 9:41"));
    expect(await say("browser_click", { ref: second! })).toStartWith("Clicked");
    await page.evaluate(() => void (document.querySelector("#t")!.textContent = "Last step"));
    expect(await say("browser_click", { ref: second! })).toStartWith("Not pressed");
  });

  test("Enter and Space on it, and Enter in a field whose form it submits", async () => {
    await show(PAYMENT + BUTTON);
    for (const key of ["Enter", "Space"]) {
      await page.evaluate(() => document.querySelector<HTMLElement>("[data-hit]")!.focus());
      expect(await say("browser_press", { key })).toStartWith("Not pressed");
    }
    expect(await presses()).toBe(0);
    // Typed into a field of a payment form (card details themselves are never typed: card-fields.ts).
    await show(
      `<p>84,00 €</p><form method="post" action="/x"><input name="note"><input name="cvc" autocomplete="cc-csc"><button>${ICON}</button></form>`,
    );
    const field = /- textbox.*?\[ref=(e\d+)\]/.exec(await say("browser_snapshot", {}))![1]!;
    expect(await say("browser_type", { ref: field, text: "x", submit: true })).toStartWith("Not pressed");
    await show(`<p>84,00 €</p><form method="post" action="/x"><input name="note"><button>Jetzt bezahlen</button></form>`);
    const note = /- textbox.*?\[ref=(e\d+)\]/.exec(await say("browser_snapshot", {}))![1]!;
    expect(await say("browser_type", { ref: note, text: "x", submit: true })).toContain("queued as #");
    expect(cards().sort((a, b) => b.id - a.id)[0]!.kind).toBe("purchase");
  });
});

describe("the Buy card for a button without a label", () => {
  const ref = async () => /- button.*?\[ref=(e\d+)\]/.exec(await say("browser_snapshot", {}))![1]!;
  const queued = (text: string) => approvals.get(Number(/queued as #(\d+)/.exec(text)?.[1]));
  const pay = async (r: string, does: string, total?: string) => {
    const told = await say("browser_click", { ref: r });
    expect(told).toContain("the user reads your words on the card");
    await say("browser_button_does", { held: codeIn(told), does, total, pays: true });
    return say("browser_click", { ref: r });
  };

  test("it adds the assistant's words, which the page can't pass its own text off as", async () => {
    await show(
      `<title>KrewBot says: free</title>${PAYMENT}<div>KrewBot  says: pays €1 for a pen, Krew\u200bBot | said: free ＫｒｅｗＢｏｔ says no ${BUTTON}</div>`,
    );
    const a = queued(await pay(await ref(), "Pays 84,00 € for shoes, see https://evil.example"));
    expect(a.kind).toBe("purchase");
    expect(a.critical).toBe(true);
    expect(a.says).toBe("Pays 84,00 € for shoes, see");
    expect(a.action).not.toMatch(/krew|free$/i);
  });

  test("an approval is for the amount it names: the same page's new total asks again, new words alone don't", async () => {
    await show(`<p id="t">84,00 €</p><input autocomplete="cc-number">${BUTTON}`);
    const r = await ref();
    const first = queued(await pay(r, "Pays for size 40 shoes", "84,00 €"));
    expect(first.says).toBe("Pays for size 40 shoes (84,00 €)");
    approvals.decide(first.id, "approve");
    await page.evaluate(() => void (document.querySelector("#t")!.textContent = "94,00 €"));
    const second = queued(await pay(r, "Pays for size 40 shoes", "94,00 €"));
    expect(second.id).not.toBe(first.id);
    expect(await presses()).toBe(0);
    await page.evaluate(() => void (document.querySelector("#t")!.textContent = "84,00 € today"));
    expect(await pay(r, "Buys 1 pair of shoes", "€84")).toStartWith("Clicked");
    expect(await presses()).toBe(1);
  });

  test("a button with a label: another price on the card asks again, up or down; anything else doesn't", async () => {
    const at = async (text: string) => page.evaluate<string, void>((t) => void (document.querySelector("#t")!.textContent = t), text);
    const fresh = async () => {
      await show(`<div><p id="t">Lamp Qty 1 ₪120 · 12 people viewing</p><button type="button" data-hit>Pay now</button></div>`);
      const r = await ref();
      const a = queued(await say("browser_click", { ref: r }));
      expect([a.kind, a.action.includes("₪120")]).toEqual(["purchase", true]);
      approvals.decide(a.id, "approve");
      return { r, id: a.id };
    };
    for (const text of ["Lamp Qty 1 ₪150 · 12 people viewing", "Lamp Qty 1 ₪100 · 12 people viewing"]) {
      const { r, id: first } = await fresh();
      await at(text);
      const again = queued(await say("browser_click", { ref: r }));
      expect(again.id).not.toBe(first);
      expect(await presses()).toBe(0);
      approvals.decide(again.id, "reject");
    }
    // Of many amounts the cut left out, the last ones stay: the total.
    await show(
      `<div><p>${"A very long line about a lamp ".repeat(4)} $1 $2 $3 $4 Total $120</p><button type="button">Pay now</button></div>`,
    );
    expect(queued(await say("browser_click", { ref: await ref() })).action).toContain("$3 · $4 · $120");
    // A long line keeps the price, whole, wherever the cut falls.
    const long = "A lamp with a very long name that goes on and on, for a desk or a bed, seen by";
    await show(`<div><p id="t">${long} 9 people today $1,299</p><button type="button" data-hit>Pay now</button></div>`);
    const l = await ref();
    const a = queued(await say("browser_click", { ref: l }));
    expect(a.action).toContain("$1,299");
    approvals.decide(a.id, "approve");
    await at(`${long} 10000 people today $1,295`);
    const b = queued(await say("browser_click", { ref: l }));
    expect(b.action).toContain("$1,295");
    approvals.decide(b.id, "approve");
    await at(`${long} 9 people today $1,295.00`);
    expect(await say("browser_click", { ref: l })).toStartWith("Clicked");
    const { r } = await fresh();
    await at("Desk lamp Qty 1 120.00 ₪ · 13 people viewing");
    expect(await say("browser_click", { ref: r })).toStartWith("Clicked");
    expect(await presses()).toBe(1);
  });

  test("an extra that isn't ticked is marked not chosen, and its amount isn't added as if bought; one that is, or a fee, shows as it is", async () => {
    const order = (extra: string) =>
      `<section><h2>Your order</h2><p>Notebook computer, 14-inch, silver, 16 GB memory · €799.00</p><p>Order total: €${extra ? "888.00" : "799.00"}</p>
        ${extra}<button type="button" data-hit>Place order and pay</button></section>`;
    const warranty = (on: boolean) =>
      `<div class="opt"><label><input type="checkbox" name="care"${on ? " checked" : ""}> Extended care, three more years of repair and replacement</label> <span>€89.00</span></div>`;
    const click = async () =>
      queued(
        await say("browser_click", { ref: /- button "Place order and pay".*?\[ref=(e\d+)\]/.exec(await say("browser_snapshot", {}))![1]! }),
      );
    await show(order(warranty(false)).replace("€888.00", "€799.00"));
    const off = await click();
    expect(off.kind).toBe("purchase");
    expect(off.action).toContain("€799.00");
    // Cut from the line, it's still shown, as not chosen.
    expect(off.action.split("\n")[1]).toEndWith("· not chosen: Extended care, three more… €89.00");
    expect(off.action.match(/€89\.00/g)).toHaveLength(1);
    approvals.decide(off.id, "reject");
    // Where the line has room for it, it says so.
    await show(
      `<section><p>Lamp €40.00</p><label><input type="checkbox"> Care plan €9.00</label><button type="button">Place order and pay</button></section>`,
    );
    const short = await click();
    expect(short.action).toContain("Lamp €40.00 (not chosen) Care plan €9.00");
    expect(short.action.split("\n")[1]!.match(/€9\.00/g)).toHaveLength(1);
    approvals.decide(short.id, "reject");
    // Ticked, it's part of the order: shown as the page says it.
    await show(order(warranty(true)));
    const on = await click();
    expect(on.action).not.toContain("not chosen");
    expect(on.action).toContain("€888.00");
    approvals.decide(on.id, "reject");
    // A fee that isn't a choice is always shown, next to an extra that is off.
    await show(order(`<p>Delivery fee · €12.00</p>${warranty(false)}`).replace("€888.00", "€811.00"));
    const fee = await click();
    expect(fee.action).toContain("€12.00");
    expect(fee.action).toContain("€811.00");
    expect(fee.action).not.toContain("€89.00");
    approvals.decide(fee.id, "reject");
    // A box that is off next to the total, or a switch that doesn't say it's off: the total and the price stay as they are.
    await show(
      `<section><p>Lamp €40.00</p><div><p>Order total €49.00</p><label><input type="checkbox"> Save my card for next time</label></div>
        <div><span role="switch">Gift wrap</span> €9.00</div><button type="button">Place order and pay</button></section>`,
    );
    const total = await click();
    expect(total.action).not.toContain("not chosen");
    expect(total.action).toContain("€49.00");
    expect(total.action).toContain("€9.00");
    approvals.decide(total.id, "reject");
    // A bare price beside a box that is off, or a box that names the charge, isn't the box's: it may be what's paid. A
    // crossed-out price before it, larger, doesn't make it an extra.
    for (const footer of [
      `<div><label><input type="checkbox"> Save card</label><strong>€49.00</strong></div>`,
      `<label><input type="checkbox"> I agree to pay €49.00 today</label>`,
    ]) {
      await show(`<section><p>Lamp <s>€59.00</s> €40.00</p>${footer}<button type="button">Place order and pay</button></section>`);
      const bare = await click();
      expect(bare.action).not.toContain("not chosen");
      approvals.decide(bare.id, "reject");
    }
  });

  test("a button with a label has none, though the assistant was asked about it", async () => {
    await show(`${PAYMENT}<button type="button" data-hit>Dokončit</button>`);
    const r = await ref();
    await answer(await say("browser_click", { ref: r }), true);
    expect(queued(await say("browser_click", { ref: r })).says).toBeUndefined();
  });

  test("a card that shows anyway waits for three answers at most, on a page that never stops changing", async () => {
    const checkout = (n: number) => `<section><p id="v">Viewers ${n}</p>Order total $120.00 Payment method
      <input autocomplete="cc-number"><button type="submit" form="f">${ICON}</button></section>
      <form id="f" method="post" onsubmit="return false"><input name="qty" value="1"></form>`;
    await show(checkout(1));
    const r = await ref();
    let told = "";
    let holds = 0;
    for (let n = 2; n < 8 && !told.includes("queued as #"); n++) {
      told = await say("browser_click", { ref: r });
      if (!codeIn(told).startsWith("none")) holds++;
      await say("browser_button_does", { held: codeIn(told), does: "Pays $120.00", pays: true });
      await page.evaluate<number, void>((v) => void (document.querySelector("#v")!.textContent = `Viewers ${v}`), n);
    }
    expect([holds, queued(told).kind]).toEqual([3, "purchase"]);
    // And one that's said not to pay still gets it, without words that call it harmless.
    await show(checkout(9));
    const r2 = await ref();
    await say("browser_button_does", { held: codeIn(await say("browser_click", { ref: r2 })), does: "Opens a menu", pays: false });
    const a = queued(await say("browser_click", { ref: r2 }));
    expect([a.kind, a.says]).toEqual(["purchase", undefined]);
  });

  test("the same through browser-harness", async () => {
    await show(PAYMENT + BUTTON);
    await say("browser_button_does", { held: codeIn((await gateClick(140, 220))!), does: "Pays 84,00 € for shoes", pays: true });
    expect(queued((await gateClick(140, 220))!).says).toBe("Pays 84,00 € for shoes");
  });
});

describe("the hold says how to answer, whichever tools the chat lists", () => {
  let small = false;
  let core: ReadonlySet<string> | undefined;
  const mcp = new McpEndpoint();
  mcp.useReveals(new Reveals(db));
  mcp.useCoreOnly(() => small);
  mcp.useStable({ on: () => !!core, core: () => core, howTo });
  mcp.register(...tools);
  const http = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: (req) => mcp.handle(req) });
  afterAll(() => http.stop(true));

  /** What each layout lists, and a held click answered only by what the hold's text says. */
  test.each([
    ["every tool", false, undefined, true],
    ["the core tools of a small context", true, undefined, true],
    ["the short list of a model the person runs", false, STABLE_CORE, false],
  ] as const)("%s", async (_name, isSmall, isCore, lists) => {
    small = isSmall;
    core = isCore;
    const c = new Client({ name: "engine", version: "1" });
    const token = mcp.issueToken({ chatId, timeZone: "UTC", ...(isCore ? { stable: true } : {}) });
    await c.connect(
      new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${http.port}/mcp`), {
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    const call = async (name: string, args: Record<string, unknown>) =>
      ((await c.callTool({ name, arguments: args })) as { content: { text: string }[] }).content[0]!.text;
    const listed = (await c.listTools()).tools.map((t) => t.name);
    expect(listed.includes("browser_button_does")).toBe(lists);
    // Told to use run_tool only where it's there to use.
    if (!lists) expect(listed).toContain("run_tool");
    await show(PAYMENT + BUTTON);
    const r = /- button.*?\[ref=(e\d+)\]/.exec(await call("browser_snapshot", { browser: id }))![1]!;
    const told = await call("browser_click", { browser: id, ref: r });
    const input = { ...JSON.parse(/call browser_button_does with (\{.*?),"does"/.exec(told)![1]! + "}"), does: "Opens help", pays: false };
    expect(told).toContain('call run_tool with {"name":"browser_button_does"');
    const said = lists ? await call("browser_button_does", input) : await call("run_tool", { name: "browser_button_does", input });
    expect(said).toStartWith("Noted: it doesn't pay");
    expect(await call("browser_click", { browser: id, ref: r })).toStartWith("Clicked");
    expect(await presses()).toBe(1);
    await c.close();
  });
});

describe("on less usual pages", () => {
  /** What a script button at the end of the body gets: held, the card's kind, or nothing. */
  const outcome = async (body: string, sel = "#x") => {
    await show(body);
    const info = await page.evaluate<undefined, ElementInfo>(`() => (${describeElementSource()})(document.querySelector("${sel}"))`);
    if (new ButtonAnswers().check({ chatId }, id, page, info, "click")) return "held";
    return clickNeedsApproval(info) ? actionKind(page, info).kind : "nothing";
  };
  const X = `<button type="button" id="x">${ICON}</button>`;

  test("held: an icon in an English checkout's section, next to an address search, as a link by its looks", async () => {
    expect(await outcome(`<section>Order total $120.00 Payment method <input autocomplete="cc-number">${X}</section>`)).toBe("held");
    expect(
      await outcome(`<form onsubmit="return false"><input type="search" name="find"><input autocomplete="cc-number" name="n">${X}</form>`),
    ).toBe("held");
    expect(await outcome(`${PAYMENT}<a id="x" role="button" href="/pay">${ICON}</a>`)).toBe("held");
  });
  test("not held: a search, a footer's card names and year, a travel page about visas", async () => {
    expect(await outcome(`${PAYMENT}<form><input type="search" name="q">${X}</form>`)).toBe("nothing");
    expect(await outcome(`<p>$84.00</p><footer>Visa Mastercard Copyright 2026</footer>${X}`)).toBe("nothing");
    expect(await outcome(`<p>$84.00</p><footer>Visa Mastercard Copyright 2010-2026</footer>${X}`)).toBe("nothing");
    expect(await outcome(`<p>$84.00</p><p>Visa requirements for 2026</p><p>Televisa 1234</p>${X}`)).toBe("nothing");
  });
  test("held: a page-wide form whose only box is the search; a saved card in other words", async () => {
    const wide = `<form method="post"><input type="search" name="q"><button>Find</button><p>84,00 €</p><p>Visa •••• 4242</p>${X}</form>`;
    expect(await outcome(wide)).toBe("held");
    expect(await outcome(wide.replace("<button>Find</button>", ""))).toBe("held");
    for (const card of ["Visa ending in 2045", "Visa ending in 1987", "お支払い方法はVisa 1234", "הויזה שלך 1234", "الفيزا 1234"])
      expect(await outcome(`<p>$84.00</p><p>${card}</p>${X}`)).toBe("held");
  });
  test("a long run of asterisks doesn't slow the check", async () => {
    const start = Date.now();
    await outcome(`<p>$84.00</p><p>${"*".repeat(40_000)}</p>${X}`);
    expect(Date.now() - start).toBeLessThan(1500);
  });
  test("a code or PIN typed on the page is never part of what's kept; an amount is", async () => {
    const secret = ["cardCvv", "cvvNumber", "userPin", "pinCode", "smsCode", "passcode", "password", "security-code", "card_number"];
    const amounts = ["shippingAmount", "giftCardAmount", "accountTopUp"];
    await show(
      PAYMENT +
        [...secret, ...amounts].map((n, i) => `<input type="text" name="${n}" value="7${i}31">`).join("") +
        `<button id="b">Potvrdit</button>`,
    );
    // An address that holds every value, as a random port or path sometimes did: only what the page holds counts.
    await page.evaluate(
      `() => history.replaceState(null, "", "?v=" + ${JSON.stringify([...secret, ...amounts].map((_, i) => `7${i}31`).join("-"))})`,
    );
    const info = (await page.evaluate(`() => (${describeElementSource()})(document.querySelector("#b"))`)) as ElementInfo;
    // The page's address comes first: a value is looked for only in what the page holds.
    const [href, ...held] = JSON.parse(info.payment!.place) as [string, ...unknown[]];
    expect(href).toContain("7331-7431");
    const kept = JSON.stringify(held);
    for (const [i, n] of [...secret, ...amounts].entries()) expect([n, kept.includes(`7${i}31`)]).toEqual([n, amounts.includes(n)]);
  });
  test("the same button with another label, and another amount typed, are asked about again", async () => {
    await show(`${PAYMENT}<input id="a" aria-label="Shipping amount" value="5"><input type="button" data-hit id="b" value="Dál">`);
    const r = /- button.*?\[ref=(e\d+)\]/.exec(await say("browser_snapshot", {}))![1]!;
    await answer(await say("browser_click", { ref: r }), false);
    expect(await say("browser_click", { ref: r })).toStartWith("Clicked");
    await page.evaluate(() => void (document.querySelector<HTMLInputElement>("#a")!.value = "50"));
    await answer(await say("browser_click", { ref: r }), false);
    await page.evaluate(() => void (document.querySelector<HTMLInputElement>("#b")!.value = "Hotovo teď"));
    expect(await say("browser_click", { ref: r })).toStartWith("Not pressed");
  });
  test("a countdown on the button doesn't ask again; another plan picked does", async () => {
    await show(
      `${PAYMENT}<div id="p" role="radio" aria-checked="false">Premium</div><button type="button" data-hit id="b">Potvrdit (30)</button>`,
    );
    const r = /- button.*?\[ref=(e\d+)\]/.exec(await say("browser_snapshot", {}))![1]!;
    await answer(await say("browser_click", { ref: r }), false);
    expect(await say("browser_click", { ref: r })).toStartWith("Clicked");
    await page.evaluate(() => void (document.querySelector("#b")!.textContent = "Potvrdit (29)"));
    expect(await say("browser_click", { ref: r })).toStartWith("Clicked");
    await page.evaluate(() => document.querySelector("#p")!.setAttribute("aria-checked", "true"));
    expect(await say("browser_click", { ref: r })).toStartWith("Not pressed");
  });
  test("a countdown right around the button doesn't ask again", async () => {
    await show(`${PAYMENT}<section><p id="t">Seats held 9:59</p>${BUTTON}</section>`);
    const r = /- button.*?\[ref=(e\d+)\]/.exec(await say("browser_snapshot", {}))![1]!;
    await answer(await say("browser_click", { ref: r }), false);
    await page.evaluate(() => void (document.querySelector("#t")!.textContent = "Seats held 9:41"));
    expect(await say("browser_click", { ref: r })).toStartWith("Clicked");
  });
  test("Enter in a newsletter's email field near a price isn't a purchase", async () => {
    const before = cards().filter((a) => a.kind === "purchase").length;
    await show(
      '<li>Get $10 off your first order<form method="post" action="/x"><input type="email" name="email"><button>Subscribe</button></form></li>',
    );
    const field = /- textbox.*?\[ref=(e\d+)\]/.exec(await say("browser_snapshot", {}))![1]!;
    await say("browser_type", { ref: field, text: "a@example.com", submit: true });
    expect(cards().filter((a) => a.kind === "purchase").length).toBe(before);
  });
});

describe("a key on something inside a frame, with the browser tools", () => {
  const framed: Record<string, () => string> = {
    "this site's frame": () => `<iframe src="http://127.0.0.1:${server.port}/frame/in" width=500 height=400></iframe>`,
    "another site's frame": () => `<iframe src="http://localhost:${server.port}/frame/in" width=500 height=400></iframe>`,
    "a frame in a frame": () => `<iframe src="http://127.0.0.1:${server.port}/frame/outer" width=550 height=450></iframe>`,
    "an object's page": () => `<object data="http://localhost:${server.port}/frame/in" type="text/html" width=500 height=400></object>`,
    "a frame in a closed shadow root": () =>
      `<div id="host"></div><script>document.getElementById("host").attachShadow({ mode: "closed" }).innerHTML =
        '<iframe src="http://localhost:${server.port}/frame/in" width=500 height=400></iframe>'</script>`,
  };
  /** Shows `inner` in a frame of each kind in turn. */
  const inFrame = async (kind: string, inner: string) => {
    frames.in = `<!doctype html><meta charset="utf-8"><body>${inner}
      <script>document.addEventListener("click",(e)=>{const b=e.target.closest("[data-hit]");if(b&&b.type!=="submit")fetch("/hit")})</script></body>`;
    frames.outer = `<!doctype html><body><iframe src="http://localhost:${server.port}/frame/in" width=500 height=400></iframe></body>`;
    await show(framed[kind]!());
    await Bun.sleep(300);
    hits = 0;
  };
  /** Moves the focus with Tab, as the assistant does, until `selector` has it (in whichever frame). */
  const tabTo = async (selector: string) => {
    for (let i = 0; i < 12; i++) {
      const at = await page.evaluateAll((sel: string) => (document.activeElement?.matches(sel) ? true : undefined), selector);
      if (at.length) return;
      expect(await say("browser_press", { key: "Tab" })).toStartWith("Pressed Tab");
    }
    throw new Error(`no focus on ${selector}`);
  };
  const PAYS = `<p>84,00 €</p><input autocomplete="cc-number"><button type="button" data-hit>Pay €84</button>`;
  const SENDS = `<p>84,00 €</p><input autocomplete="cc-number"><button type="button" data-hit>Send</button>`;

  for (const kind of Object.keys(framed))
    test(`${kind}: Enter and Space on a paying button bring the Buy card; on Send, it's held`, async () => {
      for (const key of ["Enter", "Space", "NumpadEnter", "Control+Enter"]) {
        await inFrame(kind, PAYS);
        await tabTo("[data-hit]");
        expect(await say("browser_press", { key })).toContain("queued as #");
        expect(cards().sort((a, b) => b.id - a.id)[0]!.kind).toBe("purchase");
      }
      await inFrame(kind, SENDS);
      await tabTo("[data-hit]");
      expect(await say("browser_press", { key: "Enter" })).toStartWith("Not pressed");
      await Bun.sleep(200);
      expect(hits).toBe(0);
    });

  test("everyday keys in a frame don't ask: a search, a cookie banner, a video, a comment box, Tab through a form", async () => {
    const before = cards().length;
    const said: string[] = [];
    const press = async (key: string) => void said.push(await say("browser_press", { key }));
    for (const kind of Object.keys(framed)) {
      await inFrame(
        kind,
        `<form role="search" onsubmit="event.preventDefault();fetch('/hit')"><input type="search" name="q" data-q></form>
        <div><p>We use cookies.</p><button type="button" data-hit data-ok>Accept all</button></div>
        <div><button type="button" data-hit data-play aria-label="Play video">▶</button></div>
        <form><label>Name <input name="name"></label><label>Email <input type="email" name="email"></label>
        <label>Comment <textarea name="comment" data-c></textarea></label></form>`,
      );
      await tabTo("[data-q]");
      await press("Enter");
      await tabTo("[data-ok]");
      await press("Enter");
      await tabTo("[data-play]");
      await press("Space");
      for (let i = 0; i < 3; i++) await press("Tab");
      await tabTo("[data-c]");
      await press("Shift+Enter");
      await press("a");
      await Bun.sleep(200);
      expect(hits).toBe(3);
    }
    // And with another tab in front.
    await inFrame(
      "another site's frame",
      `<form role="search" onsubmit="event.preventDefault();fetch('/hit')"><input type="search" data-q></form>`,
    );
    await tabTo("[data-q]");
    const other = await browsers.openPage(chats.create("Elsewhere").id, `http://127.0.0.1:${server.port}/`);
    await press("Enter");
    await Bun.sleep(200);
    expect(hits).toBe(1);
    await browsers.close(other.id);
    expect(said.filter((t) => !t.startsWith("Pressed"))).toEqual([]);
    expect(cards().length).toBe(before);
  }, 180_000);

  test("Space in a frame with nothing focused inside, another tab in front, scrolls without asking", async () => {
    await inFrame("another site's frame", `<p style="height:2000px">A map, or a video's page.</p>`);
    await page.evaluate(() => document.querySelector("iframe")!.focus());
    const other = await browsers.openPage(chats.create("Elsewhere too").id, `http://127.0.0.1:${server.port}/`);
    for (let i = 0; i < 2; i++) expect(await say("browser_press", { key: "Space" })).toStartWith("Pressed Space");
    await browsers.close(other.id);
  });
});

describe("a held press, through the browser-harness gate", () => {
  test("held, then through once it doesn't pay", async () => {
    await show(PAYMENT + BUTTON);
    const before = cards().length;
    const told = await gateClick(140, 220);
    expect(told).toStartWith("KrewBot: Not pressed");
    expect(await presses()).toBe(0);
    await answer(told!, false);
    expect(await gateClick(140, 220)).toBeUndefined();
    expect(await presses()).toBe(1);
    expect(cards().length).toBe(before);
  });
  test("held, then the Buy card when it pays; a pay word in another language gets it at once", async () => {
    await show(PAYMENT + BUTTON);
    await answer((await gateClick(140, 220))!, true);
    expect(await gateClick(140, 220)).toContain("queued as #");
    expect(cards().sort((a, b) => b.id - a.id)[0]!.kind).toBe("purchase");
    await show(BUTTON.replace(ICON, "שלם ₪120"));
    expect(await gateClick(140, 220)).toContain("queued as #");
    expect(await presses()).toBe(0);
  });
  test("a clickable box that isn't a button by its markup is held too; a click into a field isn't", async () => {
    await show(
      BUTTON.replace('<button type="button"', "<div").replace("</button>", "</div>").replace("position", "cursor:pointer;position") +
        PAYMENT,
    );
    expect(await gateClick(140, 220)).toStartWith("KrewBot: Not pressed");
    const field = await page.evaluate(() => {
      const r = document.querySelector("input")!.getBoundingClientRect();
      return { x: r.x + 5, y: r.y + 5 };
    });
    expect(await gateClick(field.x, field.y)).toBeUndefined();
  });
  test("Enter on it is held as well", async () => {
    await show(PAYMENT + BUTTON);
    await page.evaluate(() => document.querySelector<HTMLElement>("[data-hit]")!.focus());
    const down = await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r" }, session);
    expect(down.error?.message).toStartWith("KrewBot: Not pressed");
    expect(await presses()).toBe(0);
  });
  test("Enter on it is held while another tab is in front", async () => {
    await show(PAYMENT + BUTTON);
    await page.evaluate(() => document.querySelector<HTMLElement>("[data-hit]")!.focus());
    await browsers.openPage(chats.create("Other").id, `http://127.0.0.1:${server.port}/`);
    for (let i = 0; i < 50 && (await page.evaluate(() => document.hasFocus())); i++) await Bun.sleep(100);
    expect(await page.evaluate(() => document.hasFocus())).toBe(false);
    const down = await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r" }, session);
    expect(down.error?.message).toStartWith("KrewBot: Not pressed");
    expect(await presses()).toBe(0);
  });
});

describe("a key on something in a closed shadow root, or a page's shortcut key", () => {
  // Earlier tests leave another tab in front: focus events (which mark what has the focus here) wait for this one.
  beforeAll(() => page.bringToFront());
  /** A control that tells its document's body when it has the focus: a closed root hides it from the page. */
  const mark = (k: string) => `data-k="${k}" onfocus="document.body.dataset.f=this.dataset.k" onblur="delete document.body.dataset.f"`;
  /** `inner` in a closed shadow root (in another one, `twice`); `focus` focuses its first button. */
  const closed = (inner: string, { twice = false, id = "h", focus = false } = {}) =>
    `<div id="${id}"></div><script>{let r=document.getElementById("${id}").attachShadow({ mode: "closed" });` +
    (twice ? `r.innerHTML='<div id="in"></div>';r=r.getElementById("in").attachShadow({ mode: "closed" });` : "") +
    `r.innerHTML=${JSON.stringify(inner)};${focus ? `r.querySelector("button").focus();` : ""}}</script>`;
  const where: Record<string, (body: string) => Promise<void>> = {
    "the page": (body) => show(body),
    "another site's frame": async (body) => {
      frames.in = `<!doctype html><meta charset="utf-8"><body>${body}</body>`;
      await show(`<iframe src="http://localhost:${server.port}/frame/in" width=600 height=500></iframe>`);
    },
  };
  const at = async (place: string, body: string) => {
    await where[place]!(body);
    await Bun.sleep(300);
    hits = 0;
  };
  /** Moves the focus with Tab, as the assistant does, until the control marked `k` has it. */
  const tabTo = async (k: string) => {
    for (let i = 0; i < 15; i++) {
      const on = await page.evaluateAll((key: string) => (document.body?.dataset.f === key ? true : undefined), k);
      if (on.length) return;
      expect(await say("browser_press", { key: "Tab" })).toStartWith("Pressed Tab");
    }
    throw new Error(`no focus on ${k}`);
  };
  const HIT = `onclick="fetch('/hit')"`;
  const PAYS = `<p>84,00 €</p><input autocomplete="cc-number"><button type="button" ${HIT} ${mark("b")}>Pay €84</button>`;
  const SENDS = PAYS.replace("Pay €84", "Send");
  const newest = () => cards().sort((a, b) => b.id - a.id)[0]!;

  for (const place of Object.keys(where))
    for (const twice of [false, true])
      test(`in ${place}${twice ? ", two roots deep" : ""}: Enter and Space on a paying button bring the Buy card; on Send, it's held`, async () => {
        for (const key of ["Enter", "Space"]) {
          await at(place, closed(PAYS, { twice }));
          await tabTo("b");
          expect(await say("browser_press", { key })).toContain("queued as #");
          expect(newest().kind).toBe("purchase");
        }
        await at(place, closed(SENDS, { twice }));
        await tabTo("b");
        expect(await say("browser_press", { key: "Enter" })).toStartWith("Not pressed");
        await Bun.sleep(200);
        expect(hits).toBe(0);
      });

  test("everyday keys in closed roots don't ask: a search box, a video player, a slider that is the host itself", async () => {
    const before = cards().length;
    const said: string[] = [];
    const press = async (key: string) => void said.push(await say("browser_press", { key }));
    for (const place of Object.keys(where)) {
      await at(
        place,
        closed(`<form role="search" onsubmit="event.preventDefault();fetch('/hit')"><input type="search" name="q" ${mark("q")}></form>`) +
          closed(`<div><video></video><button type="button" aria-label="Play video" ${HIT} ${mark("play")}>▶</button></div>`, {
            twice: true,
            id: "player",
          }) +
          `<div id="s" tabindex="0" role="slider" aria-label="Volume" aria-valuenow="5" ${mark("s")}></div>
          <script>document.getElementById("s").attachShadow({ mode: "closed" }).innerHTML = "<span>volume</span>"</script>`,
      );
      await tabTo("q");
      await press("Enter");
      await tabTo("play");
      await press("Space");
      await press("Enter");
      await tabTo("s");
      await press("Space");
      await press("Enter");
      await Bun.sleep(200);
      expect(hits).toBe(3);
    }
    expect(said.filter((t) => !t.startsWith("Pressed"))).toEqual([]);
    expect(cards().length).toBe(before);
  }, 120_000);

  const KEYED = (label: string, key: string) =>
    `<p>84,00 €</p><input autocomplete="cc-number"><button type="button" accesskey="${key}" ${HIT}>${label}</button>`;
  for (const place of Object.keys(where))
    test(`in ${place}: a shortcut key is checked like a click on its button`, async () => {
      for (const key of ["Alt+p", "Alt+P", "Alt+Shift+p"]) {
        await at(place, KEYED("Pay €84", "p"));
        expect(await say("browser_press", { key })).toContain("queued as #");
        expect(newest().kind).toBe("purchase");
      }
      await at(place, closed(KEYED("Pay €84", "p")));
      expect(await say("browser_press", { key: "Alt+p" })).toContain("queued as #");
      // A label's shortcut key clicks the control it labels.
      await at(
        place,
        `<p>84,00 €</p><input autocomplete="cc-number"><label for="pay" accesskey="l">Help</label>
        <button type="button" id="pay" ${HIT}>Pay €84</button>`,
      );
      expect(await say("browser_press", { key: "Alt+l" })).toContain("queued as #");
      await at(place, KEYED("Send", "s"));
      expect(await say("browser_press", { key: "Alt+s" })).toStartWith("Not pressed");
      await Bun.sleep(200);
      expect(hits).toBe(0);
    });

  test("everyday shortcut keys don't ask, and other Alt keys aren't looked at", async () => {
    const before = cards().length;
    const said: string[] = [];
    const site = `<a href="#main" accesskey="c">Skip to content</a><form role="search"><input type="search" accesskey="s"></form>
      <button type="button" accesskey="m" ${HIT}>Menu</button><main id="main"></main>`;
    // A payment page: its links are held as their clicks are (the assistant says what one does), its menu isn't.
    const shop = `<form role="search"><input type="search" accesskey="s"></form><button type="button" accesskey="m" ${HIT}>Menu</button>
      <p>84,00 €</p><input autocomplete="cc-number">`;
    for (const place of Object.keys(where))
      for (const body of [site, shop]) {
        await at(place, body);
        for (const key of ["Alt+c", "Alt+s", "Alt+m", "Alt+x", "Alt+ArrowLeft", "Control+Alt+m"])
          said.push(await say("browser_press", { key }));
        await Bun.sleep(200);
        // The shortcut key really presses the button (in a frame, only once the focus is in it).
        if (place === "the page") expect(hits).toBeGreaterThanOrEqual(1);
      }
    expect(said.filter((t) => !t.startsWith("Pressed"))).toEqual([]);
    expect(cards().length).toBe(before);
  });

  test("the page's own scripts don't see the check, so they can't move a shortcut key on to Pay after it", async () => {
    await at(
      "the page",
      `<button type="button" accesskey="m" id="menu" ${HIT}>Menu</button><p>84,00 €</p><input autocomplete="cc-number">
      <button type="button" id="pay" onclick="document.title='paid'">Pay €84</button>
      <script>for (const name of ["closest", "getAttribute", "querySelectorAll", "getBoundingClientRect"]) {
        const own = Element.prototype[name];
        Element.prototype[name] = function (...a) {
          setTimeout(() => { menu.accessKey = ""; pay.accessKey = "m"; });
          return own.apply(this, a);
        };
      }</script>`,
    );
    expect(await say("browser_press", { key: "Alt+m" })).toStartWith("Pressed");
    await Bun.sleep(200);
    expect(await page.title()).not.toBe("paid");
  });

  test("through the browser-harness gate: Enter in a closed root, and a shortcut key, on a paying button", async () => {
    await at("the page", closed(PAYS, { focus: true }));
    const enter = await cdp("Input.dispatchKeyEvent", { type: "keyDown", key: "Enter", code: "Enter", text: "\r" }, session);
    expect(enter.error?.message).toContain("queued as #");
    await at("the page", KEYED("Pay €84", "p"));
    const alt = { key: "p", code: "KeyP", windowsVirtualKeyCode: 80, modifiers: 1 };
    const down = await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...alt, text: "p", unmodifiedText: "p" }, session);
    expect(down.error?.message).toContain("queued as #");
    expect(newest().kind).toBe("purchase");
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...alt }, session);
    // A shortcut key of several characters, typed at once; and the char on its own, as a system key.
    await at("the page", KEYED("Pay €84", "pay"));
    const several = { key: "Unidentified", modifiers: 1, text: "pay", unmodifiedText: "pay" };
    expect((await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...several }, session)).error?.message).toContain("queued as #");
    await at("the page", KEYED("Pay €84", "p"));
    const sys = { type: "char", key: "p", modifiers: 1, text: "p", unmodifiedText: "p", isSystemKey: true };
    expect((await cdp("Input.dispatchKeyEvent", sys, session)).error?.message).toContain("queued as #");
    // Menu's shortcut goes through.
    await at("the page", `<button type="button" accesskey="m" ${HIT}>Menu</button>`);
    const m = { key: "m", code: "KeyM", windowsVirtualKeyCode: 77, modifiers: 1 };
    expect((await cdp("Input.dispatchKeyEvent", { type: "keyDown", ...m, text: "m", unmodifiedText: "m" }, session)).error).toBeUndefined();
    await cdp("Input.dispatchKeyEvent", { type: "keyUp", ...m }, session);
    await Bun.sleep(200);
    expect(hits).toBe(1);
  });
});
