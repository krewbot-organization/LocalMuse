// Web search (feed-design.md, approved changes): the model provider's built-in search, run by our own
// small backend through the key proxy, so the server sees every result (Feed posts about a web page must
// cite a URL from these results). The order (owner, 2026-12-08): Tavily when its key is saved, then the
// provider's own search, then Exa, which needs no key; a failure moves to the next. The ChatGPT plan searches
// through OpenCode's ChatGPT sign-in; OpenRouter and the free models have no search of their own. Search is in
// the Allow tier, disclosed: Settings names the service.
//
// The Claude subscription is the exception (approved 2026-11-08): Anthropic takes that token only from
// Claude Code itself, so the Claude engine searches with Claude Code's built-in WebSearch, and the engine
// reports what it found to the search log.
import { logger } from "../core/log.ts";
import { PROVIDERS, type ProviderId } from "../runtime/providers.ts";
import type { ModelEndpoint } from "../runtime/model-access.ts";
import { BotCheck, BROWSER_SEARCH } from "./browser-search.ts";

const log = logger("web-search");
const MAX_RESULTS = 8;

export interface SearchResult {
  title: string;
  url: string;
  snippet?: string;
  /** When the page was published or how old it is, as the service says it. */
  published?: string;
}

export interface SearchOutcome {
  service: string;
  results: SearchResult[];
  /** The provider's own short answer, when it gives one. */
  summary?: string;
  /** Searched in KrewBot's browser: the free search (Exa) is used up for now and no Tavily key is set. */
  fallback?: true;
}

/** Exa's free search is used up for now (its limit, told as an error or inside a 200 answer). */
export class SearchLimited extends Error {}

/** The free search is used up and searching in the browser failed too: no search at all for now. */
export class NoSearch extends Error {}

/** How long Exa isn't asked after it said its free limit is reached (its limit's window isn't published). */
export const EXA_PAUSE_MS = 60 * 60_000;
/** After the search page asked for a bot check, no browser search for this long (searching at a person's pace). */
export const BOT_CHECK_PAUSE_MS = 60 * 60_000;
/** The person hears about the missing key at most this often (and once as soon as it happens). */
export const NOTICE_EVERY_MS = 24 * 60 * 60_000;
/** What Exa says when its free use is up ("You've hit Exa's free MCP rate limit…"). */
const EXA_LIMIT = /rate limit|usage limit|too many requests|quota|exaApiKey/i;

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
  /** The ChatGPT plan's sign-in as OpenCode keeps it. Never renewed here: a renewal would sign OpenCode out. */
  chatgptSignIn?(): Promise<{ access: string } | undefined>;
  /** ChatGPT's origin (tests point it at a fake). */
  chatgptUrl?: string;
  /** A search on a search page in KrewBot's own browser (browser-search.ts), for a chat; throws when it can't. */
  browserSearch?(query: string, chatId: string | undefined): Promise<SearchResult[]>;
  /** When the owner (or, apart, the guests) was last told the free search is used up (kept across restarts). */
  noticedAt?(who: Audience): number | undefined;
  setNoticedAt?(who: Audience, at: number): void;
  now?(): number;
}

type Native = (query: string) => Promise<SearchOutcome>;

/** Who hears about the missing key: the owner (their chats get the card) or a guest (the owner adds the key). */
export type Audience = "owner" | "guest";

