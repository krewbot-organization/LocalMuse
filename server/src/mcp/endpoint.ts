import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, isInitializeRequest, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { type ZodRawShape, z } from "zod";
import { randomToken } from "../core/ids.ts";
import { logger } from "../core/log.ts";
import type { MacAccessKind } from "../protocol/models.ts";
import type { Reveals } from "./reveals.ts";
import { WORKER_ARG } from "./worker-arg.ts";
import { VERSION } from "../core/version.ts";

const log = logger("mcp");
export const MCP_PATH = "/mcp";

/** Who is calling: the chat whose turn opened this MCP connection. */
export interface McpCallContext {
  chatId: string;
  /** The time zone of the device the user wrote from (or the server's), for anything time-based. */
  timeZone: string;
  /** The turn or background pass this connection belongs to (per-pass limits, e.g. Feed posts). */
  turnId: string;
  /**
   * A turn the owner started (their message is in it), not a background pass or a system note. A chat whose
   * process outlives its turns keeps one token, so its calls ask the turn runner instead (useOwnerTurns).
   */
  ownerTurn?: boolean;
  /** Only these of our tools are listed and callable (no connectors): a session that must see nothing else. */
  only?: readonly string[];
  /**
   * A background pass's own KrewBot tools: only these of ours are listed and callable, apps' tools stay (the
   * connectors hold a pass to reads): the check-in was shown every tool, tried Mac ones and was refused.
   */
  krewbotTools?: ReadonlySet<string>;
}

export interface ToolResult {
  text: string;
  isError?: boolean;
  /** A picture for the agent (e.g. a browser screenshot). */
  image?: { data: string; mimeType: string };
  /** A Mac tool that didn't run because macOS hasn't granted this yet (a MacAccessKind; design §13). */
  needs?: MacAccessKind;
}

/**
 * One KrewBot capability exposed to the agent (design §8). Tools enforce their own argument-based
 * rules (permissions layer A): a tool that needs approval queues it instead of acting.
 */
export interface McpTool<S extends ZodRawShape = ZodRawShape> {
  name: string;
  title: string;
  description: string;
  input: S;
  readOnly?: boolean;
  /**
   * Its results are content from outside (other people's messages, web pages): after it, the turn's links carrying
   * data to a new site, and apps' changes, ask first (Approvals.readUntrusted; an app's result counts too, connectors.ts).
   */
  untrusted?: boolean;
  /** Listed only while this holds (e.g. the user denied every use of it in Settings → Connections). */
  available?: () => boolean;
  /**
   * A background pass's own tool (the ideas pass's, ideas.md): listed and callable only in a run that names it in
   * its `krewbotTools` or `only`, never in chats.
   */
  passOnly?: boolean;
  handler(ctx: McpCallContext, args: z.infer<z.ZodObject<S>>): Promise<ToolResult> | ToolResult;
}

/** One tool from elsewhere: `group` is the app it belongs to (a connector, a Composio app). */
export interface ExternalTool {
  name: string;
  title?: string;
  description: string;
  inputSchema: object;
  readOnly: boolean;
  group?: string;
  /** Found by search only (an app with no full list): always behind find_tools. */
  searchOnly?: boolean;
}

/** Tools that aren't ours (a connector's), described in JSON Schema and called by name. */
export interface ExternalToolSource {
  list(): ExternalTool[];
  call(ctx: McpCallContext, name: string, args: Record<string, unknown>): Promise<ToolResult>;
  /** find_tools: a source that finds tools by asking elsewhere adds them to its list; a note for the agent. */
  search?(query: string): Promise<string | undefined>;
  /** Apps whose tools are found by search only (named in find_tools' description). */
  searchable?(): string[];
  /** Called when its tools may have changed (added, removed, switched on, off or to Deny). */
  onChange?(fn: () => void): void;
}

