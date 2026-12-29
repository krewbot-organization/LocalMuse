// Exa's free search used up (seen as "You've hit Exa's free MCP rate limit…" shown raw in a chat): KrewBot searches on a
// search page in its own browser instead, leaves Exa alone for a while, and the person hears once (then at most once a
// day) that a free Tavily key fixes it. The browser search end to end: test/e2e/search-fallback.test.ts.
import { afterAll, beforeEach, expect, test } from "bun:test";
import { BotCheck, BROWSER_SEARCH, resultUrl, toResults } from "../../src/search/browser-search.ts";
import { BOT_CHECK_PAUSE_MS, EXA_PAUSE_MS, NOTICE_EVERY_MS, NoSearch, WebSearch, type SearchResult } from "../../src/search/web-search.ts";
import { fallbackNotice, webSearchTools } from "../../src/mcp/tools/web-search.ts";

const LIMIT =
  "You've hit Exa's free MCP rate limit. Create a free Exa account to get your own usage allowance and rate limits. Fix: … https://mcp.exa.ai/mcp?exaApiKey=YOUR_EXA_API_KEY";
const RESULT = "Title: Stats\nURL: https://github.com/exelban/stats\nHighlights:\nA macOS system monitor";
/** How the stand-in Exa answers: results, its limit as an error, inside a 200, or as HTTP 429. */
let exaMode: "ok" | "error" | "hidden" | "429" = "ok";
let exaCalls = 0;
const exa = Bun.serve({
  port: 0,
  fetch: () => {
    exaCalls++;
    if (exaMode === "429") return new Response(LIMIT, { status: 429 });
    const result =
      exaMode === "error"
        ? { content: [{ type: "text", text: LIMIT }], isError: true }
        : { content: [{ type: "text", text: exaMode === "hidden" ? LIMIT : RESULT }] };
    return Response.json({ jsonrpc: "2.0", id: 1, result });
  },
});
let tavilyCalls = 0;
let tavilyDown = false;
const tavily = Bun.serve({
  port: 0,
  fetch: () => {
    tavilyCalls++;
    if (tavilyDown) return new Response("invalid key", { status: 401 });
    return Response.json({ results: [{ title: "From Tavily", url: "https://tavily.example.com/a" }] });
  },
});
afterAll(() => {
  exa.stop(true);
  tavily.stop(true);
});

let now = 1_000_000;
let provider: "opencode-free" | "openai" = "opencode-free";
let key: string | undefined;
let noticed: number | undefined;
let guestNoticed: number | undefined;
let browser: { calls: Array<{ query: string; chatId?: string }>; fails: boolean | "check"; open: number; most: number };
const PAGE: SearchResult[] = [{ title: "Stats", url: "https://github.com/exelban/stats" }];
const search = () =>
  new WebSearch({
    provider: () => provider,
    model: () => "deepseek-v4.1-flash-free",
    modelEndpoint: () => ({ baseUrl: "http://127.0.0.1:9", token: "t" }),
    tavilyKey: async () => key,
    hasTavilyKey: () => !!key,
    tavilyUrl: `http://127.0.0.1:${tavily.port}`,
    exaUrl: `http://127.0.0.1:${exa.port}/mcp`,
    browserSearch: async (query, chatId) => {
      browser.calls.push({ query, chatId });
      browser.most = Math.max(browser.most, ++browser.open);
      await Bun.sleep(20);
      browser.open--;
      if (browser.fails === "check") throw new BotCheck("the search page asked for a bot check");
      if (browser.fails) throw new Error("the page didn't load");
      return PAGE;
    },
    noticedAt: (who) => (who === "guest" ? guestNoticed : noticed),
    setNoticedAt: (who, at) => void (who === "guest" ? (guestNoticed = at) : (noticed = at)),
    now: () => now,
  });
beforeEach(() => {
  exaMode = "ok";
  exaCalls = tavilyCalls = 0;
  key = noticed = guestNoticed = undefined;
  provider = "opencode-free";
  browser = { calls: [], fails: false, open: 0, most: 0 };
});

test.each(["error", "hidden", "429"] as const)("Exa's limit (%s): the browser searches instead, in the same call", async (mode) => {
  const s = search();
  exaMode = mode;
  const out = await s.search("mac temperature app", "chat-1");
  expect(out).toEqual({ service: BROWSER_SEARCH, results: PAGE, fallback: true });
  expect(browser.calls).toEqual([{ query: "mac temperature app", chatId: "chat-1" }]);
  expect(s.service()).toBe(BROWSER_SEARCH);
});