export class WebSearch {
  /** Exa said its free limit is reached: not asked again before this. */
  private exaPausedUntil = 0;
  /** The search page asked for a bot check: not opened again before this. */
  private browserPausedUntil = 0;
  /** Browser searches go one at a time, as a person's would: each waits for the one before. */
  private browserQueue: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: WebSearchDeps) {}

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }

  /** Exa's free search is used up for now: searches go to the browser (when this server has one). */
  limited(): boolean {
    return this.now() < this.exaPausedUntil;
  }

  /**
   * Whether to tell the person now that a search key is needed: no Tavily key, and they weren't told in the last day.
   * Marks it told.
   */
  takeNotice(who: Audience = "owner"): boolean {
    if (!this.needsKey()) return false;
    const last = this.d.noticedAt?.(who);
    if (last !== undefined && this.now() - last < NOTICE_EVERY_MS) return false;
    this.d.setNoticedAt?.(who, this.now());
    return true;
  }

  /** Searches go to the free service (Exa, then the browser): no Tavily key, and the provider has no search of its own. */
  needsKey(): boolean {
    return !this.d.hasTavilyKey() && !this.inEngine() && !this.native();
  }

  /** The service searches go to, as named in Settings, or undefined when there's none. */
  service(): string | undefined {
    if (this.inEngine()) return NATIVE_LABEL[this.d.provider()!];
    if (this.d.hasTavilyKey()) return "Tavily";
    if (this.native()) return NATIVE_LABEL[this.d.provider()!];
    return this.limited() && this.d.browserSearch ? BROWSER_SEARCH : "Exa";
  }

  /** `chatId`: the chat a browser search opens its page for. */
  async search(query: string, chatId?: string): Promise<SearchOutcome> {
    // Our web_search isn't offered on the Claude engine; this only answers a call that slips through.
    if (this.inEngine()) throw new Error("With a Claude subscription, search with your built-in WebSearch tool instead.");
    const key = await this.d.tavilyKey();
    const native = this.native();
    const tries: Native[] = [...(key ? [(q: string) => this.tavily(q, key)] : []), ...(native ? [native] : [])];
    if (!this.limited()) tries.push((q) => this.exa(q));
    let first: unknown;
    for (const run of tries) {
      try {
        return await run(query);
      } catch (err) {
        if (err instanceof SearchLimited) this.exaPausedUntil = this.now() + EXA_PAUSE_MS;
        else first ??= err;
        log.warn("search failed; trying the next service", { error: err instanceof SearchLimited ? "Exa's free limit" : String(err) });
      }
    }
    if (!this.limited()) throw first; // the first choice's error says the most
    // The free search is used up: a search page in KrewBot's browser instead, slower but working.
    if (this.d.browserSearch && this.now() >= this.browserPausedUntil) {
      const run = this.browserQueue.then(() =>
        this.now() < this.browserPausedUntil ? Promise.reject(new BotCheck("paused")) : this.d.browserSearch!(query, chatId),
      );
      this.browserQueue = run.catch(() => {});
      try {
        return { service: BROWSER_SEARCH, results: await run, fallback: true };
      } catch (err) {
        if (err instanceof BotCheck && this.now() >= this.browserPausedUntil) this.browserPausedUntil = this.now() + BOT_CHECK_PAUSE_MS;
        log.warn("search in the browser failed", { error: String(err) });
      }
    }
    // With a key (or the provider's own search), the person has a service: its own error says what's wrong.
    if (key || native) throw first;
    throw new NoSearch("The free web search is used up for now, and searching in the browser didn't work either.");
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
      case "chatgpt-subscription":
        return this.d.chatgptSignIn ? (q) => this.chatgpt(q, model) : undefined;
      case "google":
        return (q) => this.gemini(q, model);
      default:
        return undefined; // OpenRouter, the free models: Exa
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
        for (const r of block.content)
          if (r.type === "web_search_result" && r.url)
            results.push({ title: r.title ?? r.url, url: r.url, ...(r.page_age ? { published: oneLine(String(r.page_age), 40) } : {}) });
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
    return responsesOutcome(r.output ?? [], NATIVE_LABEL.openai);
  }

  /** The ChatGPT plan's web search: the Codex backend's Responses API, called as Codex calls it. It only streams. */
  private async chatgpt(query: string, model: string): Promise<SearchOutcome> {
    const access = (await this.d.chatgptSignIn!())?.access;
    if (!access) throw new Error("ChatGPT search failed: not signed in.");
    const res = await fetch(`${this.d.chatgptUrl ?? PROVIDERS["chatgpt-subscription"].upstream}/backend-api/codex/responses`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "text/event-stream",
        authorization: `Bearer ${access}`,
        "chatgpt-account-id": accountId(access),
        originator: "codex_cli_rs",
        version: "1.0.0",
      },
      body: JSON.stringify({
        model,
        instructions: "Search the web, then answer in a few lines.",
        input: [{ role: "user", content: [{ type: "input_text", text: `Search the web for: ${query}` }] }],
        tools: [{ type: "web_search" }],
        stream: true,
        store: false,
      }),
    });
    const raw = await res.text();
    if (!res.ok) throw new Error(`ChatGPT search failed (${res.status}): ${raw.slice(0, 300)}`);
    const output: unknown[] = [];
    for (const line of raw.split("\n")) {
      if (!line.startsWith("data:")) continue;
      let e: { type?: string; item?: unknown; response?: { error?: { message?: string } } };
      try {
        e = JSON.parse(line.slice(5));
      } catch {
        continue;
      }
      if (e.type === "response.output_item.done") output.push(e.item);
      if (e.type === "response.failed") throw new Error(`ChatGPT search failed: ${e.response?.error?.message ?? "unknown error"}`);
    }
    return responsesOutcome(output, NATIVE_LABEL["chatgpt-subscription"]);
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
    if (res.status === 429 || (!res.ok && EXA_LIMIT.test(raw))) throw new SearchLimited("Exa's free search is used up for now");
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
    const said = body.error?.message ?? body.result?.content?.map((c) => c.text ?? "").join(" ") ?? "";
    // Its limit comes as an error, or as a 200 whose only text says so (no results in it).
    if ((body.error || body.result?.isError || !/^URL:/m.test(said)) && EXA_LIMIT.test(said))
      throw new SearchLimited("Exa's free search is used up for now");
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
  "chatgpt-subscription": "OpenAI web search",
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
    const published = /^Published:\s*(\d{4}-\d{2}-\d{2})/m.exec(block)?.[1];
    return [
      {
        title: title && title !== "N/A" ? title : url,
        url,
        ...(body ? { snippet: oneLine(body, 300) } : {}),
        ...(published ? { published } : {}),
      },
    ];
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

/** A Responses API answer's output items: its text is the summary, its URL citations the results. */
function responsesOutcome(output: any[], service: string): SearchOutcome {
  const results: SearchResult[] = [];
  let summary = "";
  for (const item of output) {
    if (item?.type !== "message") continue;
    for (const c of item.content ?? []) {
      if (c.type !== "output_text") continue;
      summary += c.text ?? "";
      for (const a of c.annotations ?? []) if (a.type === "url_citation" && a.url) results.push({ title: a.title ?? a.url, url: a.url });
    }
  }
  return { service, results: dedupe(results), ...(summary.trim() ? { summary: summary.trim() } : {}) };
}

/** The ChatGPT account an access token is for: a claim in the token, where Codex reads it. */
function accountId(access: string): string {
  try {
    return (
      JSON.parse(Buffer.from(access.split(".")[1] ?? "", "base64url").toString())["https://api.openai.com/auth"]?.chatgpt_account_id ?? ""
    );
  } catch {
    return "";
  }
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