/** An app with more tools than this keeps them behind find_tools, revealed per chat (design §15). */
export const HIDE_OVER = 50;
/**
 * The most app tools every chat lists (review 2026-11-15): past either limit the biggest apps go behind
 * find_tools too, so many small apps can't fill the model's context on every turn.
 */
export const LISTED_MAX = 60;
export const LISTED_TOKENS_MAX = 20_000;
/** Tool-list changes within this window go out as one notice. */
const NOTIFY_DEBOUNCE_MS = 250;
/** Live MCP sessions kept per token; older ones are closed. */
const SESSIONS_PER_TOKEN = 4;
/** Words find_tools ignores. */
const STOP_WORDS = new Set("a an the to of for in on at by and or my me i it this that with from please can you".split(" "));
/** How many tools one find_tools search reveals at most. */
const FOUND_MAX = 8;

/** A pass-only tool is open to a run that names it (krewbotTools or only). */
function passGrants(ctx: McpCallContext, name: string): boolean {
  return !!ctx.krewbotTools?.has(name) || !!ctx.only?.includes(name);
}

export function defineTool<S extends ZodRawShape>(tool: McpTool<S>): McpTool<S> {
  return tool;
}

/**
 * Our local MCP endpoint, shared by every engine. Each turn gets a bearer token bound to its chat. A client
 * that initializes gets a session (kept for the token's life) so it can be told when the chat's tool list
 * changes; requests without one are answered statelessly, with a server built per request.
 *
 * What a chat sees: our tools, every app's tools when the app has HIDE_OVER or fewer, and of bigger apps only
 * the tools revealed in that chat (find_tools). The catalog token (OpenCode's one connection for every chat)
 * sees the tools revealed in any chat; each turn hides the rest (hiddenFor).
 */
export class McpEndpoint {
  private tools: McpTool<any>[] = [];
  private tokens = new Map<string, McpCallContext>();
  private sources: ExternalToolSource[] = [];
  private reveals?: Reveals;
  /** A worker chat's parent chat, for calls the engine says a worker made. */
  private parentOf?: (chatId: string) => string | undefined;
  private ownerTurnOf?: (chatId: string) => boolean;
  private readUntrusted?: (chatId: string) => void;
  /** Schedule runs in progress, by chat and schedule: the hidden tools each used. */
  private scheduleRuns = new Map<string, Map<string, Set<string>>>();
  /** Live MCP sessions, by session ID; `sent` is the tool list it was last told about. */
  private sessions = new Map<
    string,
    { token: string; server: Server; transport: WebStandardStreamableHTTPServerTransport; sent?: string }
  >();
  /** Every external tool, worked out once per change of the sources (reviews 2026-11-15). */
  private externalCache?: Array<ExternalTool & { source: ExternalToolSource; hidden: boolean }>;
  /** Every app's tools wait behind find_tools (a model the person runs: a shorter start to read). */
  private appsOnDemand?: () => boolean;
  private cachedOnDemand = false;
  private notifyTimer?: ReturnType<typeof setTimeout>;

  /** At shutdown: a pending tool-list notice would read the closed database (seen in CI after a test). */
  stop(): void {
    clearTimeout(this.notifyTimer);
    this.notifyTimer = undefined;
  }

  register(...tools: McpTool<any>[]): void {
    this.tools.push(...tools);
  }

  toolNames(): string[] {
    return this.tools.map((t) => t.name);
  }

  /** Our tools the agent is offered right now (the user can deny every use of some). */
  offeredNames(): string[] {
    return this.tools.filter((t) => t.available?.() ?? true).map((t) => t.name);
  }

  /** A tool's title (ours, or a connector's "Linear: List issues"), for showing it to the user. */
  title(name: string): string | undefined {
    const ours = this.tools.find((t) => t.name === name);
    if (ours) return ours.title;
    return this.external().find((t) => t.name === name)?.title;
  }

  issueToken(ctx: Omit<McpCallContext, "turnId"> & { turnId?: string }): string {
    const token = randomToken();
    this.tokens.set(token, { ...ctx, turnId: ctx.turnId ?? randomToken(12) });
    return token;
  }