test("while the limit lasts Exa isn't asked; after the pause it is, and its results come back", async () => {
  const s = search();
  exaMode = "error";
  await s.search("one");
  await s.search("two");
  expect(exaCalls).toBe(1);
  expect(browser.calls).toHaveLength(2);
  exaMode = "ok";
  now += EXA_PAUSE_MS;
  const out = await s.search("three");
  expect(out.service).toBe("Exa");
  expect(out.fallback).toBeUndefined();
  expect(exaCalls).toBe(2);
  expect(s.service()).toBe("Exa");
});

test("the browser fails too: no search, said plainly, with nothing of Exa's text", async () => {
  const s = search();
  exaMode = "hidden";
  browser.fails = true;
  const err = await s.search("anything").catch((e) => e);
  expect(err).toBeInstanceOf(NoSearch);
  expect(String(err.message)).not.toMatch(/Exa|exaApiKey/);
});

test("a Tavily key set: Tavily answers, Exa and the browser aren't used", async () => {
  const s = search();
  exaMode = "error";
  key = "tvly-key";
  const out = await s.search("anything");
  expect(out.service).toBe("Tavily");
  expect([tavilyCalls, exaCalls, browser.calls.length]).toEqual([1, 0, 0]);
});

test("the person is told once, then at most once a day, and never once a key is set", () => {
  const s = search();
  expect(s.takeNotice()).toBe(true);
  expect(s.takeNotice()).toBe(false);
  now += NOTICE_EVERY_MS - 1;
  expect(s.takeNotice()).toBe(false);
  now += 1;
  expect(s.takeNotice()).toBe(true);
  key = "tvly-key";
  now += NOTICE_EVERY_MS;
  expect(s.takeNotice()).toBe(false);
});

test("the search page's results: real addresses through its redirect, no duplicates or ads, a bot check refused", () => {
  const href = (u: string) => `https://duckduckgo.com/l/?uddg=${encodeURIComponent(u)}&rut=x`;
  expect(resultUrl(href("https://github.com/exelban/stats"))).toBe("https://github.com/exelban/stats");
  expect(resultUrl("javascript:alert(1)")).toBeUndefined();
  const page = {
    challenge: false,
    results: [
      { title: "Stats", href: href("https://github.com/exelban/stats"), snippet: "macOS system monitor" },
      { title: "Stats again", href: "https://github.com/exelban/stats", snippet: "" },
      { title: "Ad", href: "https://duckduckgo.com/y.js?ad_domain=x", snippet: "" },
      { title: "", href: "https://mac-stats.com/", snippet: "" },
    ],
  };
  expect(toResults(page, 8)).toEqual([
    { title: "Stats", url: "https://github.com/exelban/stats", snippet: "macOS system monitor" },
    { title: "https://mac-stats.com/", url: "https://mac-stats.com/" },
  ]);
  expect(() => toResults({ ...page, challenge: true }, 8)).toThrow(/bot check/);
});

// The tool: what the agent is told, the card in the owner's chat, and quiet background runs.
const tool = (s: WebSearch, scheduled = false, asker = "", parent?: string) => {
  const cards: string[] = [];
  const approvals = { scheduled: () => scheduled, searchFound() {} } as never;
  const log = { begin: () => undefined, record: () => {} } as never;
  const chats = { askerOf: () => asker, parentOf: () => parent, addMessage: (chatId: string) => void cards.push(chatId) } as never;
  const [t] = webSearchTools(s, log, approvals, chats);
  const call = (ctx: object = {}) =>
    (t as unknown as { handler: (ctx: object, a: object) => Promise<{ text: string; isError?: boolean }> }).handler(
      { chatId: "c", turnId: "t", timeZone: "UTC", ...ctx },
      { query: "mac temperature app" },
    );
  return { call, cards };
};

test("the tool: the first fallback tells the person and shows the key card; the next one says nothing more", async () => {
  const s = search();
  exaMode = "error";
  const { call, cards } = tool(s);
  const first = await call();
  expect(first.text).toContain(`Searched with ${BROWSER_SEARCH}`);
  expect(first.text).toContain("github.com/exelban/stats");
  expect(first.text).toContain(fallbackNotice(true));
  expect(first.text).not.toContain("exaApiKey");
  expect(cards).toEqual(["c"]);
  const next = await call();
  expect(next.text).not.toContain("Tavily");
  expect(cards).toHaveLength(1);
});

