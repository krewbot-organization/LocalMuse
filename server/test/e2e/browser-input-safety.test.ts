// What the browser's input does is what was inspected and approved (design §14): typing never clicks a
// button or presses Enter, a click never lands on something covering the element, a page dialog never
// hangs the tab, and the page itself is the size asked for.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Browsers, VIEWPORT } from "../../src/browser/browsers.ts";
import { StaleRef, type Tab } from "../../src/browser/tab.ts";
import { clickNeedsApproval, inspect, keyNeedsApproval } from "../../src/browser/actions.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { until } from "../support/wait.ts";

const dir = mkdtempSync(join(tmpdir(), "browser-input-"));
const db = openDatabase(join(dir, "db.sqlite"));
// Stands in for one of the server's own ports (guarded), and for any other site on this machine.
const hits: string[] = [];
const serve = () =>
  Bun.serve({
    port: 0,
    fetch: (r) => (
      hits.push(`${new URL(r.url).port}${new URL(r.url).pathname}`),
      new Response("<title>ok</title>", { headers: { "content-type": "text/html" } })
    ),
  });
const guarded = serve();
const other = serve();
const browsers = new Browsers({
  profileDir: join(dir, "profile"),
  events: new EventHub(db),
  engine: () => "chromium",
  blockedPorts: () => [guarded.port!],
});
let page: Tab;

