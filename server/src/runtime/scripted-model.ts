// A scripted stand-in for Anthropic's Messages API. It's the only fake in the end-to-end tests: the
// real Claude Code binary talks to it through KrewBot's key proxy, so everything else (engine, hooks,
// MCP, guard, sandbox, storage, protocol) runs for real. A staging machine in test mode runs it too
// (the policy's test.scriptedModel), its replies taken from the chat message (repliesInMessage).

export interface ToolCallStep {
  name: string;
  input: Record<string, unknown>;
}

export interface Reply {
  text?: string;
  /** A thinking block streamed before the text, as models with extended thinking do. */
  thinking?: string;
  tools?: ToolCallStep[];
  /** Delay between streamed chunks, ms. */
  chunkDelayMs?: number;
  /** Its text streams its first chunk, then waits for this before the rest: a reply that lasts until a test says. */
  hold?: Promise<unknown>;
  /** A model call that hangs: nothing at all is sent for this long, ms (the silence rule, stuck.ts). */
  hangMs?: number;
  /** The provider refuses the call: this HTTP status, headers and JSON body (a limit, model-limits tests). */
  refuse?: { status: number; headers?: Record<string, string>; body: unknown };
  /** The tokens the call reports (default 10 in, 10 out). */
  usage?: { input_tokens: number; output_tokens: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number };
}

export interface MainRequest {
  body: any;
  /** Text of the last user turn (string content, or text blocks / tool results joined). */
  lastUser: string;
  /** Tool results in the last user message, by tool_use id. */
  toolResults: Array<{ id: string; isError: boolean; text: string }>;
  hasImage: boolean;
}

type Step = Reply | ((req: MainRequest) => Reply);

export class ScriptedModel {
  readonly authHeaders: string[] = [];
  readonly mainRequests: MainRequest[] = [];
  private script: Step[] = [];
  /** A worker's own model calls (WORKER_NOTE ends its instructions, or opens its brief on the stable context), apart from the main loop's. */
  private workerScript: Step[] = [];
  readonly workerRequests: MainRequest[] = [];
  private server: ReturnType<typeof Bun.serve>;
  private toolCounter = 0;
  /** Asked first for every main request: a reply takes it (the script isn't used); undefined goes on to the script. */
  route?: (req: MainRequest) => Reply | undefined;
  /** Used when the script is empty. Default: "Done." */
  fallback: (req: MainRequest) => Reply = () => ({ text: "Done." });
  /**
   * Automatic chat titles (src/chats/auto-title.ts): the background run that names a new chat after its first
   * exchange. Answered here, kept apart from the script and `mainRequests`, so a test's queued replies and request
   * counts are its own. Default: a fixed title.
   */
  titling: (req: MainRequest) => Reply = () => ({ text: "Test chat" });
  readonly titlingRequests: MainRequest[] = [];
  /** The after-chat memory pass (src/memory/pass.ts), kept apart like titling. Default: no facts. */
  remembering: (req: MainRequest) => Reply = () => ({ text: "[]" });
  readonly rememberingRequests: MainRequest[] = [];
  /** The nightly memory pass (src/memory/night.ts). Default: nothing changes. */
  tidying: (req: MainRequest) => Reply = () => ({ text: "{}" });
  readonly tidyingRequests: MainRequest[] = [];
  /** What the person's own mails did to their To-dos (src/checkin/answered.ts). Default: nothing. */
  answering: (req: MainRequest) => Reply = () => ({ text: "[]" });
  readonly answeringRequests: MainRequest[] = [];
  /** Promises in mails (src/promises/find.ts). Default: none. */
  promising: (req: MainRequest) => Reply = () => ({ text: "[]" });
  readonly promisingRequests: MainRequest[] = [];
  /** When set, every request is rejected as if the token were revoked. */
  rejectAuth = false;
  /** Web searches made through Anthropic's server-side search tool (the query and the request's headers). */
  readonly searches: Array<{ query: string; headers: Record<string, string> }> = [];
  /** Results for a server-side web search; throwing makes the search fail with a 500. */
  searchResults: (query: string) => Array<{ title: string; url: string }> = () => [];
  /** What the search's model writes itself, before it searches and after. */
  searchProse: { before?: string; after?: string } = {};

