import { runToolCall } from "./run-tool-call.ts";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, isInitializeRequest, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { type ZodRawShape, z } from "zod";
import { randomToken } from "../core/ids.ts";
import { logger } from "../core/log.ts";
import type { MacAccessKind } from "../protocol/models.ts";
import { classify } from "../apps/classify.ts";
import type { Reveals } from "./reveals.ts";
import { WORKER_ARG } from "./worker-arg.ts";
import { VERSION } from "../core/version.ts";
import { bareTool } from "../permissions/guard.ts";
import { fitResult } from "./fit-result.ts";
import { argNamesProblem } from "../runtime/tool-args.ts";
import { WaitError } from "../core/wait-error.ts";
import { callIdentity, type Wait } from "../turns/repeats.ts";

/** A wait mark its run never took (the engine gave up on the call) is dropped after this. */
const WAIT_MARK_MS = 10 * 60_000;

const log = logger("mcp");
export const MCP_PATH = "/mcp";

/** Who is calling: the chat whose turn opened this MCP connection. */
export interface McpCallContext {
  desktopSignal?: AbortSignal;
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
  /** A hidden background pass (the Feed's news pass, a check-in, …): nothing it does messages the person. */
  background?: boolean;
  /** A chat turn on the stable context (settings.json model.stableContext): the same tool list for the whole chat. */
  stable?: boolean;
  /** A read made for search_everywhere: it asks nothing (no card, no permission prompt) and says what it would need. */
  quiet?: boolean;
}

/** A mail or text the assistant sent for the person: the chat follows it for replies. */
export type SentHook = (
  ctx: McpCallContext,
  sent:
    | { kind: "mail"; account: string; thread: string; people: string[]; about: string; expects: boolean }
    | { kind: "text"; to?: string; chat?: string; about: string; expects: boolean },
) => void | Promise<void>;

/** Asked of every send: whether an answer is expected. */
export const EXPECTS_ANSWER =
  "true if you expect an answer (a question, a request, a plan waiting on them); false for a thank-you or a plain notice. Either way their reply comes back to this chat; when true, tell the person you'll let them know.";

export interface ToolResult {
  text: string;
  isError?: boolean;
  /** A picture for the agent (e.g. a browser screenshot). */
  image?: { data: string; mimeType: string };
  /** Native MCP batches can return more than one screenshot. */
  images?: Array<{ data: string; mimeType: string }>;
  /** A Mac tool that didn't run because macOS hasn't granted this yet (a MacAccessKind; design §13). */
  needs?: MacAccessKind;
  /** A search that found nothing: the reply names the other places the user's things can be in (McpTool.place). */
  empty?: boolean;
  /**
   * Not the model's failure but something to wait on (turns/repeats.ts Wait): a card the user hasn't answered, the
   * time its words name (ms), or "in a moment".
   */
  wait?: Wait;
}

