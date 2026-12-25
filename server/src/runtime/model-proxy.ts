import { randomToken } from "../core/ids.ts";
import { logger } from "../core/log.ts";
import type { Settings } from "../settings/settings.ts";
import type { ModelAccess, ModelEndpoint } from "./model-access.ts";
import { CREDENTIAL_HEADERS, isLocal, PROVIDERS } from "./providers.ts";
import { stableRequest } from "./stable-request.ts";
import { leastThinking, summarize } from "./local/summary.ts";
import { offeredTools, rerouteUnlisted } from "./unlisted-tools.ts";
import { toolNames, UnreadableCalls } from "./unreadable-calls.ts";
import type { OfferedTools } from "./offered-tools.ts";

/** What the stable context adds to a model call: the chat's memory snapshot, and whether the call is its summary. */
export type StableFor = { memory: string; summary?: boolean };

const log = logger("model-proxy");
export const MODEL_PROXY_PREFIX = "/model";
/**
 * Your model server's call may send nothing for minutes while it reads a long prompt (a chat just summarized is read
 * again uncached): waiting, not silence, up to this long for its first bytes.
 */
export const FIRST_BYTES_MS = 10 * 60_000;

/**
 * The model-call key proxy (design §6). Engines run with a dummy credential and point their base URL
 * here; the proxy checks the dummy, swaps in the real token from the secret store and forwards to the
 * provider. It also notices a rejected token so the apps can show "Model token needs replacing".
 */
export class ModelProxy implements ModelAccess {
  /** The only credential engines ever hold. Random per server start. */
  readonly dummyToken = `sk-ant-oat01-krewbot-${randomToken(24)}`;

  constructor(
    private readonly settings: Settings,
    /** This server's internal address (known once its listener is up). */
    private readonly internalBase: () => string,
    /** Overrides every provider's API origin (tests point this at a scripted fake). */
    private readonly upstreamOverride?: string,
    /** Run on this Mac's model calls (runtime/local), when this server can run one. */
    private readonly local?: (req: Request, path: string) => Promise<Response>,
    /** A model call of this engine session waits (`waiting`), or shows a sign of life (turns/turn-runner.ts). */
    private readonly activity?: (session: string | undefined, waiting: boolean) => void,
    /** The stable context: the memory snapshot of the chat a model call is for, when that chat is on it; `summary`, the call is its compaction. */
    private readonly memoryFor?: (req: Request) => StableFor | undefined | Promise<StableFor | undefined>,
    /**
     * A conversation summary (OpenCode's compaction) on your model server: the model's context in tokens, else
     * undefined. Such a call goes through the summary check that Run on this Mac's calls get (local/summary.ts).
     */
    private readonly summaryContext?: (req: Request) => number | undefined,
    /**
     * Whether KrewBot has a tool by this name (bare, as run_tool takes it): a model offered run_tool that calls one it
     * wasn't offered has its call run through run_tool (unlisted-tools.ts).
     */
    private readonly hasTool?: (name: string) => boolean,
    /**
     * A model reply that was dropped (an unreadable tool call, asked again): its usage, in OpenAI's fields, for the
     * day's totals (unreadable-calls.ts).
     */
    private readonly counted?: (model: string, usage: Record<string, unknown>) => void,
    /**
     * Run on this Mac: a request asked again thinking least, when its model thinks less that way (local/gate.ts
     * lessThinking); undefined: it doesn't, or its engine takes thinking only at start.
     */
    private readonly lessThinking?: (body: Record<string, unknown>) => Promise<Record<string, unknown> | undefined>,
    /** The tools each engine session is offered, kept from its requests (offered-tools.ts). */
    private readonly offered?: OfferedTools,
  ) {}

  /** Tool call markup the engine couldn't read is kept out of the chat (unreadable-calls.ts). */
  private readonly unreadable = new UnreadableCalls();

  endpoint(): ModelEndpoint {
    return { baseUrl: `${this.internalBase()}${MODEL_PROXY_PREFIX}`, token: this.dummyToken };
  }