  /** `hostname`: where it listens (default every interface, so a container on this machine reaches it). */
  constructor(o: { hostname?: string } = {}) {
    this.server = Bun.serve({ port: 0, hostname: o.hostname, idleTimeout: 60, fetch: (req) => this.handle(req) });
  }

  get url(): string {
    return `http://127.0.0.1:${this.server.port}`;
  }

  /** Queue replies for the agent's main loop, in order. When the script runs out it replies "Done." */
  enqueue(...steps: Step[]): void {
    this.script.push(...steps);
  }

  /** Queue replies for workers' calls, in order (one worker at a time keeps them apart). Then "Done." */
  enqueueWorker(...steps: Step[]): void {
    this.workerScript.push(...steps);
  }

  reset(): void {
    this.script = [];
    this.workerScript = [];
    this.route = undefined;
    this.mainRequests.length = 0;
    this.workerRequests.length = 0;
    this.authHeaders.length = 0;
    this.searches.length = 0;
    this.searchResults = () => [];
    this.searchProse = {};
    this.titling = () => ({ text: "Test chat" });
    this.titlingRequests.length = 0;
    this.remembering = () => ({ text: "[]" });
    this.rememberingRequests.length = 0;
    this.tidying = () => ({ text: "{}" });
    this.tidyingRequests.length = 0;
    this.answering = () => ({ text: "[]" });
    this.answeringRequests.length = 0;
    this.promising = () => ({ text: "[]" });
    this.promisingRequests.length = 0;
  }

  stop(): void {
    this.server.stop(true);
  }

  private async handle(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname.startsWith("/api/")) return new Response("ok");
    if (url.pathname === "/v1/messages/count_tokens") return Response.json({ input_tokens: 1000 });
    if (url.pathname !== "/v1/messages") return new Response("not found", { status: 404 });

    this.authHeaders.push(req.headers.get("authorization") ?? `x-api-key ${req.headers.get("x-api-key") ?? ""}`);
    if (this.rejectAuth) {
      return Response.json({ type: "error", error: { type: "authentication_error", message: "invalid token" } }, { status: 401 });
    }
    const body = (await req.json()) as any;
    if (Array.isArray(body.tools) && body.tools.some((t: any) => String(t.type ?? "").startsWith("web_search_")))
      return this.search(req, body);
    const ours = JSON.stringify(body.system ?? "").includes("KrewBot");
    const isMain = ours && Array.isArray(body.tools) && body.tools.length > 0;