  /**
   * A long-lived token that can list tools but not call them, for engines that keep one MCP connection
   * across turns (OpenCode). Their calls are re-sent with the turn's own token.
   */
  issueCatalogToken(): string {
    return this.issueToken({ chatId: "", timeZone: "UTC" });
  }

  /** A token kept for an engine process that outlives a turn: the next turn's time zone and id. */
  renewToken(token: string, timeZone: string): void {
    const ctx = this.tokens.get(token);
    // In place: the process's MCP session holds this object.
    if (ctx) Object.assign(ctx, { timeZone, turnId: randomToken(12) });
  }

  /** The turn or pass a live token belongs to. */
  turnOf(token: string): string | undefined {
    return this.tokens.get(token)?.turnId;
  }

  revokeToken(token: string): void {
    this.tokens.delete(token);
    for (const [id, sess] of this.sessions) {
      if (sess.token !== token) continue;
      this.sessions.delete(id);
      void sess.transport.close().catch(() => {});
    }
  }

  /** A turn the user started has ended in this chat (revealed tools unused for a while are hidden again). */
  userTurnEnded(chatId: string): void {
    this.reveals?.endUserTurn(chatId);
  }

  /** The engine compacted this chat. */
  compacted(chatId: string): void {
    this.reveals?.compacted(chatId);
  }

  /** A schedule's run starts in a chat: the hidden tools its runs used before are revealed there. */
  scheduleRunStarted(scheduleId: string, chatId: string): void {
    if (!this.reveals) return;
    const runs = this.scheduleRuns.get(chatId) ?? new Map<string, Set<string>>();
    runs.set(scheduleId, new Set());
    this.scheduleRuns.set(chatId, runs);
    const known = new Set(
      this.external()
        .filter((t) => t.hidden)
        .map((t) => t.name),
    );
    const tools = this.reveals.scheduleTools(scheduleId).filter((t) => known.has(t));
    if (tools.length) this.reveals.reveal(chatId, tools);
  }

  /** The run ended: the schedule remembers the hidden tools it used, for its next run. */
  scheduleRunEnded(scheduleId: string, chatId: string): void {
    const runs = this.scheduleRuns.get(chatId);
    const used = runs?.get(scheduleId);
    if (!runs || !used) return;
    runs.delete(scheduleId);
    if (!runs.size) this.scheduleRuns.delete(chatId);
    this.reveals?.rememberForSchedule(scheduleId, [...used]);
  }

  /** Where revealed tools are kept; without it every app lists all its tools. */
  /** Whether the chat's running turn is one the owner started (for a token that outlives its turns). */
  useOwnerTurns(ownerTurnOf: (chatId: string) => boolean): void {
    this.ownerTurnOf = ownerTurnOf;
  }

  /** Told when a chat's turn reads content from outside: an untrusted tool's result. */
  useUntrusted(read: (chatId: string) => void): void {
    this.readUntrusted = read;
  }

  useWorkers(parentOf: (chatId: string) => string | undefined): void {
    this.parentOf = parentOf;
  }

  /** Every app goes behind find_tools while this says so (its description names them; a found tool stays listed). */
  useAppsOnDemand(on: () => boolean): void {
    this.appsOnDemand = on;
  }

  useReveals(reveals: Reveals): void {
    this.reveals = reveals;
    reveals.onChange((chatId) => this.notifyChanged(chatId));
  }

  /**
   * Tells the sessions whose tool list changed, once per burst of changes: each session is told only when
   * what it would list now differs from what it was last told about.
   */
  private notifyChanged(_chatId?: string) {
    if (this.notifyTimer) return;
    this.notifyTimer = setTimeout(() => {
      this.notifyTimer = undefined;
      for (const sess of this.sessions.values()) {
        const ctx = this.tokens.get(sess.token);
        if (!ctx) continue;
        const now = this.listedNames(ctx.chatId);
        if (sess.sent === now) continue;
        sess.sent = now;
        void sess.server.sendToolListChanged().catch(() => {});
      }
    }, NOTIFY_DEBOUNCE_MS);
  }