  async handle(req: Request, url: URL): Promise<Response> {
    const presented = CREDENTIAL_HEADERS.map((h) => (req.headers.get(h) ?? "").replace(/^Bearer\s+/i, "")).filter(Boolean);
    if (!presented.includes(this.dummyToken)) return new Response("forbidden", { status: 403 });

    const provider = this.settings.model.provider;
    const stable = req.method === "POST" ? await this.memoryFor?.(req) : undefined;
    if (stable) req = await stableRequest(req, stable.memory, isLocal(provider), stable.summary);
    const path = url.pathname.slice(MODEL_PROXY_PREFIX.length) || "/";
    const chat = req.method === "POST" && path.endsWith("/chat/completions");
    // A call to a tool the model wasn't offered, that KrewBot has, goes through run_tool (when run_tool is offered).
    const offered = this.hasTool && chat ? await offeredTools(req) : undefined;
    const reroute = (res: Response): Response | Promise<Response> => (offered ? rerouteUnlisted(res, offered, this.hasTool!) : res);
    // A chat's call that offers tools (not its summary): unreadable call markup in the answer is kept out of the chat.
    let body: Record<string, unknown> | undefined;
    if (chat && this.summaryContext?.(req) === undefined)
      body = await req
        .clone()
        .json()
        .catch(() => undefined);
    const tools = body ? toolNames(body) : undefined;
    const session = req.headers.get("x-opencode-session-id") ?? req.headers.get("x-opencode-session") ?? "";
    // Any provider's format (a chat's call, or its summary): what this session may call.
    if (this.offered && session && req.method === "POST") {
      const offered =
        tools ??
        toolNames(
          await req
            .clone()
            .json()
            .catch(() => undefined),
        );
      if (offered) this.offered.record(session, offered);
    }
    const noted = tools && body ? this.unreadable.withNotes(body, session) : undefined;
    if (noted) body = noted;
    if (noted) req = withBody(req, JSON.stringify(noted), req.signal);
    // Your model server: its address from settings.json, its key (if any) from the secret store.
    const server = provider ? PROVIDERS[provider].local === "server" : false;
    // Run on this Mac: the local model's queue in front of its llama-server (runtime/local/gate.ts).
    const send = async (r: Request): Promise<Response> => {
      if (provider !== "mac-local") return this.forward(r, url, path, provider, server);
      const res = await this.local!(r, path);
      if (r.method === "POST" && res.ok) this.settings.setModelStatus("ok");
      return res;
    };
    const answer = async (res: Response): Promise<Response> => {
      const rerouted = await reroute(res);
      if (!tools || !body) return rerouted;
      const again = async (text: string, signal: AbortSignal) => reroute(await send(withBody(req, text, signal)));
      // A local model's reply that only thought until its output limit: asked once more, thinking least.
      // Run on this Mac's gate knows its model's engine and template; your model server's is unknown (if it refuses the
      // fields, the first reply goes on).
      const cutoff = !isLocal(provider)
        ? undefined
        : provider === "mac-local"
          ? (b: Record<string, unknown>) => this.lessThinking?.(b) ?? Promise.resolve(undefined)
          : (b: Record<string, unknown>) => leastThinking(b);
      const alive = () => this.activity?.(session || undefined, false);
      return this.unreadable.answer(rerouted, body, tools, { again, counted: this.counted, cutoff, alive }, req.signal, session);
    };
    if (provider === "mac-local") {
      if (!this.local) return jsonError(503, "api_error", "This server can't run a model itself.");
      return answer(await send(req));
    }
    // Its summary is checked as Run on this Mac's is: an answer that isn't a summary (cut off, a tool call, none
    // of the template's headings) is asked again, then replaced by the latest turns.
    const context = server && req.method === "POST" && path === "/v1/chat/completions" ? this.summaryContext?.(req) : undefined;
    if (context) return summarize(req, path, (r) => this.forward(r, url, path, provider!, server), context);
    return answer(await send(req));
  }