    let reply: Reply = { text: "OK" };
    if (ours && JSON.stringify(body.messages ?? []).includes("Name this conversation for the chat list")) {
      const main = toMainRequest(body);
      this.titlingRequests.push(main);
      reply = this.titling(main);
    } else if (ours && /Pull the lasting facts about the user|things the user said, kept by/.test(JSON.stringify(body.messages ?? []))) {
      // The memory passes run with no tools at all, as titles do.
      const main = toMainRequest(body);
      this.rememberingRequests.push(main);
      reply = this.remembering(main);
    } else if (ours && JSON.stringify(body.messages ?? []).includes("Tidy the memory of a KrewBot")) {
      const main = toMainRequest(body);
      this.tidyingRequests.push(main);
      reply = this.tidying(main);
    } else if (ours && JSON.stringify(body.messages ?? []).includes("The user has answered the mails these To-do items")) {
      const main = toMainRequest(body);
      this.answeringRequests.push(main);
      reply = this.answering(main);
    } else if (ours && JSON.stringify(body.messages ?? []).includes("These mails may have promises in them")) {
      const main = toMainRequest(body);
      this.promisingRequests.push(main);
      reply = this.promising(main);
    } else if (isMain) {
      const main = toMainRequest(body);
      // The brief comes before any reply, after the memory message (and what happened so far, resumed in a new session).
      const replied = (body.messages ?? []).findIndex((m: { role: string }) => m.role === "assistant");
      const opening = (body.messages ?? []).slice(0, replied < 0 ? undefined : replied);
      const worker = JSON.stringify([body.system ?? "", opening]).includes("You are a KrewBot worker: you run");
      (worker ? this.workerRequests : this.mainRequests).push(main);
      const routed = worker ? undefined : this.route?.(main);
      if (routed) reply = routed;
      else {
        const step = (worker ? this.workerScript : this.script).shift();
        reply = step === undefined ? this.fallback(main) : typeof step === "function" ? step(main) : step;
      }
    }
    if (reply.refuse) return Response.json(reply.refuse.body, { status: reply.refuse.status, headers: reply.refuse.headers ?? {} });
    return body.stream ? this.stream(body.model, reply) : Response.json(this.message(body.model, reply));
  }

  /**
   * Anthropic's server-side web search: one search, its results, and a short answer. Asked by KrewBot's
   * own search ("Search the web for: …") or by Claude Code's WebSearch tool ("Perform a web search for
   * the query: …", streamed).
   */
  private search(req: Request, body: any): Response {
    const query =
      JSON.stringify(body.messages ?? [])
        .match(/(?:Search the web for|Perform a web search for the query): ([^"\\]+)/)?.[1]
        ?.trim() ?? "";
    this.searches.push({ query, headers: Object.fromEntries(req.headers) });
    let results: Array<{ title: string; url: string }>;
    try {
      results = this.searchResults(query);
    } catch {
      return Response.json({ type: "error", error: { type: "api_error", message: "search broke" } }, { status: 500 });
    }
    const id = `srvtoolu_${crypto.randomUUID().slice(0, 8)}`;
    const msg = {
      id: `msg_fake_${crypto.randomUUID().slice(0, 8)}`,
      type: "message",
      role: "assistant",
      model: body.model,
      content: [
        ...(this.searchProse.before ? [{ type: "text", text: this.searchProse.before }] : []),
        { type: "server_tool_use", id, name: "web_search", input: { query } },
        {
          type: "web_search_tool_result",
          tool_use_id: id,
          content: results.map((r) => ({
            type: "web_search_result",
            title: r.title,
            url: r.url,
            encrypted_content: "x",
            page_age: "1 day ago",
          })),
        },
        { type: "text", text: this.searchProse.after ?? `Found ${results.length} results.` },
      ],
      stop_reason: "end_turn",
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 10 },
    };
    return body.stream ? this.streamMessage(msg, 5) : Response.json(msg);
  }

  private message(model: string, reply: Reply) {
    const content: any[] = [];
    if (reply.thinking) content.push({ type: "thinking", thinking: reply.thinking, signature: "fake-signature" });
    if (reply.text) content.push({ type: "text", text: reply.text });
    for (const t of reply.tools ?? []) content.push({ type: "tool_use", id: this.toolId(), name: t.name, input: t.input });
    return {
      id: `msg_fake_${crypto.randomUUID().slice(0, 8)}`,
      type: "message",
      role: "assistant",
      model,
      content,
      stop_reason: reply.tools?.length ? "tool_use" : "end_turn",
      stop_sequence: null,
      usage: reply.usage ?? { input_tokens: 10, output_tokens: 10 },
    };
  }

  private async stream(model: string, reply: Reply): Promise<Response> {
    if (reply.hangMs) await Bun.sleep(reply.hangMs);
    return this.streamMessage(this.message(model, reply), reply.chunkDelayMs ?? 5, reply.hold);
  }

  private streamMessage(
    msg: { content: any[]; stop_reason: string; usage: { output_tokens: number } },
    delay: number,
    hold?: Promise<unknown>,
  ): Response {
    const enc = new TextEncoder();
    const sse = (event: string, data: unknown) => enc.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    const body = new ReadableStream({
      async start(ctrl) {
        ctrl.enqueue(sse("message_start", { type: "message_start", message: { ...msg, content: [], stop_reason: null } }));
        for (const [index, block] of msg.content.entries()) {
          if (block.type === "thinking") {
            ctrl.enqueue(
              sse("content_block_start", {
                type: "content_block_start",
                index,
                content_block: { type: "thinking", thinking: "", signature: "" },
              }),
            );
            ctrl.enqueue(
              sse("content_block_delta", {
                type: "content_block_delta",
                index,
                delta: { type: "thinking_delta", thinking: block.thinking },
              }),
            );
            ctrl.enqueue(
              sse("content_block_delta", {
                type: "content_block_delta",
                index,
                delta: { type: "signature_delta", signature: block.signature },
              }),
            );
          } else if (block.type === "text") {
            ctrl.enqueue(sse("content_block_start", { type: "content_block_start", index, content_block: { type: "text", text: "" } }));
            for (const chunk of chunks(block.text, 8)) {
              ctrl.enqueue(sse("content_block_delta", { type: "content_block_delta", index, delta: { type: "text_delta", text: chunk } }));
              await Bun.sleep(delay);
              if (hold) await hold.then(() => (hold = undefined));
            }
          } else if (block.type === "web_search_tool_result") {
            ctrl.enqueue(sse("content_block_start", { type: "content_block_start", index, content_block: block }));
          } else {
            ctrl.enqueue(
              sse("content_block_start", {
                type: "content_block_start",
                index,
                content_block: { type: block.type, id: block.id, name: block.name, input: {} },
              }),
            );
            ctrl.enqueue(
              sse("content_block_delta", {
                type: "content_block_delta",
                index,
                delta: { type: "input_json_delta", partial_json: JSON.stringify(block.input) },
              }),
            );
          }
          ctrl.enqueue(sse("content_block_stop", { type: "content_block_stop", index }));
        }
        ctrl.enqueue(
          sse("message_delta", {
            type: "message_delta",
            delta: { stop_reason: msg.stop_reason, stop_sequence: null },
            usage: { output_tokens: msg.usage.output_tokens },
          }),
        );
        ctrl.enqueue(sse("message_stop", { type: "message_stop" }));
        ctrl.close();
      },
    });
    return new Response(body, { headers: { "content-type": "text/event-stream" } });
  }

  private toolId(): string {
    return `toolu_fake_${++this.toolCounter}`;
  }
}

function chunks(s: string, size: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += size) out.push(s.slice(i, i + size));
  return out.length ? out : [""];
}