test("the tool in a background run: the same fallback, no message, no card; in a guest's chat, the owner adds the key", async () => {
  exaMode = "error";
  const quiet = tool(search(), true);
  expect((await quiet.call()).text).not.toContain("Tavily");
  expect((await tool(search()).call({ background: true })).text).not.toContain("Tavily");
  expect(quiet.cards).toEqual([]);
  noticed = undefined;
  const guest = tool(search(), false, "guest-1");
  expect((await guest.call()).text).toContain(fallbackNotice(false, true));
  expect(guest.cards).toEqual([]);
});

test("the tool when the browser fails too: says so plainly, asks to say when answering from memory, quietly in the background", async () => {
  exaMode = "error";
  browser.fails = true;
  const out = await tool(search()).call();
  expect(out.isError).toBe(true);
  expect(out.text).toContain("isn't working right now");
  expect(out.text).toContain("from what you already know, not from a search");
  expect(out.text).not.toContain("exaApiKey");
  const bg = await tool(search(), true).call();
  expect(bg.text).toContain("Don't message the person");
});

test("browser searches go one at a time, and a bot check stops them for an hour", async () => {
  const s = search();
  exaMode = "error";
  const all = await Promise.all(["a", "b", "c"].map((q) => s.search(q)));
  expect(all.every((o) => o.fallback)).toBe(true);
  expect([browser.calls.length, browser.most]).toEqual([3, 1]);
  browser.fails = "check";
  expect(await s.search("d").catch((e) => e)).toBeInstanceOf(NoSearch);
  browser.fails = false;
  // Paused: the page isn't opened again, the search says there's none.
  expect(await s.search("e").catch((e) => e)).toBeInstanceOf(NoSearch);
  expect(browser.calls).toHaveLength(4);
  now += BOT_CHECK_PAUSE_MS;
  expect((await s.search("f")).fallback).toBe(true);
  expect(browser.calls).toHaveLength(5);
});

// Review of the first version.
test("a guest's chat first: the owner still gets their notice and card; a worker searches quietly", async () => {
  exaMode = "error";
  const guest = tool(search(), false, "guest-1");
  expect((await guest.call()).text).toContain(fallbackNotice(false, true));
  const worker = tool(search(), false, "", "main-chat");
  expect((await worker.call()).text).not.toContain("Tavily");
  expect(worker.cards).toEqual([]);
  const owner = tool(search());
  expect((await owner.call()).text).toContain(fallbackNotice(true));
  expect(owner.cards).toEqual(["c"]);
});

test("a Tavily key set but failing, Exa used up, the browser too: Tavily's own error, never 'get a key'", async () => {
  const s = search();
  exaMode = "error";
  await s.search("first"); // Exa paused
  key = "tvly-broken";
  tavilyDown = true;
  browser.fails = true;
  const err = await s.search("second").catch((e) => e);
  expect(err).not.toBeInstanceOf(NoSearch);
  expect(String(err)).toContain("Tavily search failed");
  tavilyDown = false;
});

test("a provider with its own search: no key notice and no card, even when it falls back to the browser", async () => {
  const s = search();
  provider = "openai"; // its own search fails here (no endpoint): Exa, used up, then the browser
  exaMode = "error";
  const { call, cards } = tool(s);
  const out = await call();
  expect(out.text).toContain(`Searched with ${BROWSER_SEARCH}`);
  expect(out.text).not.toContain("Tavily");
  expect(cards).toEqual([]);
  expect(s.needsKey()).toBe(false);
});

test("the fallback opens a page only in KrewBot's own browser here: never the person's Chrome or the browser machine", async () => {
  const { Browsers } = await import("../../src/browser/browsers.ts");
  const { EventHub } = await import("../../src/core/events.ts");
  const { openDatabase } = await import("../../src/db/database.ts");
  const { mkdtempSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "search-browser-"));
  const events = new EventHub(openDatabase(join(dir, "db.sqlite")));
  const make = (engine: "chromium" | "your-chrome", machine?: { localReason: () => string | undefined }) =>
    new Browsers({
      profileDir: join(dir, "profile"),
      events,
      engine: () => engine,
      ...(machine ? { machine: { open: async () => undefined, local: (e: never) => e, ...machine } } : {}),
    });
  expect(make("chromium").ownBrowserHere()).toBe(true);
  expect(make("your-chrome").ownBrowserHere()).toBe(false);
  expect(make("chromium", { localReason: () => undefined }).ownBrowserHere()).toBe(false); // it would start the machine
  expect(make("chromium", { localReason: () => "balance" }).ownBrowserHere()).toBe(true);
});