  /** A call sent on to the provider or your model server, with the real credential. */
  private async forward(req: Request, url: URL, path: string, provider: Settings["model"]["provider"], server: boolean): Promise<Response> {
    const token = server ? await this.settings.modelServerKey() : await this.settings.modelToken();
    if (!provider || (!token && !server))
      return jsonError(401, "authentication_error", "KrewBot has no model token. Add one in Settings → Model.");
    const spec = PROVIDERS[provider];

    const headers = new Headers(req.headers);
    headers.delete("host");
    headers.delete("content-length");
    for (const h of CREDENTIAL_HEADERS) headers.delete(h);
    if (token) headers.set(...spec.authHeader(token));
    for (const [name, value] of Object.entries(spec.extraHeaders ?? {})) headers.set(name, value);
    const upstream = server
      ? (this.settings.file.value.localModel?.url ?? "").replace(/\/+$/, "")
      : (this.upstreamOverride ?? spec.upstream);
    if (server && !upstream) return jsonError(503, "api_error", "Your model server isn't set: add its address in Settings → Model.");

    // Your model server: waiting until its first bytes come (it may read the prompt for minutes first), at most
    // FIRST_BYTES_MS.
    const session = server ? (req.headers.get("x-opencode-session") ?? undefined) : undefined;
    const firstBytes = new AbortController();
    const late = server ? setTimeout(() => firstBytes.abort(), FIRST_BYTES_MS) : undefined;
    const arrived = () => {
      if (!late) return;
      clearTimeout(late);
      this.activity?.(session, false);
    };
    if (server) this.activity?.(session, true);
    let res: Response;
    try {
      res = await fetch(`${upstream}${path}${url.search}`, {
        method: req.method,
        headers,
        body: req.body ? await req.arrayBuffer() : undefined,
        redirect: "manual",
        // Stop (the caller gone, or a retry it no longer wants) ends the call too.
        signal: AbortSignal.any([firstBytes.signal, req.signal]),
      });
    } catch (err) {
      arrived();
      log.warn("upstream unreachable", { error: String(err) });
      const host = server && new URL(upstream).host;
      if (host && firstBytes.signal.aborted)
        return jsonError(504, "api_error", `Your model server at ${host} didn't start answering in 10 minutes.`);
      if (host) return jsonError(502, "api_error", `Your model server at ${host} isn't answering.`);
      return jsonError(502, "api_error", "The model provider couldn't be reached");
    }

    // Model calls are POSTs on every provider; their auth result is the token's status.
    if (req.method === "POST" && !path.includes("count_tokens")) {
      if (res.status === 401 || res.status === 403) this.settings.setModelStatus("needs_replacing");
      else if (res.ok) this.settings.setModelStatus("ok");
    }
    const out = new Headers(res.headers);
    out.delete("content-encoding");
    out.delete("content-length");
    if (!late || !res.body) {
      arrived();
      return new Response(res.body, { status: res.status, headers: out });
    }
    // Headers can come before the server has read the prompt: still waiting until the body's first bytes.
    const reader = res.body.getReader();
    const body = new ReadableStream<Uint8Array>({
      pull: async (c) => {
        try {
          const { done, value } = await reader.read();
          arrived();
          if (done) c.close();
          else c.enqueue(value);
        } catch (err) {
          arrived();
          c.error(
            firstBytes.signal.aborted
              ? new Error(`Your model server at ${new URL(upstream).host} didn't start answering in 10 minutes.`)
              : err,
          );
        }
      },
      cancel: (reason) => {
        arrived();
        return reader.cancel(reason);
      },
    });
    return new Response(body, { status: res.status, headers: out });
  }
}

/** The same call with another body (its length header dropped: it's the new body's). */
function withBody(req: Request, body: string, signal: AbortSignal): Request {
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return new Request(req.url, { method: req.method, headers, body, signal });
}

function jsonError(status: number, type: string, message: string): Response {
  return Response.json({ type: "error", error: { type, message } }, { status });
}
