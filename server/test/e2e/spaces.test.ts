// Spaces end to end (design §16, decisions of 2026-11-08): the agent builds a page with its tools, the
// server checks that nothing loads from outside it, devices fetch it and save its state, and the agent
// reads that state back.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkPage } from "../../src/spaces/spaces.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({});
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

const PAGE = `<!doctype html><html><head><title>Reading list</title><style>body{font:16px system-ui}</style></head>
<body><ul id="l"></ul><a href="https://example.com/book">a link is fine</a>
<img src="data:image/png;base64,iVBORw0KGgo=" alt="">
<script>window.krewbot.load().then((s) => { document.body.dataset.done = JSON.stringify(s); });</script></body></html>`;

const results = (from: number) => t.fake.mainRequests.slice(from).flatMap((r) => r.toolResults.map((x) => x.text));

describe("Spaces", () => {
  test("the agent saves a page; it lands in ~/KrewBot/spaces and devices hear about it", async () => {
    const upserted = t.host.waitFor((e) => e.type === "space.upserted" && e.space.name === "reading-list", 30_000);
    const before = t.fake.mainRequests.length;
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__space_save", input: { name: "reading-list", title: "Reading list", html: PAGE } }] },
      { text: "Made it." },
    );
    await t.ask(t.mainChatId, "make me a reading list page");
    expect(results(before)[0]).toBe(
      "Created the Space reading-list (“Reading list”). It's in Library → Spaces, not pinned (only the user pins a Space to the sidebar).",
    );
    await upserted;
    expect(readFileSync(join(t.dirs.userDir, "spaces/reading-list/index.html"), "utf8")).toBe(PAGE);

    const { spaces } = await t.host.call("spaces.list", {});
    expect(spaces.map((s) => [s.name, s.title, s.pinned])).toEqual([["reading-list", "Reading list", false]]);
    const got = await t.host.call("spaces.get", { name: "reading-list" });
    expect(got.html).toBe(PAGE);
    expect(got.state).toBeNull();
  }, 60_000);

  // Seen live: a 78 KB page given as `html` came out cut off by the model, the call didn't parse and nothing
  // was saved. A page written to a file in the workspace goes by its path instead.
  test("a long page goes by file: a file in the workspace is saved; one outside it, or neither or both, is refused", async () => {
    const workspace = join(t.dirs.userDir, "workspace");
    mkdirSync(join(workspace, "pages"), { recursive: true });
    const big = PAGE.replace('<ul id="l"></ul>', `<ul id="l">${"<li>an item</li>".repeat(8000)}</ul>`);
    writeFileSync(join(workspace, "pages/big.html"), big);
    const outside = join(tmpdir(), `lm-space-outside-${process.pid}.html`);
    writeFileSync(outside, PAGE);
    symlinkSync(outside, join(workspace, "pages/link.html"));

    const before = t.fake.mainRequests.length;
    const save = (input: Record<string, unknown>) => ({
      tools: [{ name: "mcp__krewbot__space_save", input: { title: "Big", ...input } }],
    });
    t.fake.enqueue(
      save({ name: "big", file: "pages/big.html" }),
      save({ name: "big-abs", file: join(workspace, "pages/big.html") }),
      save({ name: "outside", file: outside }),
      save({ name: "linked", file: "pages/link.html" }),
      save({ name: "missing", file: "pages/nope.html" }),
      save({ name: "both", file: "pages/big.html", html: PAGE }),
      save({ name: "neither" }),
      { text: "Done." },
    );
    await t.ask(t.mainChatId, "make a big page");
    const r = results(before);
    expect(r[0]).toBe("Created the Space big (“Big”). It's in Library → Spaces, not pinned (only the user pins a Space to the sidebar).");
    expect(r[1]).toBe(
      "Created the Space big-abs (“Big”). It's in Library → Spaces, not pinned (only the user pins a Space to the sidebar).",
    );
    expect(r[2]).toContain("isn't in your workspace");
    expect(r[3]).toContain("isn't in your workspace");
    expect(r[4]).toContain("There's no file at pages/nope.html");
    expect(r[5]).toContain("one of the two");
    expect(r[6]).toContain("one of the two");
    expect(readFileSync(join(t.dirs.userDir, "spaces/big/index.html"), "utf8")).toBe(big);
    for (const n of ["outside", "linked", "missing", "both", "neither"])
      expect(existsSync(join(t.dirs.userDir, `spaces/${n}`))).toBe(false);
    for (const n of ["big", "big-abs"]) await t.host.call("spaces.delete", { name: n });
  }, 60_000);

  test("pages that would load anything from outside are refused with a reason the agent can fix", async () => {
    const bad: Array<[string, RegExp]> = [
      [`<html><body><script src="https://cdn.example/x.js"></script></body></html>`, /can't load script src/],
      [`<html><head><link rel="stylesheet" href="https://fonts.example/a.css"></head><body></body></html>`, /stylesheets or fonts/],
      [`<html><body><img src="photo.png"></body></html>`, /can't load img src/],
      [`<html><body><iframe srcdoc="x"></iframe></body></html>`, /embed/],
      [`<html><body><script>fetch("/api")</script></body></html>`, /no network/],
      [`<html><body><style>@import "x.css";</style></body></html>`, /CSS, fonts or pictures/],
      [`<html><body style="background:url(//evil.example/p.gif)"></body></html>`, /CSS, fonts or pictures/],
      [`<html><head><meta http-equiv="refresh" content="0;url=https://x"></head></html>`, /redirect/],
    ];
    for (const [html, why] of bad) expect(checkPage(html)).toMatch(why);
    expect(checkPage(PAGE)).toBeUndefined();

    const before = t.fake.mainRequests.length;
    t.fake.enqueue({ tools: [{ name: "mcp__krewbot__space_save", input: { name: "news", title: "News", html: bad[0]![0] } }] }, (req) => ({
      text: req.toolResults[0]!.text,
    }));
    expect(textOf(await t.ask(t.mainChatId, "news page"))).toContain("everything has to be inside the page");
    expect(existsSync(join(t.dirs.userDir, "spaces/news"))).toBe(false);
    expect(results(before).length).toBe(1);
  }, 60_000);

  test("the app saves the page's state; the agent reads it and keeps it when it rewrites the page", async () => {
    const changed = t.host.waitFor((e) => e.type === "space.upserted" && e.stateOnly === true, 10_000);
    await t.host.call("spaces.saveState", { name: "reading-list", state: JSON.stringify({ done: ["b2"] }) });
    await changed;
    await expect(t.host.call("spaces.saveState", { name: "reading-list", state: "{not json" })).rejects.toThrow("JSON");
    await expect(t.host.call("spaces.saveState", { name: "nope", state: "{}" })).rejects.toThrow("No Space named nope");

    const before = t.fake.mainRequests.length;
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__space_read", input: { name: "reading-list", html: false } }] },
      {
        tools: [
          { name: "mcp__krewbot__space_save", input: { name: "reading-list", title: "Books", html: PAGE.replace("a link", "the link") } },
        ],
      },
      { text: "Updated." },
    );
    await t.ask(t.mainChatId, "add a book");
    const [read, save] = results(before);
    expect(read).toBe('Space reading-list (“Reading list”)\nSaved state: {"done":["b2"]}');
    expect(save).toBe("Updated the Space reading-list (“Books”).");
    const got = await t.host.call("spaces.get", { name: "reading-list" });
    expect(got.state).toBe('{"done":["b2"]}');
    expect(got.space.title).toBe("Books");
  }, 60_000);

  test("pin, list order and delete", async () => {
    await t.host.call("spaces.setPinned", { name: "reading-list", pinned: true });
    t.app.services.spaces.save("week", "This week", "<html><body><p>hi</p></body></html>");
    expect((await t.host.call("spaces.list", {})).spaces.map((s) => s.name)).toEqual(["reading-list", "week"]);
    const deleted = t.host.waitFor((e) => e.type === "space.deleted" && e.name === "week", 10_000);
    await t.host.call("spaces.delete", { name: "week" });
    await deleted;
    expect(existsSync(join(t.dirs.userDir, "spaces/week"))).toBe(false);
    expect((await t.host.call("spaces.list", {})).spaces.map((s) => s.name)).toEqual(["reading-list"]);
  });
});