function toMainRequest(body: any): MainRequest {
  const last = [...(body.messages ?? [])].reverse().find((m: any) => m.role === "user");
  const content = typeof last?.content === "string" ? [{ type: "text", text: last.content }] : (last?.content ?? []);
  const toolResults = content
    .filter((c: any) => c.type === "tool_result")
    .map((c: any) => ({
      id: c.tool_use_id,
      isError: !!c.is_error,
      text: typeof c.content === "string" ? c.content : (c.content ?? []).map((x: any) => x.text ?? "").join("\n"),
    }));
  const lastUser = content
    .filter((c: any) => c.type === "text")
    .map((c: any) => c.text)
    .join("\n");
  const hasImage = (body.messages ?? []).some((m: any) => Array.isArray(m.content) && m.content.some((c: any) => c.type === "image"));
  return { body, lastUser, toolResults, hasImage };
}

const MARKER = /<krewbot-test-replies>([\s\S]*?)<\/krewbot-test-replies>/;

/**
 * A staging test's replies, carried by the person's message itself: the last user message
 * with `<krewbot-test-replies>[Reply, …]</krewbot-test-replies>` scripts the turn, one Reply per model call
 * after it (counted by the assistant messages since), then "Done.". Without one, "Done.".
 */
export function repliesInMessage(req: MainRequest): Reply {
  const messages: any[] = req.body.messages ?? [];
  const text = (m: any) => (typeof m.content === "string" ? m.content : (m.content ?? []).map((c: any) => c.text ?? "").join("\n"));
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    const found = m.role === "user" ? MARKER.exec(text(m)) : null;
    if (!found) continue;
    let replies: Reply[];
    try {
      replies = JSON.parse(found[1]!) as Reply[];
    } catch {
      return { text: "The test replies aren't JSON." };
    }
    const step = messages.slice(i + 1).filter((x) => x.role === "assistant").length;
    return (Array.isArray(replies) && replies[step]) || { text: "Done." };
  }
  return { text: "Done." };
}