  /**
   * Every external tool, with whether it's behind find_tools: an app with more than HIDE_OVER tools, and then
   * the biggest apps until what's listed fits LISTED_MAX tools and LISTED_TOKENS_MAX tokens.
   */
  private external(): Array<ExternalTool & { source: ExternalToolSource; hidden: boolean }> {
    const onDemand = this.appsOnDemand?.() ?? false;
    if (this.externalCache && this.cachedOnDemand === onDemand) return this.externalCache;
    this.cachedOnDemand = onDemand;
    const all = this.sources.flatMap((s) => s.list().map((t) => ({ ...t, source: s })));
    const groups = new Map<string, { count: number; tokens: number }>();
    for (const t of all) {
      if (!t.group) continue;
      const g = groups.get(t.group) ?? { count: 0, tokens: 0 };
      g.count++;
      g.tokens += Math.ceil((t.name.length + (t.description?.length ?? 0) + JSON.stringify(t.inputSchema ?? {}).length) / 4);
      groups.set(t.group, g);
    }
    const hiddenGroups = new Set<string>();
    if (this.reveals) {
      for (const [name, g] of groups) if (g.count > HIDE_OVER || onDemand) hiddenGroups.add(name);
      const listed = () => [...groups].filter(([n]) => !hiddenGroups.has(n));
      const total = (key: "count" | "tokens") => listed().reduce((n, [, g]) => n + g[key], 0);
      // Ungrouped tools (not an app's) always list, and count toward neither limit.
      for (const [name] of listed().sort(([, a], [, b]) => b.tokens - a.tokens)) {
        if (total("count") <= LISTED_MAX && total("tokens") <= LISTED_TOKENS_MAX) break;
        hiddenGroups.add(name);
      }
    }
    this.externalCache = all.map((t) => ({ ...t, hidden: !!t.searchOnly || (!!t.group && hiddenGroups.has(t.group)) }));
    return this.externalCache;
  }

  /**
   * What a session was told it lists, to tell when that changes: the external tools, and find_tools/run_tool
   * while they're offered. Connecting an app whose tools are all behind find_tools (Composio) changes only
   * the latter; OpenCode keeps its list until told, so it never saw find_tools (2026-11-15).
   */
  listedNames(chatId: string): string {
    const { tools, anyHidden } = this.offeredExternal(chatId);
    return [...tools.map((t) => t.name), ...(anyHidden ? ["find_tools", "run_tool"] : [])].join("\n");
  }

  /** The external tools a chat (or, with chatId "", the catalog) is offered. */
  private offeredExternal(chatId: string) {
    const all = this.external();
    const searchable = this.sources.some((s) => (s.searchable?.() ?? []).length > 0);
    if (!searchable && !all.some((t) => t.hidden)) return { tools: all, anyHidden: false };
    const shown = chatId ? this.reveals!.revealed(chatId) : this.reveals!.revealedAnywhere();
    return { tools: all.filter((t) => !t.hidden || shown.has(t.name)), anyHidden: true };
  }

  /**
   * Everything the catalog connection (OpenCode's one connection for every chat) can list, except `only`: a
   * friend session's turn switches these off, so its model sees only its own tools (friends.md).
   */
  catalogExcept(only: readonly string[]): string[] {
    const names = [...this.tools.map((t) => t.name), ...this.revealTools().map((t) => t.name), ...this.external().map((t) => t.name)];
    return [...new Set(names)].filter((n) => !only.includes(n));
  }

  /** The names of a big app's tools this chat lists right now (revealed there). */
  revealedIn(chatId: string): string[] {
    return this.offeredExternal(chatId)
      .tools.filter((t) => t.hidden)
      .map((t) => t.name);
  }

