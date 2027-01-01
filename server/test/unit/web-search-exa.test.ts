// Exa needs no key: the search when there's no Tavily key and the provider has none of its own (OpenRouter, the
// free models), and the last fallback. The ChatGPT plan searches through its sign-in (owner, 2026-12-08).
import { afterAll, beforeEach, expect, test } from "bun:test";
import { WebSearch } from "../../src/search/web-search.ts";

const EXA_TEXT = [
  "Title: Knicks ticket giveaway\nURL: https://example.com/knicks\nPublished: N/A\nHighlights:\n# Win two tickets\n\nOfficial rules apply.",
  "Title: N/A\nURL: https://example.org/rules\nPublished: 2026-12-30T00:01:40.000Z\nText: The rules",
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
let tavilyStatus = 200;
const tavily = Bun.serve({
  port: 0,
  fetch: () =>
    tavilyStatus === 200
      ? Response.json({ results: [{ title: "From Tavily", url: "https://tavily.example.com/a" }] })
      : new Response("limit", { status: tavilyStatus }),
});
// The Codex backend, as the ChatGPT plan's sign-in reaches it: what it was sent, and a streamed answer.
const ACCESS = `x.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-1" } })).toString("base64url")}.y`;
let codex: { status: number; calls: Array<{ headers: Record<string, string>; body: any }> } = { status: 200, calls: [] };
const chatgptServer = Bun.serve({
  port: 0,
  fetch: async (req) => {
    codex.calls.push({ headers: Object.fromEntries(req.headers), body: await req.json() });
    if (codex.status !== 200) return new Response("usage_limit_reached", { status: codex.status });
    const message = {
      type: "message",
      content: [
        {
          type: "output_text",
          text: "Knicks give away tickets.",
          annotations: [
            { type: "url_citation", url: "https://example.com/knicks?utm_source=chatgpt.com", title: "Knicks" },
            { type: "url_citation", url: "https://example.com/knicks", title: "Knicks again" },
          ],
        },
      ],
    };
    const events = [
      { type: "response.web_search_call.searching" },
      { type: "response.output_item.done", item: { type: "web_search_call", status: "completed" } },
      { type: "response.output_item.done", item: message },
      { type: "response.completed", response: {} },
    ];
    return new Response(events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    });
  },
});
afterAll(() => {
  server.stop(true);
  tavily.stop(true);
  chatgptServer.stop(true);
});
beforeEach(() => {
  exa = { status: 200, calls: [] };
  codex = { status: 200, calls: [] };
  tavilyStatus = 200;
});

const openrouter = (tavilyKey?: string) =>
  new WebSearch({
    provider: () => "openrouter",
    model: () => "some/model",
    modelEndpoint: () => ({ baseUrl: "http://127.0.0.1:9", token: "unused" }),
    tavilyKey: async () => tavilyKey,
    hasTavilyKey: () => !!tavilyKey,
    exaUrl: `http://127.0.0.1:${server.port}/mcp`,
    tavilyUrl: `http://127.0.0.1:${tavily.port}`,
  });

const chatgpt = (tavilyKey?: string, signedIn = true) =>
  new WebSearch({
    provider: () => "chatgpt-subscription",
    model: () => "gpt-6-luna",
    modelEndpoint: () => ({ baseUrl: "http://127.0.0.1:9", token: "unused" }),
    tavilyKey: async () => tavilyKey,
    hasTavilyKey: () => !!tavilyKey,
    exaUrl: `http://127.0.0.1:${server.port}/mcp`,
    tavilyUrl: `http://127.0.0.1:${tavily.port}`,
    chatgptSignIn: async () => (signedIn ? { access: ACCESS } : undefined),
    chatgptUrl: `http://127.0.0.1:${chatgptServer.port}`,
  });

test("a provider without search of its own searches with Exa, no key needed", async () => {
  const s = openrouter();
  expect(s.service()).toBe("Exa");
  const out = await s.search("knicks giveaway");
  expect(exa.calls).toEqual([{ name: "web_search_exa", query: "knicks giveaway" }]);
  expect(out).toEqual({
    service: "Exa",
    results: [
      { title: "Knicks ticket giveaway", url: "https://example.com/knicks", snippet: "# Win two tickets Official rules apply." },
      { title: "https://example.org/rules", url: "https://example.org/rules", snippet: "The rules", published: "2026-12-30" },
    ],
  });
});

test("Tavily comes first once its key is saved; a failure moves to the next service", async () => {
  expect(openrouter("tvly-key").service()).toBe("Tavily");
  expect((await openrouter("tvly-key").search("q")).service).toBe("Tavily");
  expect(exa.calls).toEqual([]);
  tavilyStatus = 429;
  expect((await openrouter("tvly-key").search("q")).service).toBe("Exa");
  exa.status = 503;
  await expect(openrouter().search("q")).rejects.toThrow("Exa search failed (503)");
  // Every service failed: the first choice's error is the one told.
  await expect(openrouter("tvly-key").search("q")).rejects.toThrow("Tavily search failed (429)");
});

test("the ChatGPT plan searches with OpenAI's web search, through its sign-in", async () => {
  const s = chatgpt();
  expect(s.service()).toBe("OpenAI web search");
  expect(await s.search("knicks giveaway")).toEqual({
    service: "OpenAI web search",
    results: [{ title: "Knicks", url: "https://example.com/knicks?utm_source=chatgpt.com" }],
    summary: "Knicks give away tickets.",
  });
  const [call] = codex.calls;
  expect(call!.headers.authorization).toBe(`Bearer ${ACCESS}`);
  expect(call!.headers["chatgpt-account-id"]).toBe("acct-1");
  expect(call!.body).toMatchObject({ model: "gpt-6-luna", tools: [{ type: "web_search" }], stream: true, store: false });
  expect(exa.calls).toEqual([]);
});

test("the ChatGPT plan falls back to Exa at its limit or signed out; Tavily still comes first", async () => {
  codex.status = 429;
  expect((await chatgpt().search("q")).service).toBe("Exa");
  expect((await chatgpt(undefined, false).search("q")).service).toBe("Exa");
  expect(chatgpt("tvly-key").service()).toBe("Tavily");
  expect((await chatgpt("tvly-key").search("q")).service).toBe("Tavily");
});

test("OpenCode's own websearch isn't offered beside KrewBot's web_search (both failed side by side)", async () => {
  const { contextTools } = await import("../../src/runtime/opencode/opencode-engine.ts");
  expect(contextTools({ hiddenTools: [] }).builtin).not.toContain("websearch");
  expect(contextTools({ hiddenTools: [] }).builtin).toContain("webfetch");
});