/** A tool's input that doesn't parse: what's wrong, naming unknown and missing arguments and the ones it takes. */
export function invalidArgs(name: string, input: ZodRawShape, args: unknown, error: z.ZodError): string {
  const about: Record<string, string> = {};
  const required: string[] = [];
  for (const [k, v] of Object.entries(input) as Array<[string, z.ZodType]>) {
    if (!v.safeParse(undefined).success) required.push(k);
    if (v.description) about[k] = v.description;
  }
  const names = argNamesProblem(name, args, { known: Object.keys(input), required, about });
  return names ?? `Invalid arguments for ${name}: ${z.prettifyError(error)}`;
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
  /**
   * A look's way on: the tools that act on what it shows (mac_calendar_events: update, delete). When a model that lists
   * only the core makes the look again and again, it's told the ones not on its list as run_tool calls (Repeats' wayOut).
   * Not for a look made again on purpose, to wait (a search for a code that's on its way, a job's progress).
   */
  wayOn?: readonly string[];
  /** An alpha feature's tool: false while that alpha is off (find_tools doesn't find it then). */
  alpha?: () => boolean;
  /**
   * One of KrewBot's core tools (chat, memory, web, browser, mail, calendar, notes, reminders): listed in every chat
   * even while only the core is (useCoreOnly, a small context); the others then wait behind find_tools.
   */
  core?: boolean;
  /**
   * What find_tools matches as this tool's name, in place of its name and title: `track` is the To-do list, and a
   * search for tracking a price or a parcel shouldn't rank it first.
   */
  findAs?: string;
  /**
   * A core tool with nothing to act on right now (no mail account for mail_*): while only the core is listed it
   * waits behind find_tools with the rest, so a small model isn't drawn to it. Listed when absent.
   */
  inUse?: () => boolean;
  /**
   * It looks in a place the user's things can be in (mail, messages, notes…): what to call there, or undefined while
   * that isn't connected. An empty search in another place names it.
   */
  place?: (ctx: McpCallContext) => string | undefined | Promise<string | undefined>;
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
  /** Only this person's ("" is the owner): in no one else's turns (an MCP server on their Mac). Absent: everyone's. */
  account?: string;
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

// A named Cua tool can have a large schema. Avoid crowding the model's context
// with unrelated browser and desktop tools when it already knows the name.
function exactCuaMatch<T extends { name: string }>(tools: T[], query: string): T[] {
  const name = bareTool(query.trim().toLowerCase());
  const exact = name.startsWith("cua_") && tools.find((t) => t.name === name);
  return exact ? [exact] : tools;
}

/** Words that mean the same to find_tools on the stable context (a query's word finds a tool by any of them). */
const SYNONYMS = [
  "delete remove cancel erase forget drop discard trash",
  "change edit update modify move reschedule rename",
  "text imessage sms message",
  "vps server cloud migrate transfer hosting host",
  "password secret credential token vault key",
  "restart reboot reload",
  "reminder remind todo",
  "screenshot capture",
  "copy paste clipboard",
  "setting preference config configure option",
  "stop kill halt abort",
  "storage disk quota usage resource",
  "attachment upload photo image picture",
  "login signin sign",
  "draft compose",
  "schedule recurring daily weekly",
  "worker background",
  "find search look lookup",
  "list show",
].map((s) => s.split(" "));

/** On the stable context: what to do before an unusable tool works (it's listed all the same, so the list never changes). */
function unusable(name: string): string {
  if (name.startsWith("mac_") || name === "browser_import_cookies")
    return `${name} needs the KrewBot app on a Mac paired with you: pair a Mac first (offer_setup tells the user how).`;
  if (name.startsWith("mail_") || name.startsWith("calendar_"))
    return `${name} needs a mail or calendar account connected, with this use allowed in Settings → Connections: connect it first (offer_setup).`;
  if (name.startsWith("friend")) return `${name} needs Friends turned on: tell the user it's off.`;
  return `${name} isn't available right now.`;
}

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
  /** Where a result too long for one reply is kept in full (the workspace's .tool-results; the Library skips it). */
  resultsDir?: string;
  /** When things happen (AppOptions.clock): the time in the file name of a result kept whole. */
  now?: () => number;
  private tools: McpTool<any>[] = [];
  private tokens = new Map<string, McpCallContext>();
  private sources: ExternalToolSource[] = [];
  private reveals?: Reveals;
  /** A worker chat's parent chat, for calls the engine says a worker made. */
  private parentOf?: (chatId: string) => string | undefined;
  private askerOf?: (chatId: string) => string;
  private ownerTurnOf?: (chatId: string) => boolean;
  private readUntrusted?: (chatId: string) => void;
  /** Each scheduled run has its own worker chat. */
  private scheduleRuns = new Map<string, Set<string>>();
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
  /** Only our core tools are listed; the rest wait behind find_tools (a small context, models.ts SMALL_CONTEXT). */
  private coreOnly?: () => boolean;
  private notifyTimer?: ReturnType<typeof setTimeout>;
  /**
   * The stable context (settings.json model.stableContext): `on` while new chats get it; `core`, our tools such a chat
   * lists (undefined: all), the rest found with find_tools and run with run_tool; `howTo`, what a tool's description
   * adds there (the instructions leave it out).
   */
  private stable?: { on(): boolean; core(): ReadonlySet<string> | undefined; howTo(name: string): string | undefined };
  /** The stable context: each chat's last find_tools search, until its next call (logged together). */
  private lastFound = new Map<string, { query: string; found: string[] }>();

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

  /**
   * One of our tools run from another (search_everywhere): only one this call could make itself (offered, allowed in
   * this run), asking nothing, and its content marks the chat as having read untrusted data, as a direct call does.
   * Undefined when it can't be called here.
   */
  async runOwn(ctx: McpCallContext, name: string, args: Record<string, unknown>): Promise<ToolResult | undefined> {
    const tool = this.tools.find((t) => t.name === name && (t.available?.() ?? true));
    if (!tool || tool.passOnly || (ctx.only && !ctx.only.includes(name)) || (ctx.krewbotTools && !ctx.krewbotTools.has(name))) return;
    const parsed = z.object(tool.input).safeParse(args);
    if (!parsed.success) return { text: invalidArgs(name, tool.input, args, parsed.error), isError: true };
    const held = await this.hold?.(ctx, name);
    if (held) return { text: held, isError: true };
    const r = await tool.handler({ ...ctx, quiet: true }, parsed.data);
    if (tool.untrusted && !r.isError) this.readUntrusted?.(ctx.chatId);
    return r;
  }

  /** Where else a tool says its kind of data is: its `place` (connected apps there end in "(find_tools)"). */
  async placeOf(ctx: McpCallContext, name: string): Promise<string | undefined> {
    return this.tools.find((t) => t.name === name)?.place?.(ctx);
  }

  /** Our tools the agent is offered right now (the user can deny every use of some). */
  offeredNames(): string[] {
    return this.tools.filter((t) => t.available?.() ?? true).map((t) => t.name);
  }

  /** A tool's title (ours, or a connector's "Linear: List issues"), for showing it to the user. */
  title(name: string): string | undefined {
    const ours = this.tools.find((t) => t.name === name);
    if (ours) return ours.title;
    return (this.external().find((t) => t.name === name) ?? this.revealTools().find((t) => t.name === name))?.title;
  }

  /**
   * Whether a call of a tool changes something outside the chat (ours unless read-only, an app's unless a read).
   * Driving a browser isn't: its own card shows it live, and a click that matters waits for an approval.
   */
  changes(name: string): boolean {
    const ours = this.tools.find((t) => t.name === name);
    if (ours) return !ours.readOnly && !name.startsWith("browser_");
    const ext = this.external().find((t) => t.name === name);
    return ext ? classify(name, { readOnly: ext.readOnly }) !== "read" : false;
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

  /** The chat or background run a live token belongs to. */
  chatOf(token: string): string | undefined {
    return this.tokens.get(token)?.chatId;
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

  /** Track hidden tools now. Save them only if the scheduler accepts the result. */
  scheduleRunStarted(scheduleId: string, chatId: string): (() => void) | undefined {
    if (!this.reveals) return;
    const used = new Set<string>();
    this.scheduleRuns.set(chatId, used);
    const known = new Set(
      this.external()
        .filter((t) => t.hidden)
        .map((t) => t.name),
    );
    const tools = this.reveals.scheduleTools(scheduleId).filter((t) => known.has(t));
    if (tools.length) this.reveals.reveal(chatId, tools);
    return () => this.reveals?.rememberForSchedule(scheduleId, [...used]);
  }

  scheduleRunEnded(chatId: string): void {
    this.scheduleRuns.delete(chatId);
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

  /** Whose turn a chat's is, for tools that are one person's. */
  useAskers(askerOf: (chatId: string) => string): void {
    this.askerOf = askerOf;
  }
  useWorkers(parentOf: (chatId: string) => string | undefined): void {
    this.parentOf = parentOf;
  }

  /** Every app goes behind find_tools while this says so (its description names them; a found tool stays listed). */
  useAppsOnDemand(on: () => boolean): void {
    this.appsOnDemand = on;
  }

  useStable(stable: NonNullable<McpEndpoint["stable"]>): void {
    this.stable = stable;
  }

  /** The stable context was turned on or off: every connection lists again (the catalog lists more while it's on). */
  relist(): void {
    for (const sess of this.sessions.values()) void sess.server.sendToolListChanged().catch(() => {});
  }

  /** The stable context's core of our tools; undefined: all of them are listed. */
  stableCore(): ReadonlySet<string> | undefined {
    return this.stable?.core();
  }

  /** Our tools a chat on the stable context lists: the core (or all), never a pass's own, nor an alpha's while it's off. */
  private stableTools(): McpTool<any>[] {
    const core = this.stable?.core();
    return this.tools.filter((t) => !t.passOnly && (t.alpha?.() ?? true) && (!core || core.has(t.name)));
  }

  /** A tool's description, with its how-to on the stable context. */
  private described(t: { name: string; description: string }, stable?: boolean): string {
    return stable ? this.asRunTool(this.withHowTo(t)) : t.description;
  }

  /** A tool's description with its how-to, as written. */
  private withHowTo(t: { name: string; description: string }): string {
    const howTo = this.stable?.howTo(t.name);
    return howTo ? `${t.description}\n\n${howTo}` : t.description;
  }

  /** A listed look's way on (wayOn) that isn't on the core list and can be used here; none on a cloud list. */
  wayOut(name: string): string[] {
    const t = this.stable?.core() ? this.stableTools().find((x) => x.name === name) : undefined;
    const unlisted = new Set(this.unlisted());
    return (t?.wayOn ?? []).filter((n) => unlisted.has(n));
  }

  /**
   * Our tools that text can name as a run_tool call while only the core is listed: usable here, not on the core. A
   * model the person runs on llama-server can't call a name that isn't listed (its grammar allows only listed names):
   * named bare, it came out as the listed tool nearest to it, again and again.
   */
  private unlisted(): string[] {
    const core = this.stable?.core();
    if (!core) return [];
    return this.tools
      .filter((t) => !core.has(t.name) && !t.passOnly && (t.alpha?.() ?? true) && (t.available?.() ?? true))
      .map((t) => t.name);
  }

  /**
   * Text on a core list with every tool of ours named in it that isn't listed (and can be used here) written as the
   * run_tool call that runs it, from the list itself so the two can't drift. Without a core (a cloud model) it's as
   * written. It changes only when the list or what can be used does.
   */
  asRunTool(text: string): string {
    const re = this.unlistedPattern();
    return re ? text.replace(re, (name) => runToolCall(name)) : text;
  }

  /**
   * The unlisted names as they appear in text: snake_case ones anywhere as a word; a plain word (track) only as a name,
   * in brackets or backticks, not the English word.
   */
  private unlistedPattern(): RegExp | undefined {
    const names = this.unlisted().sort((a, b) => b.length - a.length);
    if (!names.length) return undefined;
    const key = names.join(",");
    if (this.pattern?.key === key) return this.pattern.re;
    const snake = names.filter((n) => n.includes("_"));
    const plain = names.filter((n) => !n.includes("_"));
    const parts = [
      ...(snake.length ? [`(?<![\\w."])(?:${snake.join("|")})(?![\\w"])`] : []),
      ...(plain.length ? [`(?<=[(\`])(?:${plain.join("|")})(?=[)\`])`] : []),
    ];
    const re = new RegExp(parts.join("|"), "g");
    this.pattern = { key, re };
    return re;
  }
  private pattern?: { key: string; re: RegExp };

  /** On the stable context, OpenCode's turns: the descriptions its listed tools get in place of the catalog's. */
  stableDescriptions(): Record<string, string> {
    return Object.fromEntries([...this.stableTools(), ...this.revealTools(true)].map((t) => [t.name, this.described(t, true)]));
  }

  /** While this says so, chats list only our core tools (and the ones found there); find_tools finds the rest. */
  useCoreOnly(on: () => boolean): void {
    this.coreOnly = on;
  }

  /** Only the core is listed now, in chats off the stable context (which has its own core): a small context. */
  private coreOnlyNow(): boolean {
    return !!this.reveals && (this.coreOnly?.() ?? false);
  }

  /** Our tools behind find_tools right now: all but the core while only the core is listed. */
  private onDemandOwn(): McpTool<any>[] {
    if (!this.coreOnlyNow()) return [];
    return this.tools.filter((t) => !(t.core && (t.inUse?.() ?? true)) && !t.passOnly && (t.available?.() ?? true));
  }

  /** Our tools' list changed (an account added or removed: core tools that wait without one): sessions are told. */
  toolsChanged(): void {
    this.notifyChanged();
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
        const now = this.listedNames(ctx.chatId, ctx.stable);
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
  /** With a chat, those of the person whose turn it is; without one, everyone's. */
  private external(chatId = ""): Array<ExternalTool & { source: ExternalToolSource; hidden: boolean }> {
    const all = this.everyExternal();
    if (!chatId || !all.some((t) => t.account !== undefined)) return all;
    const asker = this.askerOf?.(chatId);
    return all.filter((t) => t.account === undefined || t.account === asker);
  }

  private everyExternal(): Array<ExternalTool & { source: ExternalToolSource; hidden: boolean }> {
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
  listedNames(chatId: string, stable?: boolean): string {
    if (stable) return [...this.stableTools().map((t) => t.name), "find_tools", "run_tool"].join("\n");
    const { tools, anyHidden } = this.offeredExternal(chatId);
    const own = this.onDemandOwn();
    // The catalog (chatId "") lists all of ours behind find_tools too; a chat, those it found.
    const shown = own.length && chatId ? this.reveals!.revealed(chatId) : undefined;
    return [
      // While only the core is listed, a core tool can come and go (inUse): our listed ones count too.
      ...(own.length ? this.tools.filter((t) => !own.includes(t) && !t.passOnly && (t.available?.() ?? true)).map((t) => t.name) : []),
      ...own.filter((t) => !shown || shown.has(t.name)).map((t) => t.name),
      ...tools.map((t) => t.name),
      ...(anyHidden || own.length ? ["find_tools", "run_tool"] : []),
    ].join("\n");
  }

  /** The external tools a chat (or, with chatId "", the catalog) is offered. */
  private offeredExternal(chatId: string) {
    const all = this.external(chatId);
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

  hiddenFor(chatId: string, stable?: boolean): string[] {
    // A background pass's own tools (passOnly) are switched off everywhere else; that pass lets its own through.
    const passOnly = this.tools.filter((t) => t.passOnly).map((t) => t.name);
    // The stable context: only its fixed list; every app and the rest of ours through find_tools.
    if (stable) {
      const listed = new Set(this.stableTools().map((t) => t.name));
      return [...this.tools.filter((t) => !listed.has(t.name)).map((t) => t.name), ...this.external().map((t) => t.name)];
    }
    // While it's on, the catalog lists what such chats do: the other chats switch off what they wouldn't list.
    const stableExtra = this.stable?.on()
      ? [
          ...this.tools.filter((t) => !(t.available?.() ?? true)).map((t) => t.name),
          ...(this.offeredExternal(chatId).anyHidden || this.coreOnlyNow() ? [] : ["find_tools", "run_tool"]),
        ]
      : [];
    // Someone else's (on their Mac): the catalog lists everyone's.
    const mineToUse = new Set(this.external(chatId));
    const others = this.external().flatMap((t) => (mineToUse.has(t) ? [] : [t.name]));
    if (!this.reveals) return [...passOnly, ...stableExtra, ...others];
    const mine = this.reveals.revealed(chatId);
    const anywhere = this.reveals.revealedAnywhere();
    return [
      ...this.external()
        .filter((t) => t.hidden && anywhere.has(t.name) && !mine.has(t.name))
        .map((t) => t.name),
      // Ours behind find_tools: the catalog lists them all, so a chat switches off those it hasn't found.
      ...this.onDemandOwn()
        .filter((t) => !mine.has(t.name))
        .map((t) => t.name),
      ...passOnly,
      ...stableExtra,
      ...others,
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
            sent: this.listedNames(ctx.chatId, ctx.stable),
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
    const listing = (t: McpTool<any>, stable?: boolean) => ({
      name: t.name,
      title: t.title,
      description: this.described(t, stable),
      inputSchema: z.toJSONSchema(z.object(t.input)) as { type: "object" },
      annotations: { readOnlyHint: t.readOnly ?? false },
    });
    server.setRequestHandler(ListToolsRequestSchema, async () => {
      // A friend session (friends.md) lists only its own tools: none from apps, no find_tools.
      const only = ctx.only;
      // A chat on the stable context: its fixed list, whether or not each tool is usable yet (calling one says what to do).
      if (ctx.stable && !only && !ctx.krewbotTools)
        return { tools: [...this.stableTools(), ...this.revealTools(true)].map((t) => listing(t, true)) };
      // The catalog, while the stable context is on: everything such a chat may list (the others switch it off).
      const catalogStable = !ctx.chatId && !!this.stable?.on();
      const tools = this.tools.filter(
        (t) =>
          ((catalogStable && (t.alpha?.() ?? true)) || (t.available?.() ?? true)) &&
          (!only || only.includes(t.name)) &&
          (!ctx.krewbotTools || ctx.krewbotTools.has(t.name)) &&
          // The catalog connection (chatId "") lists a pass's tools too: every other turn switches them off (hiddenFor).
          (!t.passOnly || !ctx.chatId || passGrants(ctx, t.name)),
      );
      const { tools: external, anyHidden } = only ? { tools: [], anyHidden: false } : this.offeredExternal(ctx.chatId);
      // A small context lists only our core tools, and those found in this chat. The catalog (chatId "") lists them all:
      // each turn switches off what its chat doesn't list (hiddenFor), and a friend's turn keeps only its own.
      const waiting = only || ctx.krewbotTools || !ctx.chatId ? [] : this.onDemandOwn();
      const found = waiting.length ? this.reveals!.revealed(ctx.chatId) : undefined;
      const listed = found ? tools.filter((t) => !waiting.includes(t) || found.has(t.name)) : tools;
      // find_tools and run_tool: for apps' hidden tools, and ours behind them (the catalog: in any chat).
      const behind = waiting.length || (!ctx.chatId && !only && !ctx.krewbotTools && this.onDemandOwn().length);
      const ours = anyHidden || catalogStable || behind ? [...listed, ...this.revealTools()] : listed;
      return {
        tools: [
          ...ours.map((t) => listing(t)),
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
      let { name } = request.params;
      // A worker's call: it acts for the worker's chat, which must be one of this token's chat.
      const { [WORKER_ARG]: worker, ...given } = request.params.arguments ?? {};
      let args: Record<string, unknown> = given;
      // The stable context, or only the core listed (a small context): run_tool runs our own hidden tools as themselves,
      // so every check below sees that tool.
      const inner =
        (ctx.stable || this.coreOnlyNow()) && name === "run_tool" && typeof args.name === "string" ? bareTool(args.name) : undefined;
      const viaRun = !!inner && inner !== "run_tool" && inner !== "find_tools" && this.tools.some((t) => t.name === inner);
      const called = inner ?? name;
      if (viaRun) {
        name = inner!;
        args = args.input && typeof args.input === "object" && !Array.isArray(args.input) ? (args.input as Record<string, unknown>) : {};
      }
      let waitFor = ctx.chatId;
      // Marked by the call as the model made it (its name and arguments), for its run to find (tookWait).
      const asked = callIdentity(request.params.name, given);
      const result = (r: ToolResult) => {
        if (r.wait !== undefined && waitFor) {
          const key = `${waitFor} ${asked}`;
          this.waited.set(key, [
            ...(this.waited.get(key) ?? []).filter((m) => m.at > Date.now() - WAIT_MARK_MS),
            { wait: r.wait, at: Date.now() },
          ]);
        }
        return shown(r);
      };
      const shown = (r: ToolResult) => ({
        content: [
          { type: "text" as const, text: r.text },
          ...(r.images ?? []).map((image) => ({ type: "image" as const, ...image })),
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
      waitFor = callCtx.chatId;
      // The stable context: the call after a find_tools search, logged with it (a miss: none of what it found).
      const searched = ctx.stable ? this.lastFound.get(callCtx.chatId) : undefined;
      if (searched) {
        this.lastFound.delete(callCtx.chatId);
        log.info("find_tools next call", { query: searched.query, next: called, used: searched.found.includes(called) });
      }
      try {
        if (ctx.krewbotTools && this.tools.some((t) => t.name === name) && !ctx.krewbotTools.has(name))
          return result({ text: `${name} isn't available in this background run.`, isError: true });
        if (this.tools.some((t) => t.name === name && t.passOnly) && !passGrants(ctx, name))
          return result({ text: `Unknown tool ${name}`, isError: true });
        // A plain "connect it first" answer, not a failure (the app marks errors).
        if (ctx.stable && this.tools.some((t) => t.name === name && !(t.available?.() ?? true))) return result({ text: unusable(name) });
        const tool = [...this.tools.filter((t) => t.available?.() ?? true), ...this.revealTools(ctx.stable)].find((t) => t.name === name);
        if (tool) {
          const parsed = z.object(tool.input).safeParse(args);
          if (!parsed.success) {
            // Through run_tool the model has no schema in its list: it gets it back to try again.
            const schema = viaRun ? `\nIts input: ${JSON.stringify(z.toJSONSchema(z.object(tool.input)))}` : "";
            return result({ text: `${invalidArgs(name, tool.input, args, parsed.error)}${schema}`, isError: true });
          }
          // Called while it waits behind find_tools (by name, or through run_tool): listed in this chat from now on.
          if (this.reveals && !ctx.stable && this.onDemandOwn().includes(tool)) {
            if (this.reveals.revealed(callCtx.chatId).has(tool.name)) this.reveals.used(callCtx.chatId, tool.name);
            else this.reveals.reveal(callCtx.chatId, [tool.name]);
          }
          const held = await this.hold?.(callCtx, name);
          if (held) return result({ text: held, isError: true, wait: "card" });
          let r = await tool.handler(callCtx, parsed.data);
          if (tool.untrusted) this.readUntrusted?.(callCtx.chatId);
          if (r.empty) r = { ...r, text: r.text + (await this.otherPlaces(callCtx, tool)) };
          // Ours as apps' are (connectors): one too long comes cut, the whole of it kept for the file tools.
          // An app's through run_tool already did: cut again, its note would name a copy of the cut one.
          return result(name === "run_tool" ? r : { ...r, text: fitResult(r.text, name, this.resultsDir, this.now?.()) });
        }
        return result(await this.callExternal(callCtx, name, args));
      } catch (err) {
        log.warn("tool failed", { tool: name, error: String(err) });
        return result({
          text: `Error: ${err instanceof Error ? err.message : String(err)}`,
          isError: true,
          ...(err instanceof WaitError ? { wait: err.ms ?? "moment" } : {}),
        });
      }
    });
    return server;
  }

  /** Results marked to wait on (ToolResult.wait), by chat and call, not yet taken by its run. */
  private readonly waited = new Map<string, Array<{ wait: Wait; at: number }>>();

  /** What this call of the chat's is to wait on, if marked (left for tookWait). */
  waitOf(chatId: string, name: string, input: unknown): Wait | undefined {
    return this.waited.get(`${chatId} ${callIdentity(name, input)}`)?.find((m) => m.at > Date.now() - WAIT_MARK_MS)?.wait;
  }

  /** What this call of the chat's, finished, was to wait on (ToolResult.wait); taken once. Its name and input as the model gave them. */
  tookWait(chatId: string, name: string, input: unknown): Wait | undefined {
    const key = `${chatId} ${callIdentity(name, input)}`;
    const list = this.waited.get(key)?.filter((m) => m.at > Date.now() - WAIT_MARK_MS);
    const w = list?.shift();
    if (list?.length) this.waited.set(key, list);
    else this.waited.delete(key);
    return w?.wait;
  }

  /** After a search that found nothing: the other connected places it could be, those this run can call. */
  private async otherPlaces(ctx: McpCallContext, searched: McpTool<any>): Promise<string> {
    const open = this.tools.filter(
      (t) => t.place && t !== searched && (!ctx.only || ctx.only.includes(t.name)) && (!ctx.krewbotTools || ctx.krewbotTools.has(t.name)),
    );
    const places = await Promise.all(open.map(async (t) => t.place!(ctx)));
    const names = [...new Set(places.filter((p) => p !== undefined))];
    return names.length ? ` It could also be in: ${names.join(", ")}.` : "";
  }

  /** Why what this tool reads isn't given to the model now, ours or an app's (runtime/training.ts). */
  hold?: (ctx: McpCallContext, name: string) => Promise<string | undefined>;

  /** Why this run may not make this call to a connected app, whichever way it's called. */
  refuseApp?: (chatId: string, name: string, input: unknown) => string | undefined;

  /** A connector's or app's tool, through its own source (which asks for approval where it must). */
  private async callExternal(ctx: McpCallContext, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const ext = this.external(ctx.chatId).find((t) => t.name === name);
    if (!ext) return { text: `Unknown tool ${name}`, isError: true };
    const refused = this.refuseApp?.(ctx.chatId, name, args);
    if (refused) return { text: refused, isError: true };
    const held = await this.hold?.(ctx, name);
    if (held) return { text: held, isError: true, wait: "card" };
    // Using a tool keeps it revealed in this chat; calling one by name reveals it there too.
    // Not on the stable context: its list never changes.
    if (ext.hidden && this.reveals && !ctx.stable) {
      if (this.reveals.revealed(ctx.chatId).has(name)) this.reveals.used(ctx.chatId, name);
      else this.reveals.reveal(ctx.chatId, [name]);
      this.scheduleRuns.get(ctx.chatId)?.add(name);
    }
    return ext.source.call(ctx, name, args);
  }

  /**
   * find_tools and run_tool: offered while some app keeps tools behind find_tools, and always on the stable context
   * (`stable`: their descriptions there), where they reach our hidden tools too and nothing is added to the list.
   */
  private revealTools(stable?: boolean): McpTool<any>[] {
    const desktop = this.external().some((t) => t.name === "cua_get_window_state")
      ? " For Computer use on the Mac, search cua_get_window_state and cua_click."
      : "";
    return [
      defineTool({
        name: "find_tools",
        title: "Find tools",
        // The same whatever is connected: the stable list never changes (the apps are named in its results and notes).
        description: stable
          ? `Finds the tools that aren't listed: more of KrewBot's own and every connected app's. Search by what you want to do (e.g. "set a reminder on the Mac", "gmail fetch emails", "create a GitHub issue"); run what it finds with run_tool. If no listed tool fits exactly, call this first.`
          : `${this.onDemandOwn().length ? "Only your core tools are listed; the rest (schedules, tracking, spaces, settings, messages, workers' results, files, the manual and more) are found here, as are connected apps' tools" : "Some connected apps have too many tools to list"}${this.searchableApps()}. Search them by what you want to do (e.g. "create a GitHub issue", "slack send message"). The matching tools are added to this chat: call them by name from your next step or turn, or right away with run_tool.`,
        input: {
          query: z
            .string()
            .min(2)
            .max(200)
            .describe("What you want to do, in a few words, with the app's name if you know it." + desktop),
        },
        readOnly: true,
        handler: async (ctx, { query }) => {
          // Sources that search elsewhere (Composio) add what they find first.
          const notes = (await Promise.all(this.sources.map((s) => s.search?.(query).catch(() => undefined)))).filter(Boolean);
          const found = ctx.stable ? this.findStable(ctx, query) : this.findTools(ctx, query);
          return notes.length ? { ...found, text: `${found.text}\n${notes.join("\n")}` } : found;
        },
      }),
      defineTool({
        name: "run_tool",
        title: "Run a found tool",
        description: stable
          ? "Runs a tool that find_tools found, by its exact name, with its input. The same approvals apply as calling it directly."
          : "Runs a tool that find_tools found, by its exact name, with its input. Use it when the tool isn't in your list yet. The same approvals apply as calling it directly.",
        input: {
          name: z
            .string()
            .min(1)
            .max(64)
            .describe("Exact tool name." + desktop),
          input: z.record(z.string(), z.unknown()).default({}).describe("The tool's input, as its schema from find_tools says"),
        },
        handler: (ctx, { name, input }) => {
          const bare = bareTool(name);
          if (bare.startsWith("cua_") && !this.external().some((t) => t.name === name)) name = bare;
          const ext = this.external(ctx.chatId).find((t) => t.name === name);
          if (!ext) return { text: `There's no tool named ${name}. Use find_tools to search.`, isError: true };
          return this.callExternal(ctx, name, input);
        },
      }),
    ];
  }

  /**
   * Whether a tool by this name is one run_tool can run: one of ours (not a pass-only one, an alpha's only while it's
   * on) or a connected app's. A model that calls it by name when it isn't listed has the call run through run_tool
   * (runtime/unlisted-tools.ts), where every check of a direct call still applies.
   */
  hasTool(name: string): boolean {
    if (this.tools.some((t) => t.name === name && !t.passOnly && (t.alpha?.() ?? true))) return true;
    return this.external().some((t) => t.name === name);
  }

  /** One of KrewBot's own tools, not a connected app's. */
  isOwn(name: string): boolean {
    return this.tools.some((t) => t.name === name);
  }

  /** The connected apps' names (the stable context names them in find_tools' results and in a note when they change). */
  connectedApps(chatId: string): string[] {
    const apps = new Set(
      this.external(chatId)
        .map((t) => (t.title ?? t.group ?? "").split(":")[0]!.trim())
        .filter(Boolean),
    );
    for (const s of this.sources) for (const a of s.searchable?.() ?? []) apps.add(a);
    return [...apps].sort();
  }

  private searchableApps(): string {
    const big = new Set(
      this.external()
        .filter((t) => t.hidden && t.group && t.account === undefined)
        .map((t) => (t.title ?? "").split(":")[0]!)
        .filter(Boolean),
    );
    for (const s of this.sources) for (const a of s.searchable?.() ?? []) big.add(a);
    return big.size ? ` (${[...big].slice(0, 12).join(", ")})` : "";
  }

  /**
   * find_tools on the stable context: our tools not listed (an alpha's only while it's on) and every app's, KrewBot's first unless the query names an
   * app, matched with synonyms; full descriptions with how-tos and schemas. Nothing is added to the chat's list.
   */
  private findStable(ctx: McpCallContext, query: string): ToolResult {
    // While only a core is listed, its tools match too, marked as listed: a model that searched for one learns it has
    // it. With all of ours listed (a cloud model), they'd take the apps' places in the results.
    const core = !!this.stable?.core();
    const listed = new Set(this.stableTools().map((t) => t.name));
    const ours = this.tools
      .filter((t) => !t.passOnly && (core || !listed.has(t.name)) && (t.alpha?.() ?? true))
      .map((t) => ({
        name: t.name,
        title: t.title,
        description: this.described(t, true),
        readOnly: t.readOnly ?? false,
        inputSchema: z.toJSONSchema(z.object(t.input)),
        app: undefined as string | undefined,
        findAs: t.findAs,
        listed: listed.has(t.name),
      }));
    const apps = this.external(ctx.chatId).map((t) => ({ ...t, app: (t.title ?? t.group ?? "").split(":")[0]!.toLowerCase() }));
    const words = query
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 1 && !STOP_WORDS.has(w));
    const namedApp = apps.some((t) => t.app && words.some((w) => t.app!.includes(w) || (t.group ?? "").toLowerCase().includes(w)));
    const stem = (w: string) => (w.length > 4 ? w.replace(/(es|s|ing|ed)$/, "") : w);
    const alike = (w: string) => [stem(w), ...(SYNONYMS.find((g) => g.includes(w) || g.includes(stem(w))) ?? [])];
    const scored = exactCuaMatch([...ours, ...apps], query)
      .map((t) => {
        const name =
          "findAs" in t && t.findAs ? t.findAs : `${t.name.toLowerCase().replace(/[^a-z0-9]+/g, " ")} ${(t.title ?? "").toLowerCase()}`;
        const text = t.description.toLowerCase();
        let score = 0;
        for (const w of words) {
          const forms = alike(w);
          if (forms.some((f) => name.includes(f))) score += 3;
          else if (forms.some((f) => text.includes(f))) score += 1;
        }
        // KrewBot's own first, unless the query names an app.
        if (score > 0 && !t.app && !namedApp) score += 2;
        return { t, score };
      })
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score || a.t.name.localeCompare(b.t.name))
      .slice(0, FOUND_MAX);
    // What the model calls next says whether the search found it (the core is picked from these).
    const names = scored.map(({ t }) => t.name);
    log.info("find_tools searched", { query, found: names });
    if (ctx.chatId) this.lastFound.set(ctx.chatId, { query, found: names });
    const connected = this.connectedApps(ctx.chatId);
    const appsLine = connected.length ? `\nConnected apps: ${connected.join(", ")}.` : "\nNo apps are connected.";
    if (!scored.length) return { text: `No tools match "${query}". Try other words, or the app's name.${appsLine}` };
    const lines = scored.map(({ t }) =>
      "listed" in t && t.listed
        ? `- ${t.name}: already listed — call it directly.`
        : `- ${t.name}${t.readOnly ? " (read-only)" : ""}: ${t.description}\n  input: ${JSON.stringify(t.inputSchema)}`,
    );
    return { text: `${scored.length} tool${scored.length === 1 ? "" : "s"} found. Run one with run_tool:\n${lines.join("\n")}${appsLine}` };
  }

  private findTools(ctx: McpCallContext, query: string): ToolResult {
    const hidden = [
      ...this.onDemandOwn()
        .filter((t) => !ctx.krewbotTools || ctx.krewbotTools.has(t.name))
        .map((t) => ({
          name: t.name,
          title: t.title,
          description: t.description,
          inputSchema: z.toJSONSchema(z.object(t.input)),
          readOnly: t.readOnly ?? false,
          findAs: t.findAs,
        })),
      ...this.external(ctx.chatId).filter((t) => t.hidden),
    ];
    const words = query
      .toLowerCase()
      .split(/[^a-z0-9]+/)
      .filter((w) => w.length > 1 && !STOP_WORDS.has(w));
    const scored = exactCuaMatch(hidden, query)
      .map((t) => {
        const name = "findAs" in t && t.findAs ? t.findAs : t.name.toLowerCase().replace(/[^a-z0-9]+/g, " ");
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