  /**
   * The tools an engine with one MCP connection for every chat lists but this chat hasn't revealed: its turn
   * switches them off (OpenCode's per-prompt tools map).
   */
  /** Our own tools a connection limited to `krewbotTools` doesn't list (for an engine that switches tools off per run). */
  notIn(krewbotTools: ReadonlySet<string>): string[] {
    return this.tools.map((t) => t.name).filter((n) => !krewbotTools.has(n));
  }

  hiddenFor(chatId: string): string[] {
    // A background pass's own tools (passOnly) are switched off everywhere else; that pass lets its own through.
    const passOnly = this.tools.filter((t) => t.passOnly).map((t) => t.name);
    if (!this.reveals) return passOnly;
    const mine = this.reveals.revealed(chatId);
    const anywhere = this.reveals.revealedAnywhere();
    return [
      ...this.external()
        .filter((t) => t.hidden && anywhere.has(t.name) && !mine.has(t.name))
        .map((t) => t.name),
      ...passOnly,
    ];
  }

  /** Tools from elsewhere (connectors), listed and called through this endpoint too. */
  addSource(source: ExternalToolSource): void {
    this.sources.push(source);
    this.externalCache = undefined;
    source.onChange?.(() => {
      this.externalCache = undefined;
      this.notifyChanged();
    });
  }

  async handle(req: Request): Promise<Response> {
    const token = (req.headers.get("authorization") ?? "").replace(/^Bearer\s+/i, "");
    const ctx = this.tokens.get(token);
    if (!ctx) return new Response("forbidden", { status: 403 });

    const sessionId = req.headers.get("mcp-session-id");
    if (sessionId) {
      const sess = this.sessions.get(sessionId);
      // Unknown (ended with its turn, or from before a restart): the client starts a new one (MCP spec).
      if (!sess) return new Response("session not found", { status: 404 });
      if (sess.token === token) return sess.transport.handleRequest(req);
      // Another valid token on this session: OpenCode's bridge sends a call with its turn's token on the
      // catalog's session. Served on its own, as that caller.
      const headers = new Headers(req.headers);
      headers.delete("mcp-session-id");
      req = new Request(req, { headers });
    }

    const body: unknown = req.method === "POST" ? await req.json().catch(() => undefined) : undefined;
    if (body !== undefined && isInitializeRequest(body)) {
      const server = this.server(ctx);
      const transport = new WebStandardStreamableHTTPServerTransport({
        sessionIdGenerator: () => randomToken(),
        enableJsonResponse: true,
        onsessioninitialized: (id) => {
          this.sessions.set(id, {
            token,
            server,
            transport,
            sent: this.listedNames(ctx.chatId),
          });
          // A long-lived token (the catalog) reconnects over the engine's life: keep its newest few sessions.
          const mine = [...this.sessions].filter(([, s]) => s.token === token);
          for (const [old, s] of mine.slice(0, Math.max(0, mine.length - SESSIONS_PER_TOKEN))) {
            this.sessions.delete(old);
            void s.transport.close().catch(() => {});
          }
        },
        onsessionclosed: (id) => void this.sessions.delete(id),
      });
      await server.connect(transport);
      return transport.handleRequest(req, { parsedBody: body });
    }

    const server = this.server(ctx);
    const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    await server.connect(transport);
    try {
      return await transport.handleRequest(req, body === undefined ? undefined : { parsedBody: body });
    } finally {
      // Stateless: the response is complete (JSON mode), so the per-request server can go.
      void server.close();
    }
  }

