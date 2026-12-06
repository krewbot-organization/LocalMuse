// Web search (feed-design.md, approved changes): the model provider's built-in search, run by our own
// small backend through the key proxy, so the server sees every result (Feed posts about a web page must
// cite a URL from these results). A provider without built-in search (the ChatGPT plan, OpenRouter, the free
// models) searches with Exa, which needs no key (owner's choice, 2026-12-01). Tavily is the fallback when its
// key is saved. Search is in the Allow tier, disclosed: Settings names the service.
//
// The Claude subscription is the exception (approved 2026-11-08): Anthropic takes that token only from
// Claude Code itself, so the Claude engine searches with Claude Code's built-in WebSearch, and the engine
// reports what it found to the search log.
import { logger } from "../core/log.ts";
import { PROVIDERS, type ProviderId } from "../runtime/providers.ts";
import type { ModelEndpoint } from "../runtime/model-access.ts";

const log = logger("web-search");
const MAX_RESULTS = 8;

export interface SearchResult {
  title: string;
  url: string;
  snippet?: string;
}

export interface SearchOutcome {
  service: string;
  results: SearchResult[];
  /** The provider's own short answer, when it gives one. */
  summary?: string;
}

export interface WebSearchDeps {
  provider(): ProviderId | undefined;
  /** The model the search runs on (the fast one). */
  model(): string | undefined;
  /** Where model calls go (ModelAccess), read per search. */
  modelEndpoint(): ModelEndpoint;
  tavilyKey(): Promise<string | undefined>;
  hasTavilyKey(): boolean;
  /** Tavily's API origin (tests point it at a fake). */
  tavilyUrl?: string;
  /** Exa's MCP server (tests point it at a fake). */
  exaUrl?: string;
}

type Native = (query: string) => Promise<SearchOutcome>;

export class WebSearch {
  constructor(private readonly d: WebSearchDeps) {}

  /** The service searches go to, as named in Settings, or undefined when there's none. */
  service(): string | undefined {
    if (this.inEngine() || this.native()) return NATIVE_LABEL[this.d.provider()!];
    return "Exa";
  }

  async search(query: string): Promise<SearchOutcome> {
    // Our web_search isn't offered on the Claude engine; this only answers a call that slips through.
    if (this.inEngine()) throw new Error("With a Claude subscription, search with your built-in WebSearch tool instead.");
    const native = this.native();
    if (native) {
      try {
        return await native(query);
      } catch (err) {
        if (!(await this.d.tavilyKey())) throw err;
        log.warn("built-in search failed; using Tavily", { error: String(err) });
      }
    }
    if (!native) {
      try {
        return await this.exa(query);
      } catch (err) {
        if (!(await this.d.tavilyKey())) throw err;
        log.warn("Exa search failed; using Tavily", { error: String(err) });
      }
    }
    const key = await this.d.tavilyKey();
    if (!key) throw new Error("Web search failed. Try again in a moment.");
    return this.tavily(query, key);
  }

  /** Searches run in the engine, as Claude Code's WebSearch (the Claude subscription). */
  inEngine(): boolean {
    return this.d.provider() === "claude-subscription";
  }

  private native(): Native | undefined {
    const provider = this.d.provider();
    const model = this.d.model();
    if (!provider || !model) return undefined;
    switch (PROVIDERS[provider].id) {
      case "anthropic":
        return (q) => this.anthropic(q, model);
      case "openai":
        return (q) => this.openai(q, model);
      case "google":
        return (q) => this.gemini(q, model);
      default:
        return undefined; // the ChatGPT plan, OpenRouter, the free models: Exa
    }
  }

  /** The endpoint is read once per request, so its address and token always belong together. */
  private async post(path: string, body: unknown, auth: (token: string) => Record<string, string>): Promise<any> {
    const { baseUrl, token } = this.d.modelEndpoint();
    const res = await fetch(`${baseUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...auth(token) },
      body: JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`Search failed (${res.status}): ${text.slice(0, 300)}`);
    return JSON.parse(text);
  }

  /** Anthropic's server-side web search tool. */
  private async anthropic(query: string, model: string): Promise<SearchOutcome> {
    const msg = await this.post(
      "/v1/messages",
      {
        model,
        max_tokens: 1024,
        tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 1 }],
        messages: [{ role: "user", content: `Search the web for: ${query}\n\nThen list the most relevant results in one line each.` }],
      },
      (token) => ({ "anthropic-version": "2023-06-01", "x-api-key": token }),
    );
    const results: SearchResult[] = [];
    let summary = "";
    for (const block of msg.content ?? []) {
      if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
        for (const r of block.content) if (r.type === "web_search_result" && r.url) results.push({ title: r.title ?? r.url, url: r.url });
      } else if (block.type === "web_search_tool_result") {
        throw new Error(`Search failed: ${block.content?.error_code ?? "unknown error"}`);
      } else if (block.type === "text") summary += block.text;
    }
    return { service: NATIVE_LABEL.anthropic, results: dedupe(results), ...(summary.trim() ? { summary: summary.trim() } : {}) };
  }

  /** OpenAI's Responses API with its web_search tool; results are the answer's URL citations. */
  private async openai(query: string, model: string): Promise<SearchOutcome> {
    const r = await this.post(
      "/v1/responses",
      { model, tools: [{ type: "web_search" }], input: `Search the web for: ${query}` },
      (token) => ({ authorization: `Bearer ${token}` }),
    );
    const results: SearchResult[] = [];
    let summary = "";
    for (const item of r.output ?? []) {
      if (item.type !== "message") continue;
      for (const c of item.content ?? []) {
        if (c.type !== "output_text") continue;
        summary += c.text ?? "";
        for (const a of c.annotations ?? []) if (a.type === "url_citation" && a.url) results.push({ title: a.title ?? a.url, url: a.url });
      }
    }
    return { service: NATIVE_LABEL.openai, results: dedupe(results), ...(summary.trim() ? { summary: summary.trim() } : {}) };
  }

  /** Gemini's Google Search grounding. Its links are redirects, resolved here to the real page. */
  private async gemini(query: string, model: string): Promise<SearchOutcome> {
    const r = await this.post(
      `/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      { contents: [{ role: "user", parts: [{ text: `Search the web for: ${query}` }] }], tools: [{ google_search: {} }] },
      (token) => ({ "x-goog-api-key": token }),
    );
    const cand = r.candidates?.[0];
    const summary = (cand?.content?.parts ?? [])
      .map((p: { text?: string }) => p.text ?? "")
      .join("")
      .trim();
    const chunks: Array<{ web?: { uri?: string; title?: string } }> = cand?.groundingMetadata?.groundingChunks ?? [];
    const results: SearchResult[] = [];
    for (const c of chunks.slice(0, MAX_RESULTS)) {
      if (!c.web?.uri) continue;
      results.push({ title: c.web.title ?? c.web.uri, url: await resolveRedirect(c.web.uri) });
    }
    return { service: NATIVE_LABEL.google, results: dedupe(results), ...(summary ? { summary } : {}) };
  }