beforeAll(async () => {
  page = (await browsers.openPage("chat", "about:blank")).page;
}, 60_000);
afterAll(async () => {
  try {
    await browsers.stop();
  } finally {
    db.close();
    void guarded.stop();
    void other.stop();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

/** Shows this HTML, once the document has settled (its navigation event would clear refs taken sooner). */
async function show(html: string, on = page): Promise<void> {
  await on.setContent(html);
  await on.waitForLoad("load");
  await Bun.sleep(200);
}

/** The ref of the first snapshot line that mentions `name`. */
async function refOf(name: string, on = page): Promise<string> {
  const line = (await on.snapshot()).split("\n").find((l) => l.includes(name));
  const ref = line?.match(/\[ref=(e\d+)\]/)?.[1];
  if (!ref) throw new Error(`no ref for ${name} in:\n${await on.snapshot()}`);
  return ref;
}

const log = () => page.evaluate(() => (document.getElementById("log") as HTMLElement).textContent);

test("typing into a button is refused, and the button isn't pressed", async () => {
  await show(`<div id=log></div><button onclick="log.textContent='pressed'">Place order</button>`);
  await expect(page.fill(await refOf("Place order"), "hi")).rejects.toThrow(/isn't a text field/);
  expect(await log()).toBe("");
}, 30_000);

test("a line break in typed text doesn't press Enter: the form isn't submitted", async () => {
  await show(`<div id=log></div><form onsubmit="log.textContent='submitted'; return false"><input aria-label="Name"></form>`);
  await page.fill(await refOf("Name"), "foo\nbar");
  await Bun.sleep(300);
  expect(await log()).toBe("");
  expect(await page.evaluate(() => document.querySelector("input")!.value)).toBe("foobar");
}, 30_000);

test("in a text area, a line break is a line break", async () => {
  await show(`<textarea aria-label="Message"></textarea>`);
  await page.fill(await refOf("Message"), "one\ntwo");
  expect(await page.evaluate(() => document.querySelector("textarea")!.value)).toBe("one\ntwo");
}, 30_000);

test("a click on an element covered by something else is refused, and neither gets it", async () => {
  await show(`<div id=log></div>
    <a href="#" onclick="log.textContent='link'; return false" style="position:absolute;top:100px;left:100px">Read more</a>
    <button onclick="log.textContent='overlay'" style="position:absolute;top:80px;left:80px;width:200px;height:60px;opacity:0.01">Confirm purchase</button>`);
  await expect(page.click(await refOf("Read more"))).rejects.toThrow(/covered.*Confirm purchase/);
  expect(await log()).toBe("");
}, 30_000);

test("a link covered by another link to the same place (a result card that is one big link) is clicked", async () => {
  // Reddit's search results: the title is a link, and the whole card is another link to the same thread, on top.
  await show(`<div id=log></div>
    <div style="position:relative;width:400px;height:80px">
      <a href="#thread" onclick="log.textContent='card'; return false" aria-label="Open thread" style="position:absolute;inset:0;z-index:1"></a>
      <a href="#thread" onclick="log.textContent='title'; return false" style="position:relative">Luca Cerchione, the guy who said</a>
    </div>`);
  await page.click(await refOf("Luca Cerchione"));
  expect(await log()).toBe("card");
}, 30_000);

test("a stale ref points to the same element the page re-rendered, without clicking it", async () => {
  // WhatsApp: a message's options button is a new element each time it shows.
  await show(`<div id=log></div><div id=msg><button onclick="log.textContent='old'">Open message options</button></div>`);
  const old = await refOf("Open message options");
  await page.evaluate(() => {
    document.getElementById("msg")!.innerHTML = `<button onclick="log.textContent='new'">Open message options</button>`;
  });
  const err = await page.click(old).catch((e: unknown) => e);
  expect(err).toBeInstanceOf(StaleRef);
  const hint = await page.sameElementNow(old);
  expect(hint).toMatch(/^The same button "Open message options" is now e\d+\.$/);
  expect(hint).not.toContain(`${old}.`);
  expect(await log()).toBe("");
}, 30_000);

test("a click on an uncovered element, or on text inside a button, goes through", async () => {
  await show(`<div id=log></div><button onclick="log.textContent='ok'"><span>Save</span> draft</button>`);
  await page.click(await refOf("Save"));
  expect(await log()).toBe("ok");
}, 30_000);

test("a page's alert or confirm doesn't hang the tab: it's answered, and the agent is told", async () => {
  await show(
    `<div id=log></div><button onclick="alert('Session expired'); log.textContent = confirm('Delete?') ? 'yes' : 'no'">Go</button>`,
  );
  await page.click(await refOf("Go"));
  expect(await log()).toBe("no");
  const said = page.takeDialogs();
  expect(said[0]).toContain("Session expired");
  expect(said[1]).toMatch(/Delete\?.*cancelled/);
  expect(page.takeDialogs()).toEqual([]);
}, 30_000);

test("the page itself, not the window around it, is the size asked for", async () => {
  expect(await page.evaluate(() => ({ width: innerWidth, height: innerHeight }))).toEqual(VIEWPORT);
}, 30_000);

test("popups the page opens can't reach the server's ports either, and close with their tab", async () => {
  const b = await browsers.openPage("chat", "about:blank");
  const tabs = async () =>
    (await b.page.cdp.send<{ targetInfos: { type: string; url: string }[] }>("Target.getTargets")).targetInfos.filter(
      (t) => t.type === "page",
    );
  const before = (await tabs()).length;
  hits.length = 0;
  await show(
    `<a href="http://127.0.0.1:${guarded.port}/link" target=_blank>Link to the server</a>
     <button onclick="window.open('http://127.0.0.1:${guarded.port}/open')">Open the server</button>
     <button onclick="window.open('http://127.0.0.1:${other.port}/elsewhere')">Open elsewhere</button>`,
    b.page,
  );
  await b.page.click(await refOf("Link to the server", b.page));
  await b.page.click(await refOf("Open the server", b.page));
  await b.page.click(await refOf("Open elsewhere", b.page));
  // Other sites still open in popups; the guarded port is never reached.
  await until("the popup elsewhere to load", () => hits.includes(`${other.port}/elsewhere`));
  await until("three popups", async () => (await tabs()).length === before + 3);
  expect(hits.filter((h) => h.startsWith(`${guarded.port}/`))).toEqual([]);
  await browsers.close(b.id);
  await until("the popups to close with their tab", async () => (await tabs()).length === before - 1);
}, 60_000);

test("a click on a link that opens a new tab doesn't leave the tab waiting for a load that never comes", async () => {
  await show(`<a href="http://127.0.0.1:${other.port}/new" target=_blank>New tab</a>`);
  const started = Date.now();
  await page.click(await refOf("New tab"));
  expect(await page.waitForLoad("domcontentloaded", 10_000)).toBe(true);
  expect(Date.now() - started).toBeLessThan(5_000);
}, 30_000);

test("a browser the user is watching stays open when the agent's turn ends", async () => {
  const b = await browsers.openPage("watched", "about:blank");
  const stop = await browsers.watch(b.id, "device-1", () => true);
  expect(await browsers.closeFinished("watched")).toEqual([]);
  // Done, but watched: it closes when the user stops watching.
  expect(browsers.list("watched").map((x) => x.id)).toEqual([b.id]);
  stop();
  await until("it to close", () => browsers.list("watched").length === 0);
}, 30_000);

test("a live view that goes and comes back at once still gets the screencast", async () => {
  const b = await browsers.openPage("rewatch", "about:blank");
  // The phone's live view appearing, going and coming back in a moment: watch, stop, watch again on one
  // connection, the stop's Page.stopScreencast still on its way when the second start goes out.
  const first = browsers.watch(b.id, "device-1", () => true);
  const stopping = browsers.unwatchConnection(b.id, "device-1");
  const frames: number[] = [];
  await browsers.watch(b.id, "device-1", () => (frames.push(Date.now()), true));
  await first;
  await stopping;
  // The second watch started its screencast (no "Screencast is already active") and sent its first frame.
  await until("the first frame", () => frames.length > 0);
  await browsers.close(b.id);
}, 30_000);

// A date field took a whole date typed key by key in the browser's locale: "03/08/1974" left a wrong year, and its
// Day/Month/Year parts (the spinbuttons the snapshot showed) weren't text fields at all. Its value is set whole, with
// the events typing fires.
test("typing a date into a date field sets the whole date and fires input and change", async () => {
  await show(`<div id=log></div><form><label>Start date <input type=date name=start
    oninput="log.textContent += 'input ' + this.value + ';'" onchange="log.textContent += 'change ' + this.value + ';'"></label></form>`);
  await page.fill(await refOf('Date "Start date"'), "1974-08-03");
  expect(await page.evaluate(() => (document.querySelector("input[name=start]") as HTMLInputElement).value)).toBe("1974-08-03");
  expect(await log()).toBe("input 1974-08-03;change 1974-08-03;");
  await page.fill(await refOf('Date "Start date"'), "21/05/2027");
  expect(await page.evaluate(() => (document.querySelector("input[name=start]") as HTMLInputElement).value)).toBe("2027-05-21");
  // Day and month that could be either way round: asked as YYYY-MM-DD, nothing set.
  await expect(page.fill(await refOf('Date "Start date"'), "03/08/1974")).rejects.toThrow(/YYYY-MM-DD/);
  expect(await page.evaluate(() => (document.querySelector("input[name=start]") as HTMLInputElement).value)).toBe("2027-05-21");
});

// A model typed a date into the Month part of a date field the snapshot showed as Month, Day and Year (refused: 22 of
// one model's 92 typing calls in the benchmark). Each date or time field is shown whole, with its value and the format
// it's typed in, and none of its parts or its picker button.
test("a date or time field is shown whole, with its value and format, never its parts", async () => {
  await show(`<label>Start date <input type=date value=2027-05-21></label><label>Meeting <input type=datetime-local></label>
    <label>Card expiry <input type=month></label><label>Week <input type=week></label><label>Alarm <input type=time value=07:30></label>`);
  const snap = await page.snapshot();
  expect(snap).not.toMatch(/spinbutton|picker/);
  const line = (name: string) =>
    snap
      .split("\n")
      .find((l) => l.includes(`"${name}"`))
      ?.replace(/ \[ref=e\d+\]/, "")
      .trim();
  expect(line("Start date")).toBe('- Date "Start date" (type the date as YYYY-MM-DD): "2027-05-21"');
  expect(line("Meeting")).toBe('- DateTime "Meeting" (type the date and time as YYYY-MM-DDTHH:MM)');
  expect(line("Card expiry")).toBe('- DateTime "Card expiry" (type the month as YYYY-MM)');
  expect(line("Week")).toBe('- DateTime "Week" (type the week as YYYY-Www)');
  expect(line("Alarm")).toBe('- InputTime "Alarm" (type the time as HH:MM): "07:30"');
  await page.fill(await refOf('DateTime "Meeting"'), "2027-05-21T16:45");
  expect(await page.evaluate(() => (document.querySelector("input[type=datetime-local]") as HTMLInputElement).value)).toBe(
    "2027-05-21T16:45",
  );
});

// Clicking into a field of a form that holds a passport number asked like submitting it: the click sends nothing. The
// form's button still asks.
test("a click into a text field never asks, whatever its form holds; the form's submit button does", async () => {
  await show(`<form action="/apply" method=post><label>Surname <input name=surname value=Thornbury></label>
    <label>Passport number <input name=passport value=XK5501234></label><button>Apply</button></form>`);
  const field = await inspect(page, await refOf('textbox "Surname"'));
  expect(field.submits).toBe(true);
  expect(clickNeedsApproval(field)).toBeUndefined();
  expect(keyNeedsApproval("Enter", field)).toBeDefined();
  expect(clickNeedsApproval(await inspect(page, await refOf('button "Apply"')))).toBeDefined();
});