  /** An MCP server for one caller; what it lists is worked out on each request (reveals change it). */
  private server(ctx: McpCallContext): Server {
    const server = new Server({ name: "krewbot", version: VERSION }, { capabilities: { tools: { listChanged: true } } });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      // A friend session (friends.md) lists only its own tools: none from apps, no find_tools.
      const only = ctx.only;
      const tools = this.tools.filter(
        (t) =>
          (t.available?.() ?? true) &&
          (!only || only.includes(t.name)) &&
          (!ctx.krewbotTools || ctx.krewbotTools.has(t.name)) &&
          // The catalog connection (chatId "") lists a pass's tools too: every other turn switches them off (hiddenFor).
          (!t.passOnly || !ctx.chatId || passGrants(ctx, t.name)),
      );
      const { tools: external, anyHidden } = only ? { tools: [], anyHidden: false } : this.offeredExternal(ctx.chatId);
      const ours = anyHidden ? [...tools, ...this.revealTools()] : tools;
      return {
        tools: [
          ...ours.map((t) => ({
            name: t.name,
            title: t.title,
            description: t.description,
            inputSchema: z.toJSONSchema(z.object(t.input)) as { type: "object" },
            annotations: { readOnlyHint: t.readOnly ?? false },
          })),
          ...external.map((t) => ({
            name: t.name,
            ...(t.title ? { title: t.title } : {}),
            description: t.description,
            inputSchema: t.inputSchema as { type: "object" },
            annotations: { readOnlyHint: t.readOnly },
          })),
        ],
      };
    });
    server.setRequestHandler(CallToolRequestSchema, async (request) => {
      const { name, arguments: tagged = {} } = request.params;
      // A worker's call: it acts for the worker's chat, which must be one of this token's chat.
      const { [WORKER_ARG]: worker, ...args } = tagged;
      const result = (r: ToolResult) => ({
        content: [
          { type: "text" as const, text: r.text },
          ...(r.image ? [{ type: "image" as const, data: r.image.data, mimeType: r.image.mimeType }] : []),
        ],
        isError: r.isError ?? false,
      });
      if (!ctx.chatId) return result({ text: "Error: KrewBot tools can only be used during a chat turn", isError: true });
      // A friend's session (ctx.only): its own tools only, and never for a worker.
      if (ctx.only && (!ctx.only.includes(name) || worker !== undefined)) return result({ text: `Unknown tool ${name}`, isError: true });
      if (worker !== undefined && (typeof worker !== "string" || this.parentOf?.(worker) !== ctx.chatId))
        return result({ text: "Error: that worker isn't this chat's", isError: true });
      const base = worker === undefined ? ctx : { ...ctx, chatId: worker };
      const callCtx = base.ownerTurn === undefined && this.ownerTurnOf ? { ...base, ownerTurn: this.ownerTurnOf(base.chatId) } : base;
      try {
        if (ctx.krewbotTools && this.tools.some((t) => t.name === name) && !ctx.krewbotTools.has(name))
          return result({ text: `${name} isn't available in this background run.`, isError: true });
        if (this.tools.some((t) => t.name === name && t.passOnly) && !passGrants(ctx, name))
          return result({ text: `Unknown tool ${name}`, isError: true });
        const tool = [...this.tools.filter((t) => t.available?.() ?? true), ...this.revealTools()].find((t) => t.name === name);
        if (tool) {
          const parsed = z.object(tool.input).safeParse(args);
          if (!parsed.success) return result({ text: `Invalid arguments for ${name}: ${z.prettifyError(parsed.error)}`, isError: true });
          const r = await tool.handler(callCtx, parsed.data);
          if (tool.untrusted) this.readUntrusted?.(callCtx.chatId);
          return result(r);
        }
        return result(await this.callExternal(callCtx, name, args));
      } catch (err) {
        log.warn("tool failed", { tool: name, error: String(err) });
        return result({ text: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true });
      }
    });
    return server;
  }

  /** A connector's or app's tool, through its own source (which asks for approval where it must). */
  private async callExternal(ctx: McpCallContext, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const ext = this.external().find((t) => t.name === name);
    if (!ext) return { text: `Unknown tool ${name}`, isError: true };
    // Using a tool keeps it revealed in this chat; calling one by name reveals it there too.
    if (ext.hidden && this.reveals) {
      if (this.reveals.revealed(ctx.chatId).has(name)) this.reveals.used(ctx.chatId, name);
      else this.reveals.reveal(ctx.chatId, [name]);
      for (const used of this.scheduleRuns.get(ctx.chatId)?.values() ?? []) used.add(name);
    }
    return ext.source.call(ctx, name, args);
  }

  /** find_tools and run_tool: offered while some app keeps tools behind find_tools. */
  private revealTools(): McpTool<any>[] {
    return [
      defineTool({
        name: "find_tools",
        title: "Find tools",
        description: `Some connected apps have too many tools to list${this.searchableApps()}. Search them by what you want to do (e.g. "create a GitHub issue", "slack send message"). The matching tools are added to this chat: call them by name from your next step or turn, or right away with run_tool.`,
        input: { query: z.string().min(2).max(200).describe("What you want to do, in a few words, with the app's name if you know it") },
        readOnly: true,
        handler: async (ctx, { query }) => {
          // Sources that search elsewhere (Composio) add what they find first.
          const notes = (await Promise.all(this.sources.map((s) => s.search?.(query).catch(() => undefined)))).filter(Boolean);
          const found = this.findTools(ctx, query);
          return notes.length ? { ...found, text: `${found.text}\n${notes.join("\n")}` } : found;
        },
      }),
      defineTool({
        name: "run_tool",
        title: "Run a found tool",
        description:
          "Runs a tool that find_tools found, by its exact name, with its input. Use it when the tool isn't in your list yet. The same approvals apply as calling it directly.",
        input: {
          name: z.string().min(1).max(64),
          input: z.record(z.string(), z.unknown()).default({}).describe("The tool's input, as its schema from find_tools says"),
        },
        handler: (ctx, { name, input }) => {
          const ext = this.external().find((t) => t.name === name);
          if (!ext) return { text: `There's no tool named ${name}. Use find_tools to search.`, isError: true };
          return this.callExternal(ctx, name, input);
        },
      }),
    ];
  }

  private searchableApps(): string {
    const big = new Set(
      this.external()
        .filter((t) => t.hidden && t.group)
        .map((t) => (t.title ?? "").split(":")[0]!)
        .filter(Boolean),
    );
    for (const s of this.sources) for (const a of s.searchable?.() ?? []) big.add(a);
    return big.size ? ` (${[...big].slice(0, 12).join(", ")})` : "";
  }

  private findTools(ctx: McpCallContext, query: string): ToolResult {
    const hidden = this.external().filter((t) => t.hidden);
    const words = query
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 1 && !STOP_WORDS.has(w));
    const scored = hidden
      .map((t) => {
        const name = t.name.toLowerCase().replace(/[^a-z0-9]+/g, " ");
        const text = `${(t.title ?? "").toLowerCase()} ${t.description.toLowerCase()}`;
        let score = 0;
        for (const w of words) {
          const stem = w.length > 4 ? w.replace(/(es|s|ing|ed)$/, "") : w;
          if (name.includes(stem)) score += 3;
          else if (text.includes(stem)) score += 1;
        }
        return { t, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.t.name.localeCompare(b.t.name))
      .slice(0, FOUND_MAX);
    if (!scored.length) return { text: `No tools match "${query}". Try other words, or the app's name.` };
    const added = this.reveals!.reveal(
      ctx.chatId,
      scored.map((x) => x.t.name),
    );
    const lines = scored.map(({ t }) => {
      const schema = JSON.stringify(t.inputSchema);
      return `- ${t.name}${t.readOnly ? " (read-only)" : ""}: ${t.description.slice(0, 300)}\n  input: ${schema.length > 1500 ? `${schema.slice(0, 1500)}…` : schema}`;
    });
    return {
      text: `${scored.length} tool${scored.length === 1 ? "" : "s"} found${added.length ? ` (${added.length} new in this chat)` : ""}. Call them by name from your next step or turn, or now with run_tool:\n${lines.join("\n")}`,
    };
  }
}
