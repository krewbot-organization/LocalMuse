// Exa's free search used up, end to end: the real server and OpenCode (the provider's own search failing here), a
// stand-in Exa that answers with its limit inside a 200, and a stand-in search page that KrewBot's real browser opens,
// reads and closes. The results come back to the agent as any search's do, and the browser isn't left open. Its
// parts, and the key notice for the free models: test/unit/web-search-fallback.test.ts.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { setupDone } from "../../src/mcp/tools/setup.ts";
import { BROWSER_SEARCH } from "../../src/search/browser-search.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const LIMIT = "You've hit Exa's free MCP rate limit. Create a free Exa account to get your own usage allowance.";
let exaCalls = 0;
const exa = Bun.serve({
  port: 0,
  fetch: () => {
    exaCalls++;
    return Response.json({ jsonrpc: "2.0", id: 1, result: { content: [{ type: "text", text: LIMIT }] } });
  },
});
// The search page without scripts, as DuckDuckGo's: results link through its redirect, an ad among them.
const queries: string[] = [];
const page = Bun.serve({
  port: 0,
  fetch: (req) => {
    const url = new URL(req.url);
    if (url.pathname !== "/html/") return new Response("not found", { status: 404 }); // the favicon
    const q = url.searchParams.get("q") ?? "";
    queries.push(q);
    const link = (u: string) => `/l/?uddg=${encodeURIComponent(u)}&rut=1`;
    const html = `<!doctype html><html><body>
      <div class="result result--ad"><a class="result__a" href="https://ads.example.com/">An ad</a></div>
      <div class="result"><a class="result__a" href="${link("https://github.com/exelban/stats")}">Stats: macOS system monitor</a>
        <a class="result__snippet">Shows temperatures, fans and CPU in the menu bar.</a></div>
      <div class="result"><a class="result__a" href="${link("https://mac-stats.com/")}">Stats website</a></div>
    </body></html>`;
    return new Response(html, { headers: { "content-type": "text/html; charset=utf-8" } });
  },
});

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({
    provider: "anthropic",
    chatsBrowse: false,
    exaUrl: `http://127.0.0.1:${exa.port}/mcp`,
    searchPageUrl: `http://127.0.0.1:${page.port}/html/`,
  });
  // The provider's own search fails, as OpenRouter and the free models have none: Exa is next.
  t.fake.searchResults = () => {
    throw new Error("no search of its own");
  };
}, 60_000);
afterAll(async () => {
  await t?.stop();
  exa.stop(true);
  page.stop(true);
}, 30_000);

const search = (query: string) => ({ name: "krewbot_web_search", input: { query } });

test("Exa used up: the search runs on the search page in KrewBot's browser, the person is told once, the page closes", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Temperatures" });
  let result = "";
  t.fake.enqueue({ tools: [search("mac temperature app")] }, (req) => {
    result = req.toolResults[0]!.text;
    return { text: "Stats is a good one." };
  });
  await t.ask(chat.id, "find me a Mac app to monitor temperatures");
  expect(queries).toEqual(["mac temperature app"]);
  expect(result).toContain(`Searched with ${BROWSER_SEARCH}`);
  expect(result).toContain("https://github.com/exelban/stats");
  expect(result).toContain("https://mac-stats.com/");
  expect(result).not.toContain("ads.example.com");
  expect(result).not.toContain("Exa's free MCP");
  // This provider has a search of its own (failing here): no key to offer. The notice and its card for the free
  // models are the unit test's (their address can't be pointed at a stand-in).
  expect(result).not.toContain("Tavily");
  const cards = t.app.services.chats.listMessages(chat.id).messages.flatMap((m) => m.parts.filter((p) => p.type === "card"));
  expect(cards).toEqual([]);
  // The search page's browser closed again.
  expect(t.app.services.browsers.list()).toEqual([]);

  // The next search, still within the limit: Exa isn't asked again, and nothing more is said.
  t.fake.enqueue({ tools: [search("stats app review")] }, (req) => {
    result = req.toolResults[0]!.text;
    return { text: "Done." };
  });
  await t.ask(chat.id, "and reviews?");
  expect(exaCalls).toBe(1);
  expect(queries).toHaveLength(2);
  expect(result).not.toContain("Tavily");
}, 120_000);

test("setup still offers the search key while searches go to the free service or the browser; a key ends that", async () => {
  // The free models: no search of their own.
  await t.host.call("settings.setModel", { provider: "opencode-free" });
  const done = () => setupDone(t.app.services)({ what: "web_search" });
  expect(t.app.services.webSearch.service()).toBe(BROWSER_SEARCH); // Exa still used up
  expect(done()).toBe(false);
  await t.host.call("settings.setSearchKey", { service: "tavily", key: "tvly-test-key-123" });
  expect(done()).toBe(true);
});
