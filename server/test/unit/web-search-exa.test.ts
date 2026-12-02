// The ChatGPT plan has no built-in search: it searched only with a Tavily key, so the agent asked for one and
// then scraped Google and Bing (2026-12-01). Exa needs no key and is now the search there (owner's choice).
import { afterAll, beforeEach, expect, test } from "bun:test";
import { WebSearch } from "../../src/search/web-search.ts";

const EXA_TEXT = [
  "Title: Knicks ticket giveaway\nURL: https://example.com/knicks\nPublished: N/A\nHighlights:\n# Win two tickets\n\nOfficial rules apply.",
  "Title: N/A\nURL: https://example.org/rules\nText: The rules",
].join("\n\n---\n\n");

let exa: { status: number; calls: Array<{ name: string; query: string }> } = { status: 200, calls: [] };
const server = Bun.serve({
  port: 0,
  fetch: async (req) => {
    const body = (await req.json()) as { method: string; params: { name: string; arguments: { query: string } } };
    exa.calls.push({ name: body.params.name, query: body.params.arguments.query });
    if (exa.status !== 200) return new Response("busy", { status: exa.status });
    // Exa answers as one server-sent event.
    const data = JSON.stringify({ result: { content: [{ type: "text", text: EXA_TEXT }] }, jsonrpc: "2.0", id: 1 });
    return new Response(`event: message\ndata: ${data}\n\n`, { headers: { "content-type": "text/event-stream" } });
  },
});
const tavily = Bun.serve({
  port: 0,
  fetch: () => Response.json({ results: [{ title: "From Tavily", url: "https://tavily.example.com/a" }] }),
});
afterAll(() => {
  server.stop(true);
  tavily.stop(true);
});
beforeEach(() => {
  exa = { status: 200, calls: [] };
});

const chatgpt = (tavilyKey?: string) =>
  new WebSearch({
    provider: () => "chatgpt-subscription",
    model: () => undefined,
    modelEndpoint: () => ({ baseUrl: "http://127.0.0.1:9", token: "unused" }),
    tavilyKey: async () => tavilyKey,
    hasTavilyKey: () => !!tavilyKey,
    exaUrl: `http://127.0.0.1:${server.port}/mcp`,
    tavilyUrl: `http://127.0.0.1:${tavily.port}`,
  });

test("the ChatGPT plan searches with Exa, no key needed", async () => {
  const s = chatgpt();
  expect(s.service()).toBe("Exa");
  const out = await s.search("knicks giveaway");
  expect(exa.calls).toEqual([{ name: "web_search_exa", query: "knicks giveaway" }]);
  expect(out).toEqual({
    service: "Exa",
    results: [
      { title: "Knicks ticket giveaway", url: "https://example.com/knicks", snippet: "# Win two tickets Official rules apply." },
      { title: "https://example.org/rules", url: "https://example.org/rules", snippet: "The rules" },
    ],
  });
});

test("Tavily is the fallback when Exa fails and its key is saved", async () => {
  exa.status = 503;
  expect((await chatgpt("tvly-key").search("q")).service).toBe("Tavily");
  await expect(chatgpt().search("q")).rejects.toThrow("Exa search failed (503)");
});

test("OpenCode's own websearch isn't offered beside KrewBot's web_search (both failed side by side)", async () => {
  const { contextTools } = await import("../../src/runtime/opencode/opencode-engine.ts");
  expect(contextTools({ hiddenTools: [] }).builtin).not.toContain("websearch");
  expect(contextTools({ hiddenTools: [] }).builtin).toContain("webfetch");
});