  /** Exa's free MCP server (no key): one stateless tools/call; its text lists each result as Title/URL/Highlights. */
  private async exa(query: string): Promise<SearchOutcome> {
    const res = await fetch(this.d.exaUrl ?? "https://mcp.exa.ai/mcp", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name: "web_search_exa", arguments: { query, numResults: MAX_RESULTS } },
      }),
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`Exa search failed (${res.status}): ${raw.slice(0, 300)}`);
    // Answered as JSON or as one server-sent event.
    const json = raw.trimStart().startsWith("{")
      ? raw
      : raw
          .split("\n")
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).trim())
          .join("");
    const body = JSON.parse(json) as {
      result?: { content?: Array<{ type?: string; text?: string }>; isError?: boolean };
      error?: { message?: string };
    };
    if (body.error || body.result?.isError)
      throw new Error(`Exa search failed: ${(body.error?.message ?? body.result?.content?.[0]?.text ?? "unknown error").slice(0, 300)}`);
    const text = body.result?.content?.find((c) => c.type === "text" && c.text)?.text ?? "";
    return { service: "Exa", results: dedupe(parseExa(text)).slice(0, MAX_RESULTS) };
  }

  private async tavily(query: string, key: string): Promise<SearchOutcome> {
    const res = await fetch(`${this.d.tavilyUrl ?? "https://api.tavily.com"}/search`, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      body: JSON.stringify({ query, max_results: MAX_RESULTS, topic: "general" }),
    });
    if (!res.ok) throw new Error(`Tavily search failed (${res.status}): ${(await res.text()).slice(0, 300)}`);
    const body = (await res.json()) as { results?: Array<{ title?: string; url?: string; content?: string }> };
    const results = (body.results ?? [])
      .filter((r) => r.url)
      .map((r) => ({ title: r.title ?? r.url!, url: r.url!, ...(r.content ? { snippet: oneLine(r.content, 300) } : {}) }));
    return { service: "Tavily", results: dedupe(results) };
  }
}

const NATIVE_LABEL: Record<ProviderId, string> = {
  "claude-subscription": "Anthropic web search",
  "chatgpt-subscription": "Exa",
  anthropic: "Anthropic web search",
  openai: "OpenAI web search",
  google: "Google Search (Gemini)",
  openrouter: "Exa",
  "opencode-free": "Exa",
  "mac-local": "Exa",
  "model-server": "Exa",
};

/** Exa's results: blocks split by "---", each with "Title:", "URL:" and "Highlights:" (or "Text:") lines. */
export function parseExa(text: string): SearchResult[] {
  return text.split(/\n\n---\n\n/).flatMap((block) => {
    const url = block.match(/^URL:\s*(.+)$/m)?.[1]?.trim();
    if (!url) return [];
    const title = block.match(/^Title:\s*(.+)$/m)?.[1]?.trim();
    const body = block.match(/^(?:Highlights|Text):\s*\n?([\s\S]*)$/m)?.[1]?.trim();
    return [{ title: title && title !== "N/A" ? title : url, url, ...(body ? { snippet: oneLine(body, 300) } : {}) }];
  });
}

/**
 * The Feed's key for a web page (feed-design.md §1): lowercase host, no "www.", no fragment, no tracking
 * parameters, no trailing slash.
 */
export function normalizeUrl(raw: string): string | undefined {
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return undefined;
  u.hash = "";
  u.hostname = u.hostname.toLowerCase().replace(/^www\./, "");
  for (const k of [...u.searchParams.keys()]) {
    if (/^(utm_|fbclid$|gclid$|mc_|ref$|ref_src$|igshid$)/i.test(k)) u.searchParams.delete(k);
  }
  u.searchParams.sort();
  let s = `${u.hostname}${u.port ? `:${u.port}` : ""}${u.pathname.replace(/\/+$/, "")}${u.search}`;
  if (!s) s = u.hostname;
  return s;
}

function dedupe(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  return results
    .filter((r) => {
      const k = normalizeUrl(r.url);
      if (!k || seen.has(k)) return false;
      seen.add(k);
      return true;
    })
    .slice(0, MAX_RESULTS);
}

async function resolveRedirect(url: string): Promise<string> {
  try {
    const res = await fetch(url, { method: "HEAD", redirect: "manual" });
    return res.headers.get("location") ?? url;
  } catch {
    return url;
  }
}

function oneLine(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > max ? `${t.slice(0, max - 1)}…` : t;
}
