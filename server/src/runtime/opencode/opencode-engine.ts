import { readdirSync, mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { epochMs, freeLimitMessage, LIMIT_WAIT_MS, limitFromOpenCode, limitMessage, type OpenCodeError } from "../model-limit.ts";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { OpenCode, type OpenCodeClient, type OpenCodeEvent } from "@opencode/client";
import { randomToken, sha256Hex } from "../../core/ids.ts";
import { readInside, writeInside } from "../../core/no-links.ts";
import { logger } from "../../core/log.ts";
import { lowPriority } from "../../core/low-priority.ts";
import { bareTool, krewbotCall, type NeutralCall } from "../../permissions/guard.ts";
import { PROVIDERS, type ProviderId, type ProviderSpec } from "../providers.ts";
import { WORKER_ARG } from "../../mcp/worker-arg.ts";
import { DEFAULT_CONTEXT, SMALL_CONTEXT, localCompactionBuffer, localModelLimits } from "../local/models.ts";
import { unknownToolReason } from "../offered-tools.ts";
import { heldSink } from "../held-sink.ts";
import type { BackgroundResult, GuardDecision, ModelRuntime, StartedWorker, TurnOutcome, TurnRequest, TurnSink } from "../types.ts";
import { CONTEXT_CAP, GUARD_PLUGIN_SOURCE } from "./guard-plugin.ts";
import { endLeftovers, noteOpenCode } from "./leftover.ts";
import { argNamesProblem, OPENCODE_TOOL_ARGS } from "../tool-args.ts";
import { checkedSummary } from "../local/summary.ts";
import { correctionText, NO_PLAIN_RUNS } from "../claude/claude-engine.ts";
import { curlEnv, type PlainRun, type PlainRuns } from "../../vault/plain-run.ts";
import { WORKER_DESCRIPTION, WORKER_NOTE, WORKERS_HOW_TO, workerBrief } from "../../memory/instructions.ts";
import { disclaimed } from "../disclaim.ts";
import { memoryText, SUMMARY_NOTE } from "../stable-request.ts";

const log = logger("opencode");

/** KrewBot's subagent: every background task runs as it. */
const WORKER_AGENT = "worker";
/** The agents' own system prompt: a stand-in the plugin replaces with the turn's prompt (guard-plugin.ts). */
export const AGENT_SYSTEM = "KrewBot's instructions come with each request.";
/** How long a woken chat's first model request waits for OpenCode's event that says it woke (ms). */
const WAKE_EVENT_MS = 2_000;

/** Where OpenCode puts the calling session in an MCP tool call's `_meta`. */
const SESSION_META = "ai.opencode/sessionID";

/**
 * OpenCode's own tools the agent gets; every other one (subagents, `question`, which would wait on a terminal,
 * image generation, OpenCode's session and worktree tools) is kept from the model. KrewBot's MCP tools come on top.
 */
// No "websearch": OpenCode's has no search service set up and failed beside KrewBot's web_search, which the Feed's
// citations need anyway (2026-12-01). One search tool.
export const BUILTIN_TOOLS = ["read", "write", "edit", "patch", "glob", "grep", "shell", "webfetch", "skill", "todowrite"];
/** The stable context's: those the agent used in tests (the same on the Claude engine). */
export const STABLE_BUILTIN_TOOLS = ["read", "write", "edit", "grep", "shell", "webfetch", "skill"];
/** OpenCode's own tools on a small context (a Mac with little memory): files and memory are written with write
 *  and edit; no shell, no search or coding tools, no workers. */
export const CORE_BUILTIN_TOOLS = ["read", "write", "edit", "webfetch", "skill"];

/**
 * OpenCode's own permission prompts are off: our guard plugin is the single gate (design §9). Code Mode's
 * `execute` is denied: it runs JavaScript that calls tools and fetches URLs itself, out of the guard's sight.
 * The last matching rule wins.
 */
const PERMISSIONS = [
  { action: "*", resource: "*", effect: "allow" },
  ...["execute", "subagent", "question", "browser", "experimental_image_generate"].map((action) => ({
    action,
    resource: "*",
    effect: "deny",
  })),
  // Workers: KrewBot's own `worker` agent, the only subagent; the tool is offered only where workers are on.
  { action: "subagent", resource: WORKER_AGENT, effect: "allow" },
];

/**
 * The tools a request gets (the plugin's /context): OpenCode's own (`builtin`) and KrewBot's that it mustn't see
 * (`hidden`; OpenCode's catalog connection lists every chat's). A bare run (friends.md) gets none of OpenCode's
 * own tools and, through hiddenTools, only its own KrewBot tools.
 */
export function contextTools(
  req: Pick<TurnRequest, "bare" | "hiddenTools" | "live" | "stable" | "workersListed">,
  worker = false,
  coreOnly = false,
): { builtin: string[]; hidden: string[] } {
  // The stable context: a worker lists what its chat does (the guard refuses it a worker of its own).
  const builtin = req.stable ? STABLE_BUILTIN_TOOLS : BUILTIN_TOOLS;
  return {
    builtin: req.bare
      ? []
      : coreOnly && !req.stable
        ? CORE_BUILTIN_TOOLS
        : (req.stable || !worker) && (req.live?.workers || req.workersListed)
          ? [...builtin, "subagent"]
          : builtin,
    hidden: (req.hiddenTools ?? []).map((t) => `krewbot_${t.replace(/[^a-zA-Z0-9_-]/g, "_")}`),
  };
}

export interface OpenCodeEngineOptions {
  /**
   * The service refused a call of `chatId`'s for a picture in it (the guard plugin): KrewBot remembers it for the model
   * (`model`, when the call named it) and says so in the chat (runtime/pictures.ts).
   */
  imagesRefused?(chatId: string | undefined, model: string | undefined): void;
  /** The folder of the user's enabled skills (design §15; OpenCode's `skills`). */
  skillsPath?: string;
  enabledSkills?(): [string, string | undefined][];
  /** OpenCode's own state (sessions, cache, config dirs) lives here, not in the user's ~/.config. */
  stateDir: string;
  /** Folder for generated sandbox profiles. */
  runDir: string;
  /** The guard plugin's folder: the server's, which the agent can read but never write (security audit #8). */
  pluginDir: string;
  /**
   * OpenCode's global config folder (in place of `$XDG_CONFIG_HOME/opencode`, where it loads plugins and an
   * opencode.json from): the server's, empty, read-only to the agent like pluginDir. Every OpenCode gets it.
   */
  configDir: string;
  /** Where its processes are noted, for the next start to end one left over: the server's alone. Absent (tests): not noted. */
  notesDir?: string;
  /** The opencode binary; found next to the npm package when omitted. */
  executable?: string;
  /** The provider in Settings → Model (an API-key provider). */
  provider(): ProviderId | undefined;
  /** Fast model for OpenCode's own small tasks (titles); falls back to the main model. */
  fastModel(): string | undefined;
  /** A model the person runs: tokens per chat (settings.json localModel.context). */
  localContext?(): number;
  /** Only the core tools (a small context): OpenCode's own coding and shell tools and workers are left out too. */
  coreOnly?(): boolean;
  /**
   * Today's date as OpenCode writes it ("Mon Dec 21 2026"), when the app runs on a clock of its own (AppOptions.clock,
   * tests): OpenCode's date lines then show it, not the machine's date. Absent: OpenCode's own date.
   */
  today?(): string;
  /** An MCP token that can list our tools (calls are re-sent with each turn's own token). */
  mcpCatalogToken: string;
  /** The tools an engine session was offered in its latest model request (offered-tools.ts); undefined when unknown. */
  offeredTools?: (session: string) => ReadonlySet<string> | undefined;
  /** KrewBot's tool names, bare (its own and apps'): the hint for a call to a name that doesn't exist. */
  krewbotTools?: () => string[];
  /** How long the guard plugin has to check in (tests); GUARD_READY_MS by default. */
  guardReadyMs?: number;
  extraEnv?: Record<string, string>;
  /** A chat's environment for its shell commands (the browser-harness gate's address), as the Claude engine's. */
  turnEnv?: (chatId: string) => Record<string, string>;
  /** The stable context: the chat's memory snapshot, when the chat is on it (the model proxy's, for keyless providers). */
  memoryOf?: (chatId: string) => string | undefined;
  /**
   * A process of its own (apartFor): the owner's sign-in, handed over before each run (OpenCode keeps a ChatGPT
   * plan's sign-in in its own data folder, which this process doesn't share).
   */
  signInFrom?: () => Promise<OwnerSignIn[]>;
  /** Where plain vault sends run (plain-run.ts): without it, a plain send is refused. */
  plainRuns?: PlainRuns;
}

type Credential = Awaited<ReturnType<OpenCodeClient["credential"]["list"]>>[number];
/** A sign-in OpenCode keeps for an integration (the ChatGPT plan's), as the owner's process has it. */
export type OwnerSignIn = Credential & { value: { type: "oauth" } };

/**
 * Gives a process the owner's sign-ins with their current access token and no refresh token: only the owner's
 * process renews a sign-in (a renewal replaces the refresh token, which would sign the other one out). A token
 * that expires during a run fails that run; the next one gets the renewed token. Never logged.
 */
export async function handOverSignIns(owner: OwnerSignIn[], to: OpenCodeClient): Promise<void> {
  const have = await to.credential.list();
  for (const c of owner) {
    const had = have.find((h) => h.id === c.id);
    if (had?.value.type === "oauth" && had.value.access === c.value.access && had.value.refresh === "") continue;
    if (had) await to.credential.remove({ credentialID: c.id });
    const { methodID, access, expires, metadata } = c.value;
    await to.credential.create({
      id: c.id,
      integrationID: c.integrationID,
      label: c.label,
      value: { type: "oauth", methodID, access, expires, refresh: "", ...(metadata ? { metadata } : {}) },
    });
  }
  // Signed out (or switched) on the owner's side: gone here too.
  for (const h of have) if (!owner.some((c) => c.id === h.id)) await to.credential.remove({ credentialID: h.id });
}

/** One model call (an OpenCode step): what it said, for telemetry (design §21). */
interface Step {
  model: string;
  provider: string;
  startedAt: Date;
  firstAt?: Date;
  text: Map<number, string>;
  reasoning: string[];
  tools: Array<{ id: string; name: string }>;
}

type Ended = TurnOutcome;

/** How long a stopped turn waits for OpenCode to say it stopped, as Claude's (claude-engine.ts STOP_GRACE_MS). */
const STOP_GRACE_MS = 5_000;

/**
 * Ends the wait once a stopped turn's grace is over, said or not: a model call that never answers kept a free-model
 * turn running 30 minutes, past Stop, with every later message queued behind it (QA 2026-11-28).
 */
function stopped(signal: AbortSignal): Promise<Ended> {
  return new Promise((resolve) => {
    const end = () => setTimeout(() => resolve({ ok: false, cancelled: true, error: "Cancelled" }), STOP_GRACE_MS).unref?.();
    if (signal.aborted) end();
    else signal.addEventListener("abort", end, { once: true });
  });
}

// OpenCode persists every MCP file. Pass desktop images only to the per-request
// context hook, keeping the latest observation until the turn ends.
export function takeDesktopImages(response: { result?: { content?: { type: string; data?: string; mimeType?: string }[] } }) {
  const images: { type: "media"; media: { source: { type: "base64"; data: string; mediaType: string } } }[] = [];
  if (response.result?.content) {
    response.result.content = response.result.content.filter((part) => {
      if (part.type !== "image") return true;
      if (part.data && part.mimeType?.startsWith("image/"))
        images.push({ type: "media", media: { source: { type: "base64", data: part.data, mediaType: part.mimeType } } });
      return false;
    });
  }
  return images;
}

interface ActiveTurn {
  desktopImages?: ReturnType<typeof takeDesktopImages>;
  /** A failed generation blocks provider retries until the next turn, even if the engine restarts. */
  localStream?: { terminalError?: string };
  req: TurnRequest;
  sink: TurnSink;
  /** Its end was reported (ended()); later end events are OpenCode's own for a run we already ended. */
  over?: boolean;
  /** Text emitted so far per text block, so a block's full text only adds what's missing. */
  emitted: Map<string, number>;
  /** Tool names by call id (the call itself doesn't name its tool). */
  toolNames: Map<string, string>;
  tools: Map<string, "started" | "finished">;
  /** Calls' arguments as the model sent them, by call id (the guard gets them with unknown names dropped). */
  inputs: Map<string, unknown>;
  steps: Map<string, Step>;
  /** Settles when OpenCode says the turn's run is over: succeeded, failed or interrupted. */
  ended: Promise<Ended>;
  end(e: Ended): void;
  /** A worker's session: its calls act for the worker's chat. */
  worker?: StartedWorker;
  /** Set once the worker's session has its shell environment; its commands wait for it. */
  envReady?: Promise<unknown>;
  /** A wake reply's calls until a runner turn takes it. */
  held?: ReturnType<typeof heldSink>;
  /** Whose turn it is: workers it starts are theirs. A wake's, until a runner turn takes it: its results' person. */
  person?: string;
  /** A wake's: the results it carries, and whether they're several people's (no runner turn takes it: it's stopped). */
  results?: BackgroundResult[];
  split?: boolean;
}

/**
 * A chat in use: one OpenCode serves every chat, so what stays open is the chat's main session, its
 * KrewBot token and its workers, until it's idle for `live.idleMs`.
 */
interface OpenChat {
  chatId: string;
  sessionId: string;
  /** The latest turn's: its guard, token and environment act for the chat's workers too. */
  req: TurnRequest;
  idle?: ReturnType<typeof setTimeout>;
  /** A reply the main session started on its own (a worker's result) that no runner turn has taken yet. */
  wake?: ActiveTurn;
  /** Briefs of `subagent` calls the guard let through, until their child session shows up. */
  briefs: Array<{ title: string; brief: string }>;
  /** Whose each of its workers is (by child session id): the person whose turn started it. */
  people: Map<string, string | undefined>;
  /** Its workers' results OpenCode queued for the session and hasn't put into a run yet, by inbox id. */
  inbox: Map<string, BackgroundResult>;
}

/** A worker: a child session the `subagent` tool started (OpenCode 2's subagents always run in the background). */
interface OpenWorker {
  chat: OpenChat;
  worker: StartedWorker;
  stopping?: boolean;
}

type OpenCodePlugin = Awaited<ReturnType<OpenCodeClient["plugin"]["list"]>>["data"][number];

interface Running {
  key: string;
  proc: ReturnType<typeof Bun.spawn>;
  client: OpenCodeClient;
  events: AbortController;
  /** Settled when this process's guard plugin has loaded and checked in (design §9: no turn runs without it). */
  guardReady: Promise<boolean>;
  guardToken: string;
  /** The workspace it started in. */
  cwd: string;
  /** Only the guard and OpenCode's built-ins loaded (checked once, after the guard checked in). */
  onlyGuard?: Promise<boolean>;
}

/** How long a started OpenCode has for its guard plugin to check in before KrewBot gives up on it. */
export const GUARD_READY_MS = 20_000;
export const GUARD_OFF_ERROR = "KrewBot couldn't turn on its safety checks, so it didn't run this. Try again in a moment.";

/**
 * OpenCode's `providers` setting. The engine only ever holds the dummy credential; our proxy swaps in the real
 * key (design §6). A keyless provider (OpenCode's free models) is reached by OpenCode itself.
 */
export function opencodeProviderConfig(
  provider: ProviderSpec,
  endpoint: { baseUrl: string; token: string },
  models: string[] = [],
  context: number = DEFAULT_CONTEXT,
): object {
  if (provider.keyless) return {};
  const settings = { baseURL: `${endpoint.baseUrl}${provider.basePath}`, apiKey: endpoint.token };
  if (!provider.local) return { [provider.opencodeProvider!]: { settings } };
  // A model the person runs: OpenCode's bundled OpenAI-compatible provider, told each model's limits (with none it
  // never compacts). No time limit on a call: it may wait for the download, the load or a slot (runtime/local/gate.ts).
  return {
    [provider.opencodeProvider!]: {
      name: provider.label,
      package: "@ai-sdk/openai-compatible",
      settings: { ...settings, timeout: false, headerTimeout: false },
      models: Object.fromEntries(
        [...new Set(models)].map((id) => [id, { name: id, limit: localModelLimits(context), capabilities: { tools: true } }]),
      ),
    },
  };
}

/**
 * The OpenCode engine (design §6): one long-lived `opencode serve` (OpenCode 2) for all chats, driven through its
 * client. Engine-specific glue lives in a small local bridge:
 * - the guard plugin inside OpenCode asks the bridge before every tool call, and the bridge asks the turn's guard
 *   (the same guard the Claude engine uses); it also asks for each model request's instructions and tools;
 * - OpenCode's MCP connection goes through the bridge, which re-sends each tool call with the calling turn's MCP
 *   token (OpenCode names the session in the call), so our tools know their chat.
 * The process restarts (between turns) when its configuration or sandbox profile changes.
 */
export class OpenCodeEngine implements ModelRuntime {
  readonly engine = "opencode" as const;
  private readonly executable: string;
  private readonly bridgeSecret = randomToken(24);
  private bridge: ReturnType<typeof Bun.serve> | undefined;
  private running: Running | undefined;
  /** Each running process's models, as OpenCode lists them (after the guard plugin's cap), for compaction points. */
  private models = new WeakMap<Running, Promise<Map<string, ModelLimit>>>();
  private starting: Promise<Running> | undefined;
  private turns = new Map<string, ActiveTurn>(); // by OpenCode session id
  readonly live = true;
  private chats = new Map<string, OpenChat>(); // by main session id
  private workers = new Map<string, OpenWorker>(); // by child session id
  /** Plain vault sends the server runs for shell calls (plain-run.ts), by call id. */
  private runs = new Map<string, { run: PlainRun; sessionId: string }>();
  /** Turns waiting to restart the process with new settings once no other turn runs (decisions of 2026-11-15). */
  private idleWaiters: Array<() => void> = [];
  /** Summaries asked for with compact(), by session: told when OpenCode ends one. */
  private compactions = new Map<
    string,
    {
      resolve(r: { ok: true; summary: string } | { ok: false; error: string }): void;
      terminalError?: string;
    }
  >();
  /** Sessions being compacted, by the chat they are (chatOfSession). */
  private compacting = new Map<string, string>();
  /** Sessions OpenCode is summarizing on its own (a full context mid-turn), from its compaction hook to the summary's end. */
  private summarizing = new Set<string>();
  /** A compaction KrewBot asked for, its request by session: its summary request starts as the chat's turns do. */
  private compactReqs = new Map<string, TurnRequest>();
  /** Turns using the process, from the moment they have it (before their session is set up) to their end. */
  private busy = 0;
  private mcpUpstream = "";
  /** Guard check-ins expected, by the token each OpenCode process was started with. */
  private guardTokens = new Map<string, () => void>();
  /**
   * Runs with their own state folder (friend sessions, friends.md) use their own OpenCode process with its
   * own XDG folders, so their sessions never sit with the owner's (and the owner's process isn't restarted).
   */
  private apart = new Map<string, OpenCodeEngine>();

  constructor(private readonly opts: OpenCodeEngineOptions) {
    mkdirSync(opts.stateDir, { recursive: true, mode: 0o700 });
    if (opts.extraEnv?.TMPDIR) mkdirSync(opts.extraEnv.TMPDIR, { recursive: true, mode: 0o700 });
    mkdirSync(opts.runDir, { recursive: true, mode: 0o700 });
    mkdirSync(opts.configDir, { recursive: true, mode: 0o750 });
    this.executable = opts.executable ?? findOpenCodeBinary();
    // Made up front, so a container's engine user can read it once the server shares it (read-only).
    this.writePlugin();
    // One a killed server left running goes first: no two on the same data.
    if (!opts.notesDir) return;
    mkdirSync(opts.notesDir, { recursive: true, mode: 0o700 });
    this.serving = endLeftovers(opts.notesDir, opts.stateDir).catch((err) =>
      log.warn("couldn't look for an OpenCode left running", { error: String(err) }),
    );
  }

  /**
   * The guard plugin, written again and checked before every OpenCode start (security audit 2026-12-03, #8). Its folder
   * is the server's: the agent can read it, never write it (a kernel profile's write deny on a Mac, ownership in a
   * container), so no process starts with a plugin of the agent's.
   */
  private writePlugin(): void {
    mkdirSync(this.opts.pluginDir, { recursive: true, mode: 0o750 });
    // In one step (a process starting now never reads half a file); in a container its folder keeps the shared group.
    writeInside(this.opts.pluginDir, "index.js", GUARD_PLUGIN_SOURCE, 0o640);
    if (readInside(this.opts.pluginDir, "index.js") !== GUARD_PLUGIN_SOURCE)
      throw new Error("KrewBot's permission check for OpenCode couldn't be written");
  }

  /**
   * The engine for turns with their own state folder (a friend session's), made once. Its folders and guard
   * plugin are made here: made before the server shares the engine folders, so a container's engine user can use them.
   */
  apartFor(stateDir: string): OpenCodeEngine {
    let engine = this.apart.get(stateDir);
    if (!engine) {
      const dir = join(stateDir, "opencode");
      engine = new OpenCodeEngine({
        ...this.opts,
        skillsPath: undefined,
        signInFrom: () => this.signIns(),
        stateDir: dir,
        runDir: join(dir, "run"),
        ...(this.opts.notesDir ? { notesDir: join(this.opts.notesDir, Bun.hash(dir).toString(36)) } : {}),
        // Its temp files stay in its own folder (a friend session's sandbox opens no other temp folder).
        extraEnv: { ...this.opts.extraEnv, TMPDIR: join(dir, "tmp") },
      });
      this.apart.set(stateDir, engine);
    }
    return engine;
  }

  async runTurn(req: TurnRequest, sink: TurnSink): Promise<TurnOutcome> {
    if (req.stateDir && resolve(req.stateDir) !== resolve(this.opts.stateDir))
      return this.apartFor(req.stateDir).runTurn({ ...req, stateDir: undefined }, sink);
    if (req.signal.aborted) return { ok: false, cancelled: true, unsent: true, error: "Cancelled" };
    if (req.live?.wake) {
      const chat = [...this.chats.values()].find((c) => c.chatId === req.chatId);
      const w = chat?.wake;
      if (!chat || !w) return { ok: true, empty: true };
      return this.take(chat, w, req, sink);
    }
    try {
      return await this.startTurn(req, sink);
    } finally {
      // A chat it never took (failed before openChat) is closed here, or its open-chat hold keeps the machine awake.
      if (req.live && ![...this.chats.values()].some((c) => c.chatId === req.chatId)) req.live.closed();
    }
  }

  private async startTurn(req: TurnRequest, sink: TurnSink): Promise<TurnOutcome> {
    let oc: Running;
    try {
      oc = await this.ensureRunning(req, sink);
    } catch (err) {
      if (req.signal.aborted) return { ok: false, cancelled: true, unsent: true, error: "Cancelled" };
      return { ok: false, cancelled: false, error: `OpenCode didn't start: ${err instanceof Error ? err.message : String(err)}` };
    }
    if (this.opts.signInFrom) {
      try {
        await handOverSignIns(await this.opts.signInFrom(), oc.client);
      } catch (err) {
        // The run goes on: without the sign-in it fails, and says why.
        log.warn("couldn't hand the owner's sign-in to a separate OpenCode", { error: describeError(err) });
      }
    }
    // Counted from now, while its session is still being set up, so no other turn restarts the process under it.
    this.busy++;
    try {
      return await this.turnOn(oc, req, sink);
    } finally {
      this.busy--;
      if (this.busy === 0) for (const r of this.idleWaiters.splice(0)) r();
    }
  }

  private async turnOn(first: Running, req: TurnRequest, sink: TurnSink): Promise<TurnOutcome> {
    let oc = first;
    const provider = PROVIDERS[this.opts.provider()!];
    const model = { providerID: provider.opencodeProvider!, id: req.model ?? provider.defaultModel! };

    // A chat's session from before (OpenCode 2 copies OpenCode 1's sessions on its first start). One that isn't
    // there starts afresh; the turn runner then seeds it with the chat's history.
    let sessionId = req.sessionId;
    if (sessionId) {
      const found = await sessionFound(oc.client, sessionId).catch((err: unknown) => err as Error);
      if (found instanceof Error) return { ok: false, cancelled: false, error: `OpenCode didn't answer: ${describeError(found)}` };
      if (!found) return { ok: false, cancelled: false, error: "Session not found" };
    }
    if (!sessionId) {
      try {
        sessionId = (await oc.client.session.create({ title: "KrewBot chat", location: { directory: req.cwd }, model })).id;
      } catch (err) {
        return { ok: false, cancelled: false, error: `Couldn't create an OpenCode session: ${describeError(err)}` };
      }
    }
    // The guard plugin loads with OpenCode: nothing runs until it has checked in. If it hasn't, one fresh start
    // (invisible); if that doesn't either, the turn fails rather than run unchecked.
    if (!(await this.guardOn(oc))) {
      if (this.busy > 1) return { ok: false, cancelled: false, error: GUARD_OFF_ERROR };
      log.warn("OpenCode's guard plugin didn't check in; restarting OpenCode");
      await this.stopProcess();
      try {
        oc = await this.ensureRunning(req);
      } catch (err) {
        if (req.signal.aborted) return { ok: false, cancelled: true, unsent: true, error: "Cancelled" };
        return { ok: false, cancelled: false, error: `OpenCode didn't start: ${err instanceof Error ? err.message : String(err)}` };
      }
      if (!(await sessionFound(oc.client, sessionId).catch(() => false))) {
        return { ok: false, cancelled: false, error: GUARD_OFF_ERROR };
      }
      if (!(await this.guardOn(oc))) {
        log.error("OpenCode's guard plugin didn't check in after a restart; not running the turn");
        await this.stopProcess();
        return { ok: false, cancelled: false, error: GUARD_OFF_ERROR };
      }
    }
    if (req.signal.aborted) return { ok: false, cancelled: true, unsent: true, error: "Cancelled" };
    sink.session(sessionId);
    // One OpenCode process serves every chat: its tree is this turn's (and any other running now).
    if (oc.proc.pid !== undefined) req.onProcess?.(oc.proc.pid, oc.proc.exited);

    const chat = req.live ? this.openChat(sessionId, req) : undefined;
    // A reply the main session started on its own goes first (a message waits for the reply under way).
    if (chat?.wake) {
      await this.take(chat, chat.wake, req, sink);
      if (req.signal.aborted) return { ok: false, cancelled: true, unsent: true, error: "Cancelled" };
    }
    /** OpenCode was handed the prompt: until then a stopped turn's message never reached the model. */
    let handed = false;
    const turn = newTurn(req, sink);
    this.turns.set(sessionId, turn);
    const id = sessionId;
    const onAbort = () => void oc.client.session.interrupt({ sessionID: id }).catch(() => {});
    req.signal.addEventListener("abort", onAbort);
    try {
      // The chat's model, and its shell environment: the chat's own (the browser gate's address), on a clean base
      // (OpenCode's own environment, with the bridge's secret, never reaches a command).
      await oc.client.session.switchModel({ sessionID: id, model });
      await oc.client.session.environment({
        sessionID: id,
        variables: { ...pick("PATH", "HOME", "LANG", "TMPDIR", "USER", "SHELL"), ...this.opts.turnEnv?.(req.chatId) },
      });
      // Stop can arrive during setup. Interrupting a session before dispatch cannot cancel a later prompt.
      req.signal.throwIfAborted();
      if (req.seed) {
        // Context only: OpenCode stores it in the session without running the model (design §6).
        await oc.client.session.synthetic({ sessionID: id, text: req.seed, resume: false });
        req.signal.throwIfAborted();
      }
      req.signal.throwIfAborted();
      handed = true;
      await oc.client.session.prompt({
        sessionID: id,
        text: req.prompt,
        ...(req.images.length ? { files: req.images.map((img) => ({ uri: `data:${img.mime};base64,${img.base64}` })) } : {}),
      });
      const result = await Promise.race([
        turn.ended,
        oc.proc.exited.then((): Ended => ({ ok: false, cancelled: false, error: "OpenCode stopped" })),
        stopped(req.signal),
      ]);
      if (req.signal.aborted) return { ok: false, cancelled: true, error: "Cancelled" };
      return result;
    } catch (err) {
      if (req.signal.aborted) return { ok: false, cancelled: true, ...(handed ? {} : { unsent: true as const }), error: "Cancelled" };
      return { ok: false, cancelled: false, error: describeError(err) };
    } finally {
      req.signal.removeEventListener("abort", onAbort);
      if (this.turns.get(id) === turn) this.turns.delete(id);
      if (chat) this.maybeIdle(chat);
    }
  }

  // ---- open chats and workers ----

  private openChat(sessionId: string, req: TurnRequest): OpenChat {
    let chat = this.chats.get(sessionId);
    if (!chat) this.chats.set(sessionId, (chat = { chatId: req.chatId, sessionId, req, briefs: [], people: new Map(), inbox: new Map() }));
    chat.req = req;
    clearTimeout(chat.idle);
    return chat;
  }

  /** With no reply running or waiting and no workers, the chat closes after `idleMs` (its token goes). */
  private maybeIdle(chat: OpenChat) {
    if (this.turns.has(chat.sessionId) || chat.wake || [...this.workers.values()].some((w) => w.chat === chat)) return;
    clearTimeout(chat.idle);
    const close = () => {
      if (this.chats.get(chat.sessionId) !== chat) return;
      this.chats.delete(chat.sessionId);
      chat.req.live?.closed();
    };
    const ms = chat.req.live?.idleMs ?? 0;
    if (ms > 0) chat.idle = setTimeout(close, ms);
    else close();
  }

  /**
   * A runner turn takes a wake reply if it's its person's (or no one's). Another person's, or several people's, is
   * stopped instead, nothing shown, and its results are answered apart, each in a turn of its person's.
   */
  private async take(chat: OpenChat, w: ActiveTurn, req: TurnRequest, sink: TurnSink): Promise<TurnOutcome> {
    chat.wake = undefined;
    if (!w.split && (w.person === undefined || w.person === req.asker)) {
      chat.req.live?.workers?.taken(w.results ?? []);
      return this.follow(chat, w, req, sink);
    }
    // A split one's were answered apart as it woke.
    if (!w.split) chat.req.live?.workers?.during(w.results ?? [], req.asker);
    if (!w.over) void this.running?.client.session.interrupt({ sessionID: chat.sessionId }).catch(() => {});
    try {
      await Promise.race([w.ended, stopped(req.signal)]);
    } finally {
      if (this.turns.get(chat.sessionId) === w) this.turns.delete(chat.sessionId);
      this.maybeIdle(chat);
    }
    return { ok: false, cancelled: true, error: "Cancelled" };
  }

  /** A runner turn takes a wake reply: what it said so far, then the rest until its run is over. */
  private async follow(chat: OpenChat, w: ActiveTurn, req: TurnRequest, sink: TurnSink): Promise<TurnOutcome> {
    w.req = req;
    w.person = req.asker;
    w.sink = sink;
    w.held?.attach(sink);
    w.held = undefined;
    const onAbort = () => void this.running?.client.session.interrupt({ sessionID: chat.sessionId }).catch(() => {});
    req.signal.addEventListener("abort", onAbort);
    // Stopped already (a removed guest's wake: the held text it replayed stopped it).
    if (req.signal.aborted) onAbort();
    try {
      const result = await Promise.race([w.ended, stopped(req.signal)]);
      if (req.signal.aborted) return { ok: false, cancelled: true, error: "Cancelled" };
      return result;
    } finally {
      req.signal.removeEventListener("abort", onAbort);
      if (this.turns.get(chat.sessionId) === w) this.turns.delete(chat.sessionId);
      this.maybeIdle(chat);
    }
  }

  /**
   * The main session started a run on its own: its workers' results waiting in its inbox woke it (the run takes them).
   * The runner takes it with a wake turn, as their person's.
   */
  private woke(chat: OpenChat): ActiveTurn {
    const held = heldSink();
    const turn = newTurn(chat.req, held.sink);
    turn.held = held;
    const results = [...chat.inbox.values()];
    chat.inbox.clear();
    const people = new Set(results.map((r) => r.person).filter((p) => p !== undefined));
    turn.person = people.size === 1 ? [...people][0] : undefined;
    turn.results = results;
    turn.split = people.size > 1;
    this.turns.set(chat.sessionId, turn);
    chat.wake = turn;
    clearTimeout(chat.idle);
    chat.req.live?.workers?.woke(results);
    return turn;
  }

  /**
   * A worker's result queued for its chat's session. While a turn of another person's runs, it's taken back (OpenCode
   * would put it into that run): the runner answers its note in a turn of its person's, after it.
   */
  private resultQueued(chat: OpenChat, inboxId: string, item: { type: string; payload: object }) {
    const meta = item.type === "synthetic" ? (item.payload as { metadata?: Record<string, unknown> }).metadata : undefined;
    const child = meta?.source === "subagent" ? meta.childID : undefined;
    if (typeof child !== "string") return;
    const result = { taskId: child, person: chat.people.get(child) };
    const turn = this.turns.get(chat.sessionId);
    if (!turn || turn.over || result.person === undefined || turn.person === result.person) return void chat.inbox.set(inboxId, result);
    chat.req.live?.workers?.during([result], turn.person);
    void this.running?.client.session.inbox
      .cancel({ sessionID: chat.sessionId, inboxID: inboxId })
      .catch((err) => log.warn("couldn't keep a worker's result out of another person's turn", { error: describeError(err) }));
  }

  /** A run took a worker's result: a running turn's (its wake's were taken as it woke). */
  private resultDelivered(chat: OpenChat, inboxId: string) {
    const result = chat.inbox.get(inboxId);
    if (!result) return;
    chat.inbox.delete(inboxId);
    chat.req.live?.workers?.during([result], this.turns.get(chat.sessionId)?.person);
  }

  /**
   * A child session of an open chat's session: a worker, with its own chat. Seen first by its creation event or
   * by its first model request, whichever comes first; its brief is the `subagent` call the guard let through.
   */
  private workerFor(sessionId: string, parentId: string | undefined, title: string | undefined): ActiveTurn | undefined {
    const known = this.turns.get(sessionId);
    if (known) return known;
    const chat = parentId ? this.chats.get(parentId) : undefined;
    const host = chat?.req.live?.workers;
    if (!chat || !host || this.workers.has(sessionId)) return undefined;
    const i = chat.briefs.findIndex((b) => b.title === title);
    const { brief } = chat.briefs.splice(i >= 0 ? i : 0, 1)[0] ?? { brief: "" };
    // Whose it is: the person of the turn that started it.
    const person = this.turns.get(chat.sessionId)?.person;
    chat.people.set(sessionId, person);
    const worker = host.started({ taskId: sessionId, title: title || "Worker", brief, ...(person !== undefined ? { person } : {}) });
    this.workers.set(sessionId, { chat, worker });
    const turn = newTurn(chat.req, worker.sink);
    turn.worker = worker;
    // Its commands get the worker chat's environment, never OpenCode's own (with the bridge's secret).
    turn.envReady = this.running?.client.session
      .environment({
        sessionID: sessionId,
        variables: { ...pick("PATH", "HOME", "LANG", "TMPDIR", "USER", "SHELL"), ...this.opts.turnEnv?.(worker.chatId) },
      })
      .catch((err) => log.warn("couldn't set a worker's environment", { error: String(err) }));
    this.turns.set(sessionId, turn);
    return turn;
  }

  /** Its run is over: the worker's end (stopped if asked, failed on an error). */
  private workerEnded(sessionId: string, outcome: Ended) {
    const w = this.workers.get(sessionId);
    if (!w) return;
    this.workers.delete(sessionId);
    this.turns.delete(sessionId);
    // A worker refused for a limit says so in our words, as a chat's reply does.
    const limit = !outcome.ok && outcome.code === "model_limit" ? outcome.limit : undefined;
    const label = PROVIDERS[this.opts.provider()!]?.label ?? "model provider";
    w.worker.end(
      w.stopping || (!outcome.ok && outcome.cancelled) ? "stopped" : outcome.ok ? "completed" : "failed",
      outcome.ok ? "" : limit ? limitMessage(label, limit) : outcome.error,
    );
    this.maybeIdle(w.chat);
  }

  async stopWorker(chatId: string, taskId: string): Promise<boolean> {
    const w = this.workers.get(taskId);
    if (!w || w.chat.chatId !== chatId || !this.running) return false;
    w.stopping = true;
    await this.running.client.session.interrupt({ sessionID: taskId }).catch(() => {});
    return true;
  }

  /** A message into the worker's own session; one sent while it runs joins its current run, at its next step. */
  async correctWorker(chatId: string, taskId: string | undefined, note: string): Promise<boolean> {
    if (!this.running) return false;
    if (taskId === undefined) {
      const current = Array.from(this.turns).find(
        ([, t]) => t.req.chatId === chatId && !t.worker && !t.req.live?.workers && !t.over && !t.req.signal.aborted,
      );
      if (!current) return false;
      taskId = current[0];
    } else if (this.workers.get(taskId)?.chat.chatId !== chatId) return false;
    return this.running.client.session.prompt({ sessionID: taskId, text: correctionText(note) }).then(
      () => true,
      () => false,
    );
  }

  async compact(req: TurnRequest): Promise<{ ok: true; summary: string } | { ok: false; error: string }> {
    const sessionID = req.sessionId!;
    let oc: Running;
    try {
      oc = await this.ensureRunning(req);
    } catch (err) {
      return { ok: false, error: describeError(err) };
    }
    // Counted as a turn: no other one restarts the process under it.
    this.busy++;
    // Its summary is the chat's: the model proxy gives it the chat's memory snapshot (the stable context).
    if (req.stable) {
      this.compacting.set(sessionID, req.chatId);
      this.compactReqs.set(sessionID, req);
    }
    // Stopped: OpenCode stops it, and it ends as not done.
    const onAbort = () => {
      void oc.client.session.interrupt({ sessionID }).catch(() => {});
      this.compactions.get(sessionID)?.resolve({ ok: false, error: "Cancelled" });
    };
    req.signal.addEventListener("abort", onAbort);
    try {
      const done = new Promise<{ ok: true; summary: string } | { ok: false; error: string }>((r) =>
        this.compactions.set(sessionID, { resolve: r }),
      );
      if (req.signal.aborted) return { ok: false, error: "Cancelled" };
      await oc.client.session.compact({ sessionID });
      return await Promise.race([done, oc.proc.exited.then(() => ({ ok: false as const, error: "OpenCode stopped" }))]);
    } catch (err) {
      return { ok: false, error: describeError(err) };
    } finally {
      req.signal.removeEventListener("abort", onAbort);
      this.summarizing.delete(sessionID);
      this.compacting.delete(sessionID);
      this.compactReqs.delete(sessionID);
      this.compactions.delete(sessionID);
      this.busy--;
      if (this.busy === 0) for (const r of this.idleWaiters.splice(0)) r();
    }
  }

  /** Whether OpenCode is summarizing the session now (its compaction goes without the memory message). */
  isCompacting(session: string): boolean {
    return this.compacting.has(session) || this.summarizing.has(session);
  }

  localTurn(session: string): { terminalError?: string } | undefined {
    const turn = this.turns.get(session);
    // A standalone compact has no chat turn to hold an incomplete-stream error.
    return this.compactions.get(session) ?? (turn ? (turn.localStream ??= {}) : undefined);
  }

  chatOfSession(session: string): string | undefined {
    const turn = this.turns.get(session);
    // A chat's own turns on the stable context (its workers' too): never a background pass's (memory, titles, check-in…).
    if (turn) return turn.req.stable ? turn.req.chatId : undefined;
    return this.compacting.get(session);
  }

  /** The chat was deleted: its reply and its workers stop. */
  closeChat(chatId: string): void {
    for (const chat of this.chats.values()) {
      if (chat.chatId !== chatId) continue;
      for (const [id, w] of this.workers) {
        if (w.chat !== chat) continue;
        this.workers.delete(id);
        this.turns.delete(id);
        w.worker.end("stopped", "");
        void this.running?.client.session.interrupt({ sessionID: id }).catch(() => {});
      }
      clearTimeout(chat.idle);
      this.chats.delete(chat.sessionId);
      chat.req.live?.closed();
    }
  }

  private skillKey(): string {
    if (this.opts.enabledSkills) return JSON.stringify(this.opts.enabledSkills());
    try {
      return this.opts.skillsPath ? readdirSync(this.opts.skillsPath).sort().join(",") : "";
    } catch {
      return "";
    }
  }

  /**
   * This process's guard plugin has checked in, waiting up to GUARD_READY_MS from now for it, and no plugin but the
   * guard and OpenCode's own built-ins loaded with the workspace (one could change what the guard approved).
   */
  private async guardOn(oc: Running): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<boolean>((r) => (timer = setTimeout(() => r(false), this.opts.guardReadyMs ?? GUARD_READY_MS)));
    try {
      if (!(await Promise.race([oc.guardReady, late, oc.proc.exited.then(() => false)]))) return false;
    } finally {
      clearTimeout(timer);
    }
    oc.onlyGuard ??= this.onlyGuard(oc);
    return oc.onlyGuard;
  }

  private async onlyGuard(oc: Running): Promise<boolean> {
    // As given in its config, or with links resolved (a Mac's /var is /private/var).
    const guard = [resolve(this.opts.pluginDir), realpathSync(this.opts.pluginDir)];
    const isGuard = (p: OpenCodePlugin) => p.id === "krewbot.guard" && p.source.type === "local" && guard.includes(resolve(p.source.path));
    try {
      // The list fills in as the workspace's plugins load: until the guard (which has checked in) is on it.
      let plugins: OpenCodePlugin[] = [];
      for (const deadline = Date.now() + 5000; !plugins.some(isGuard) && Date.now() < deadline; await Bun.sleep(100))
        plugins = (await oc.client.plugin.list({ location: { directory: oc.cwd } })).data;
      const others = plugins.filter((p) => p.source.type !== "builtin" && !isGuard(p));
      if (others.length) log.error("OpenCode loaded a plugin that isn't KrewBot's", { plugins: others.map((p) => p.id ?? p.source.type) });
      return plugins.some(isGuard) && others.length === 0;
    } catch (err) {
      log.warn("couldn't list OpenCode's plugins", { error: String(err) });
      return false;
    }
  }

  async stop(): Promise<void> {
    await Promise.all([...this.apart.values()].map((e) => e.stop()));
    this.apart.clear();
    // A process still starting is stopped too, once it's up.
    if (this.starting) await this.starting.catch(() => {});
    await this.stopProcess();
    this.bridge?.stop(true);
    this.bridge = undefined;
  }

  // ---- process ----

  private async ensureRunning(req: TurnRequest, sink?: TurnSink): Promise<Running> {
    this.ensureBridge();
    this.mcpUpstream = req.mcp.url;
    const config = this.config(req);
    // The provider too, and the enabled skills, which OpenCode reads once: a skill turned off must not stay
    // loaded (decisions of 2026-11-15). Not the model: each turn sets its session's own (switchModel), so a
    // call on the voice model or a new chat model needs no restart (seen 2026-12-02: a call waited on a worker's
    // chat, "Waiting for another chat to finish").
    const key = await sha256Hex(
      JSON.stringify({ ...config, model: undefined }) + (req.sandboxProfile ?? "") + (this.opts.provider() ?? "") + this.skillKey(),
    );
    for (;;) {
      if (this.starting) await this.starting.catch(() => {});
      req.signal.throwIfAborted();
      // shortcut: with workers running it keeps its start-up state (a restart would cut them off), as the Claude
      // engine's open process does; upgrade if a stale sandbox or skill set there ever matters.
      if ((this.running?.key === key || this.workers.size > 0) && this.running?.proc.exitCode === null) return this.running;
      if (!this.running || this.running.proc.exitCode !== null || this.busy === 0) break;
      // Another chat is mid-turn on the old settings: wait for it, never start on a disabled skill or the old
      // model (decisions of 2026-11-15).
      sink?.waiting?.(true);
      await new Promise<void>((r) => {
        this.idleWaiters.push(r);
        req.signal.addEventListener("abort", () => r(), { once: true });
      });
      sink?.waiting?.(false);
      if (req.signal.aborted) throw new Error("Cancelled");
    }
    // Set before any await, so a turn woken at the same time waits for this start instead of making its own.
    this.starting = this.stopProcess().then(() => this.start(key, config, req.cwd, req.sandboxProfile));
    try {
      this.running = await this.starting;
      return this.running;
    } finally {
      this.starting = undefined;
    }
  }

  private config(req: TurnRequest) {
    const provider = PROVIDERS[this.opts.provider()!];
    const id = provider.opencodeProvider!;
    const model = req.model ?? provider.defaultModel!;
    // The turn's model isn't the fallback: the small model is the process's, the same for every turn.
    const fast = this.opts.fastModel() ?? provider.defaultFastModel ?? provider.defaultModel!;
    return {
      $schema: "https://opencode.ai/config.json",
      autoupdate: false,
      share: "disabled",
      model: `${id}/${model}`,
      small_model: `${id}/${fast}`,
      enabled_providers: [id],
      providers: opencodeProviderConfig(provider, req.modelEndpoint, [model, fast], this.opts.localContext?.()),
      // A model the person runs reads one call at a time: OpenCode's background summary (sent beside a step as a chat
      // nears compaction, without KrewBot's prompt) would make the step wait while the whole chat is read again.
      // At a 48K window, a summary keeps less of the latest chat word for word (keptTokens).
      ...(provider.local ? { compaction: { background: false, ...localCompaction(this.opts.localContext?.()) } } : {}),
      plugins: [this.opts.pluginDir],
      ...(this.opts.skillsPath ? { skills: [this.opts.skillsPath] } : {}),
      mcp: {
        servers: {
          krewbot: {
            type: "remote",
            url: `${this.bridgeUrl()}/mcp`,
            headers: { Authorization: `Bearer ${this.opts.mcpCatalogToken}` },
            oauth: false,
            codemode: false,
          },
        },
      },
      permissions: PERMISSIONS,
      // Workers: the same model; their instructions come with each request, as a chat's do.
      // Our prompt only (decided 2026-11-30): an agent with a system prompt of its own skips OpenCode's coding
      // prompt and the providers' additions to it; the plugin puts the turn's prompt in its place on each request.
      agents: {
        build: { system: AGENT_SYSTEM },
        [WORKER_AGENT]: {
          system: AGENT_SYSTEM,
          mode: "subagent",
          description: WORKER_DESCRIPTION,
        },
      },
    };
  }

  /** OpenCode's environment: its state in KrewBot's folders, and nothing of the user's own OpenCode setup. */
  private env(config: object, password: string): Record<string, string> {
    const s = this.opts.stateDir;
    return {
      ...pick("PATH", "HOME", "LANG", "TMPDIR", "USER", "SHELL"),
      XDG_CONFIG_HOME: join(s, "config"),
      OPENCODE_CONFIG_DIR: this.opts.configDir,
      XDG_DATA_HOME: join(s, "data"),
      XDG_CACHE_HOME: join(s, "cache"),
      XDG_STATE_HOME: join(s, "state"),
      OPENCODE_CONFIG_CONTENT: JSON.stringify(config),
      OPENCODE_PASSWORD: password,
      OPENCODE_DISABLE_MODELS_FETCH: "1",
      OPENCODE_DISABLE_AUTOUPDATE: "1",
      OPENCODE_DISABLE_PROJECT_CONFIG: "1",
      OPENCODE_DISABLE_CLAUDE_CODE: "1",
      ...this.opts.extraEnv,
    };
  }

  /**
   * One at a time, each once the one before answers: two first starts on the same state folder race on OpenCode's
   * database setup and one exits 1 (a new assistant's welcome turn and the model list's short-lived one).
   */
  private serving: Promise<unknown> = Promise.resolve();

  private serve(cmd: string[], cwd: string, env: Record<string, string>, password: string, logs: boolean) {
    const started = this.serving.then(() => this.serveNow(cmd, cwd, env, password, logs));
    this.serving = started.catch(() => {});
    return started;
  }

  /** Starts `opencode serve` and waits until it answers; its API needs the password it was started with. */
  private async serveNow(cmd: string[], cwd: string, env: Record<string, string>, password: string, logs: boolean) {
    const port = await freePort();
    // Work below the server, it and so the agent's commands (the server answers and keeps time without it).
    const proc = Bun.spawn(lowPriority([...cmd, "serve", `--port=${port}`, "--hostname=127.0.0.1"]), {
      cwd,
      stdout: logs ? "pipe" : "ignore",
      stderr: logs ? "pipe" : "ignore",
      env,
    });
    if (this.opts.notesDir) noteOpenCode(this.opts.notesDir, proc, this.executable);
    if (logs) {
      void drain(proc.stderr, (line) => log.debug("opencode stderr", { line: line.slice(0, 300) }));
      void drain(proc.stdout, () => {});
    }
    const url = `http://127.0.0.1:${port}`;
    const headers = { authorization: `Basic ${btoa(`opencode:${password}`)}` };
    const deadline = Date.now() + 30_000;
    for (;;) {
      if (proc.exitCode !== null) throw new Error(`exited with code ${proc.exitCode}`);
      const ok = await fetch(`${url}/api/info`, { headers, signal: AbortSignal.timeout(500) }).then(
        (r) => r.ok,
        () => false,
      );
      if (ok) break;
      if (Date.now() > deadline) {
        proc.kill();
        throw new Error("timed out");
      }
      await Bun.sleep(100);
    }
    return { proc, port, client: OpenCode.make({ baseUrl: url, headers }) };
  }

  private async start(key: string, config: object, cwd: string, sandboxProfile: string | undefined): Promise<Running> {
    this.writePlugin();
    // Through krewbot-disclaim on a Mac: the engine doesn't inherit KrewBot.app's macOS permissions.
    const cmd = disclaimed(
      sandboxProfile ? ["/usr/bin/sandbox-exec", "-f", await this.profileFile(sandboxProfile), this.executable] : [this.executable],
    );
    // Registered before the process starts: its plugin may check in while it's still starting up.
    const guardToken = randomToken(24);
    let markGuardReady = () => {};
    const guardReady = new Promise<boolean>((r) => (markGuardReady = () => r(true)));
    this.guardTokens.set(guardToken, markGuardReady);
    const password = randomToken(24);
    const env = {
      ...this.env(config, password),
      KREWBOT_BRIDGE: this.bridgeUrl(),
      KREWBOT_BRIDGE_SECRET: this.bridgeSecret,
      KREWBOT_GUARD_TOKEN: guardToken,
      KREWBOT_OPENCODE_PROVIDER: PROVIDERS[this.opts.provider()!]?.opencodeProvider ?? "",
    };
    const { proc, port, client } = await this.serve(cmd, cwd, env, password, true);
    // On its first start, OpenCode 2 copies OpenCode 1's sessions in the background: wait for it, so a chat's
    // session isn't taken for gone (it takes about a second for a handful).
    // An error means it isn't answering properly yet: waited for too (at most 10 s of them).
    for (let deadline = Date.now() + 120_000, errors = Date.now() + 10_000; Date.now() < deadline; await Bun.sleep(200)) {
      const s = await client.experimental.migration.v1.status().catch(() => undefined);
      if (s ? s.status !== "running" : Date.now() > errors) break;
    }
    // OpenCode loads a workspace's plugins when something first asks about it: ask now, so the guard checks in.
    void client.plugin
      .list({ location: { directory: cwd } })
      .catch((err) => log.warn("couldn't load the workspace", { error: String(err) }));
    // It ending on its own (a crash) cuts its workers off at once, not at the next turn.
    void proc.exited.then(() => {
      if (this.running?.proc === proc) void this.stopProcess();
    });
    const events = new AbortController();
    void this.listen(client, events.signal);
    log.info("OpenCode started", { port });
    return { key, proc, client, events, guardReady, guardToken, cwd };
  }

  // ---- sign-ins (ChatGPT plans) ----

  /** A short-lived OpenCode with the engine's own state folders (so a sign-in it saves is the one the engine reads). */
  private async helper<T>(use: (client: OpenCodeClient, stop: () => void) => Promise<T>): Promise<T> {
    const password = randomToken(24);
    const config = { $schema: "https://opencode.ai/config.json", autoupdate: false, share: "disabled" };
    // OpenCode doesn't open a browser: the person's device does (the app opens the link we return).
    const env = { ...this.env(config, password), BROWSER: "/usr/bin/true" };
    const { proc, client } = await this.serve([this.executable], this.opts.runDir, env, password, false);
    const stop = () => proc.kill();
    try {
      return await use(client, stop);
    } catch (err) {
      stop();
      throw err;
    }
  }

  /**
   * OpenCode's own sign-in for one of its integrations (`openai`: ChatGPT Plus/Pro). Runs in a short-lived
   * OpenCode with no workspace, MCP or guard (it runs no turn). `method` picks OpenCode's sign-in by its label
   * (/browser/ or /headless/). `finished` settles when the person has signed in, with the models OpenCode then
   * offers; `stop` gives up.
   */
  async startSignIn(
    providerId: string,
    method: RegExp,
  ): Promise<{
    url: string;
    instructions: string;
    finished: Promise<{ models: string[]; defaultModel?: string }>;
    stop(): void;
  }> {
    return this.helper(async (client, stop) => {
      // Integrations come with a workspace's plugins: load one (the run folder) first.
      const location = { directory: this.opts.runDir };
      await client.plugin.list({ location });
      // Its sign-in methods register a moment after the workspace loads.
      let chosen: Awaited<ReturnType<typeof client.integration.list>>["data"][number]["methods"][number] | undefined;
      for (const deadline = Date.now() + 15_000; !chosen && Date.now() < deadline;) {
        const integration = (await client.integration.list({ location })).data.find((i) => i.id === providerId);
        chosen = integration?.methods.find((m) => m.type === "oauth" && method.test(m.label));
        if (!chosen) await Bun.sleep(250);
      }
      if (!chosen || chosen.type !== "oauth") throw new Error(`this OpenCode has no ${method} sign-in for ${providerId}`);
      const attempt = (await client.integration.oauth.connect({ integrationID: providerId, methodID: chosen.id, location })).data;
      const finished = (async () => {
        // OpenCode finishes the sign-in itself (its callback, or polling with the device code); we watch for it.
        for (;;) {
          const s = (await client.integration.oauth.status({ integrationID: providerId, attemptID: attempt.attemptID, location })).data;
          if (s.status === "complete") break;
          if (s.status === "failed") throw new Error(`the sign-in didn't finish: ${s.message}`);
          if (s.status === "expired") throw new Error("the sign-in expired");
          await Bun.sleep(1000);
        }
        const models = (await client.model.list({ location })).data
          .filter((m) => m.providerID === providerId && m.enabled)
          .map((m) => m.id);
        return { models };
      })().finally(stop);
      return { url: attempt.url, instructions: attempt.instructions, finished, stop };
    });
  }

  /**
   * The sign-ins OpenCode keeps for the provider in Settings → Model (a ChatGPT plan's; API keys go through our
   * proxy and the free models need none): from the running process, else a short-lived one.
   */
  async signIns(): Promise<OwnerSignIn[]> {
    const id = this.opts.provider();
    const provider = id ? PROVIDERS[id] : undefined;
    if (!provider?.signIn || provider.engine !== "opencode") return [];
    const read = async (client: OpenCodeClient) =>
      (await client.credential.list()).filter(
        (c): c is OwnerSignIn => c.integrationID === provider.opencodeProvider && c.active && c.value.type === "oauth",
      );
    const oc = this.running;
    if (oc && oc.proc.exitCode === null) return read(oc.client);
    return this.helper(async (client, stop) => {
      try {
        return await read(client);
      } finally {
        stop();
      }
    });
  }

  /**
   * The models OpenCode offers a signed-in provider (`openai`: the ChatGPT plan's), for the model menus in Settings:
   * the same list the sign-in picks its model from, less the ones that don't take tools or are deprecated. From the
   * running process when it runs on that provider, else a short-lived one (it reads the same saved sign-in).
   */
  async signedInModels(providerId: string): Promise<Array<{ id: string; name: string }>> {
    const pick = (data: Awaited<ReturnType<OpenCodeClient["model"]["list"]>>["data"]) =>
      distinctNames(
        data
          .filter((m) => m.providerID === providerId && m.enabled && m.capabilities.tools && m.status !== "deprecated")
          .map((m) => ({ id: m.id, name: m.name || m.id })),
      );
    const location = { directory: this.opts.runDir };
    const oc = this.running;
    const current = this.opts.provider();
    if (oc && oc.proc.exitCode === null && current && PROVIDERS[current]?.opencodeProvider === providerId)
      return pick((await oc.client.model.list()).data);
    return this.helper(async (client, stop) => {
      try {
        // Integrations come with a workspace's plugins (as in startSignIn).
        await client.plugin.list({ location });
        return pick((await client.model.list({ location })).data);
      } finally {
        stop();
      }
    });
  }

  /** Forgets OpenCode's saved sign-in for a provider (switching from a ChatGPT plan to an OpenAI API key). */
  async forgetSignIn(providerId: string): Promise<void> {
    try {
      await this.helper(async (client, stop) => {
        try {
          for (const c of await client.credential.list()) {
            if (c.integrationID === providerId) await client.credential.remove({ credentialID: c.id });
          }
        } finally {
          stop();
        }
      });
    } catch (err) {
      log.warn("couldn't forget OpenCode's sign-in", { provider: providerId, error: String(err) });
    }
  }

  /** Restarts OpenCode before its next turn, so it reads a new sign-in (not while a turn runs). */
  async reloadWhenIdle() {
    if (this.turns.size === 0) await this.stopProcess();
  }

  private endRun(callId: string) {
    this.runs.get(callId)?.run.stop();
    this.runs.delete(callId);
  }

  private async stopProcess() {
    this.summarizing.clear();
    for (const id of [...this.runs.keys()]) this.endRun(id);
    const r = this.running;
    this.running = undefined;
    if (!r) return;
    // Its workers end with it, never told: cut off, rerun from their briefs.
    for (const [id, w] of this.workers) {
      this.turns.delete(id);
      w.worker.cutOff();
    }
    this.workers.clear();
    for (const chat of this.chats.values()) {
      chat.wake?.end({ ok: false, cancelled: false, error: "OpenCode stopped" });
      chat.wake = undefined;
    }
    this.guardTokens.delete(r.guardToken);
    r.events.abort();
    r.proc.kill();
    await Promise.race([r.proc.exited, Bun.sleep(2000)]);
    if (r.proc.exitCode === null) r.proc.kill(9);
  }

  private async profileFile(profile: string): Promise<string> {
    const path = join(this.opts.runDir, `opencode-${(await sha256Hex(profile)).slice(0, 16)}.sb`);
    writeFileSync(path, profile, { mode: 0o600 });
    return path;
  }

  // ---- events ----

  private async listen(client: OpenCodeClient, signal: AbortSignal) {
    while (!signal.aborted) {
      try {
        for await (const e of client.event.subscribe({ signal })) this.onEvent(e);
      } catch (err) {
        if (signal.aborted) return;
        log.warn("event stream dropped; reconnecting", { error: String(err) });
      }
      if (!signal.aborted) await Bun.sleep(250);
    }
  }

  private onEvent(e: OpenCodeEvent) {
    const d = (e as { data?: { sessionID?: string } }).data;
    const sessionId = d?.sessionID;
    if (!sessionId) return;
    if (e.type === "session.created") {
      if (e.data.parentID) this.workerFor(sessionId, e.data.parentID, e.data.title);
      return;
    }
    if (e.type === "session.compaction.ended" || e.type === "session.compaction.failed") this.summarizing.delete(sessionId);
    const compaction = this.compactions.get(sessionId);
    if (compaction && e.type === "session.retry.scheduled" && compaction.terminalError)
      void this.running?.client.session.interrupt({ sessionID: sessionId }).catch(() => {});
    if (compaction && e.type === "session.compaction.ended")
      compaction.resolve(
        compaction.terminalError ? { ok: false, error: compaction.terminalError } : { ok: true, summary: e.data.text.trim() },
      );
    if (compaction && e.type === "session.compaction.failed") compaction.resolve({ ok: false, error: e.data.error.message });
    const open = this.chats.get(sessionId);
    if (open && e.type === "session.inbox.enqueued") this.resultQueued(open, e.data.inboxID, e.data.item);
    if (open && e.type === "session.inbox.delivered") this.resultDelivered(open, e.data.inboxID);
    let turn = this.turns.get(sessionId);
    // The main session starting a run with no turn of ours (one that just ended doesn't count): a worker's result
    // woke it.
    if (open && (!turn || turn.over) && e.type === "session.execution.started") turn = this.woke(open);
    if (!turn) return;
    // Every event for the turn (text, a tool's progress) is a sign of life.
    turn.sink.activity?.();
    switch (e.type) {
      case "session.step.started":
        turn.steps.set(e.data.assistantMessageID, {
          model: e.data.model.id,
          provider: e.data.model.providerID,
          startedAt: new Date(e.data.started),
          text: new Map(),
          reasoning: [],
          tools: [],
        });
        break;
      case "session.step.first-token": {
        const step = turn.steps.get(e.data.assistantMessageID);
        if (step) step.firstAt = new Date(e.created);
        break;
      }
      case "session.text.delta": {
        const key = `${e.data.assistantMessageID}:${e.data.ordinal}`;
        turn.emitted.set(key, (turn.emitted.get(key) ?? 0) + e.data.delta.length);
        turn.sink.textDelta(key, e.data.delta);
        break;
      }
      case "session.text.ended":
        // The block's full text: catches up anything the deltas missed.
        this.emitText(turn, `${e.data.assistantMessageID}:${e.data.ordinal}`, e.data.text);
        turn.steps.get(e.data.assistantMessageID)?.text.set(e.data.ordinal, e.data.text);
        break;
      case "session.reasoning.delta":
        turn.steps.get(e.data.assistantMessageID)?.reasoning.push(e.data.delta);
        break;
      case "session.tool.input.started":
        turn.toolNames.set(e.data.id, e.data.name);
        turn.steps.get(e.data.assistantMessageID)?.tools.push({ id: e.data.id, name: e.data.name });
        break;
      case "session.tool.called":
        turn.inputs.set(e.data.id, e.data.input);
        if (!turn.tools.has(e.data.id)) {
          turn.tools.set(e.data.id, "started");
          turn.sink.toolStarted({ toolCallId: e.data.id, rawName: turn.toolNames.get(e.data.id) ?? "unknown", input: e.data.input });
        }
        break;
      case "session.tool.success":
      case "session.tool.failed": {
        // A send still running when its call failed (stopped) stops too; one that went on in the background doesn't.
        if (e.type === "session.tool.failed") this.endRun(e.data.id);
        else this.runs.delete(e.data.id);
        turn.inputs.delete(e.data.id);
        if (turn.tools.get(e.data.id) !== "started") break;
        turn.tools.set(e.data.id, "finished");
        const text = (e.data.content ?? []).map((c) => (c.type === "text" ? c.text : "")).join("");
        const ok = e.type === "session.tool.success";
        turn.sink.toolFinished({ toolCallId: e.data.id, ok, output: ok ? text : e.data.error.message || text });
        break;
      }
      case "session.step.ended":
        this.reportGeneration(turn, e.data.assistantMessageID, new Date(e.created), e.data.tokens, e.data.cost, e.data.finish);
        break;
      case "session.step.failed":
        this.reportGeneration(turn, e.data.assistantMessageID, new Date(e.created), e.data.tokens, e.data.cost, "error");
        break;
      case "session.compaction.ended":
        // OpenCode's summary after it compacts becomes our neutral checkpoint (design §6); it's never shown.
        if (!compaction && !turn.localStream?.terminalError && e.data.text.trim()) turn.sink.checkpoint(e.data.text.trim());
        break;
      case "session.retry.scheduled": {
        if (turn.localStream?.terminalError) {
          void this.running?.client.session.interrupt({ sessionID: sessionId }).catch(() => {});
          break;
        }
        // Nothing comes until the retry: not silence (turns/stuck.ts). `at` is when, in ms (or seconds, read as such).
        const at = epochMs(e.data.at);
        const limit = limitFromOpenCode(e.data.error, Date.now(), at);
        log.info("model call failed; OpenCode retries it", { attempt: e.data.attempt, error: e.data.error.message, limit });
        // A plan's limit or no credit isn't waited out (retrying can't help), nor a rate limit
        // longer than LIMIT_WAIT_MS: the turn ends now and says so, rather than sitting on "thinking".
        if (limit && (limit.kind !== "rate" || (limit.resetsAt ?? at) - Date.now() > LIMIT_WAIT_MS)) {
          void this.running?.client.session.interrupt({ sessionID: sessionId }).catch(() => {});
          this.ended(sessionId, turn, {
            ok: false,
            cancelled: false,
            error: e.data.error.message || "Model limit",
            code: "model_limit",
            limit,
          });
          break;
        }
        turn.sink.quiet?.(at);
        break;
      }
      case "session.execution.succeeded":
        this.ended(sessionId, turn, { ok: true });
        break;
      case "session.execution.failed":
        this.ended(
          sessionId,
          turn,
          isFreeLimit(e.data.error)
            ? freeLimitOutcome(e.data.error)
            : (limitOutcome(e.data.error) ?? { ok: false, cancelled: false, error: e.data.error.message || "OpenCode reported an error" }),
        );
        break;
      case "session.execution.interrupted":
        this.ended(sessionId, turn, { ok: false, cancelled: true, error: "Cancelled" });
        break;
    }
  }

  private ended(sessionId: string, turn: ActiveTurn, outcome: Ended) {
    if (!outcome.ok && outcome.cancelled) for (const [id, r] of this.runs) if (r.sessionId === sessionId) this.endRun(id);
    // A turn ended for a limit then sees OpenCode's own end of the interrupted run: once only.
    if (turn.over) return;
    if (turn.localStream?.terminalError && !turn.req.signal.aborted)
      outcome = { ok: false, cancelled: false, error: turn.localStream.terminalError };
    turn.over = true;
    delete turn.desktopImages;
    turn.end(outcome);
    if (turn.worker) this.workerEnded(sessionId, outcome);
  }

  /** Where OpenCode compacts a session on this model (its own rule, OpenCode 2.3.2); undefined when it doesn't say. */
  private async compactPoint(running: Running, model: string): Promise<number | undefined> {
    let models = this.models.get(running);
    if (!models) {
      models = running.client.model
        .list()
        .then(({ data }) => new Map(data.map((m) => [`${m.providerID}/${m.id}`, m.limit] as const)))
        .catch(() => new Map());
      this.models.set(running, models);
    }
    const limit = (await models).get(model);
    const context = this.opts.provider() && PROVIDERS[this.opts.provider()!].local ? this.opts.localContext?.() : undefined;
    return limit ? opencodeCompactPoint(limit, context === undefined ? undefined : localCompactionBuffer(context)) : undefined;
  }

  /** A finished OpenCode step is one model call: its model, tokens, cost and timing (design §21). */
  private reportGeneration(
    turn: ActiveTurn,
    messageId: string,
    endedAt: Date,
    tokens: { input: number; output: number; reasoning: number; cache: { read: number; write: number } } | undefined,
    cost: number | undefined,
    finish: string,
  ) {
    const step = turn.steps.get(messageId);
    turn.steps.delete(messageId);
    if (!step || !turn.sink.generation) return;
    const usage: Record<string, number> = {};
    const put = (key: string, v: unknown) => {
      if (typeof v === "number" && v >= 0) usage[key] = v;
    };
    put("input", tokens?.input);
    put("output", tokens?.output);
    put("reasoning", tokens?.reasoning);
    put("cache_read_input_tokens", tokens?.cache.read);
    put("cache_creation_input_tokens", tokens?.cache.write);
    const thinking = step.reasoning.join("");
    if (turn.sink.compactsAt && this.running) {
      const sink = turn.sink;
      void this.compactPoint(this.running, `${step.provider}/${step.model}`).then((n) => n && sink.compactsAt?.(n));
    }
    turn.sink.generation({
      model: step.model,
      startedAt: step.startedAt,
      ...(step.firstAt ? { firstTokenAt: step.firstAt } : {}),
      endedAt,
      usage,
      ...(typeof cost === "number" && cost > 0 ? { costUsd: cost } : {}),
      text: [...step.text.entries()]
        .sort((a, b) => a[0] - b[0])
        .map(([, t]) => t)
        .join(""),
      ...(thinking ? { thinking } : {}),
      toolCalls: step.tools,
      stopReason: finish,
    });
  }

  private emitText(turn: ActiveTurn, key: string, text: string) {
    const done = turn.emitted.get(key) ?? 0;
    if (text.length > done) {
      turn.sink.textDelta(key, text.slice(done));
      turn.emitted.set(key, text.length);
    }
  }

  // ---- bridge: guard, model requests and MCP ----

  private ensureBridge() {
    if (this.bridge) return;
    this.bridge = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      idleTimeout: 0,
      fetch: (req) => this.onBridge(req),
    });
  }

  private bridgeUrl(): string {
    return `http://127.0.0.1:${this.bridge!.port}`;
  }

  private async onBridge(req: Request): Promise<Response> {
    const url = new URL(req.url);
    if (url.pathname === "/mcp") return this.proxyMcp(req);
    if (req.method !== "POST") return new Response("not found", { status: 404 });
    if (req.headers.get("x-krewbot-bridge") !== this.bridgeSecret) return new Response("forbidden", { status: 403 });
    const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
    let turn = typeof body.sessionID === "string" ? this.turns.get(body.sessionID) : undefined;
    // OpenCode is about to summarize the session (its compaction hook): it starts as the turns do, with the summary note.
    const summary = url.pathname === "/context" && body.compaction === true && typeof body.sessionID === "string";
    if (summary) this.summarizing.add(body.sessionID as string);
    // A model the person runs: its next ordinary request means the summary is over, even when its end event comes
    // later (that request mustn't be taken for a summary and replaced by the checkpoint). Not a provider's model: its
    // summary runs beside a step (OpenCode's background summary), whose requests come meanwhile.
    else if (
      url.pathname === "/context" &&
      typeof body.sessionID === "string" &&
      this.opts.provider() &&
      PROVIDERS[this.opts.provider()!]?.local
    )
      this.summarizing.delete(body.sessionID);
    const compactReq = typeof body.sessionID === "string" ? this.compactReqs.get(body.sessionID) : undefined;
    if (!turn && compactReq) turn = { req: compactReq } as unknown as ActiveTurn;
    switch (url.pathname) {
      case "/images-refused": {
        // Remembered even without a turn behind it; said in its chat when there is one.
        this.opts.imagesRefused?.(turn?.req.chatId, typeof body.model === "string" && body.model ? body.model : undefined);
        return Response.json({});
      }
      case "/guard":
        return Response.json(await this.guard(body as unknown as GuardCall));
      case "/context": {
        const open = typeof body.sessionID === "string" ? this.chats.get(body.sessionID) : undefined;
        // A worker's first request can come before its creation event: ask OpenCode whose child it is.
        if (!turn && !open && typeof body.sessionID === "string" && this.chats.size) {
          const s = await this.running?.client.session.get({ sessionID: body.sessionID }).catch(() => undefined);
          if (s?.parentID) turn = this.workerFor(body.sessionID, s.parentID, s.title);
        }
        // An open chat's session asking with no turn of ours running (one that just ended doesn't count): a worker's
        // result woke it, and its first request can come before the event that says so. It waits for the wake turn
        // that event makes (after the results it carries are queued, so it knows whose they are), to get the chat's
        // instructions and tools like any turn's. None in time (a step being stopped): no turn, as before.
        if (open && !summary && !compactReq && (!turn || turn.over)) {
          const running = () => {
            const own = this.turns.get(open.sessionId);
            return own && !own.over ? own : undefined;
          };
          for (const until = Date.now() + WAKE_EVENT_MS; !running() && Date.now() < until;) await Bun.sleep(20);
          turn = running() ?? turn;
        }
        // A request with no KrewBot turn behind it gets no instructions and no tools.
        const memory = this.memoryOf(body.sessionID);
        // The summary note, where the bridge adds the memory message (a provider the model proxy doesn't see).
        const note = summary && memory ? { note: SUMMARY_NOTE } : {};
        const today = this.opts.today ? { today: this.opts.today() } : {};
        if (!turn) return Response.json(memory ? { memory, ...note, ...today } : today);
        return Response.json({
          ...today,
          ...(memory ? { memory, ...note } : {}),
          ...(!summary && !turn.req.signal.aborted && turn.desktopImages?.length ? { desktopImages: turn.desktopImages } : {}),
          // A worker: the usual instructions plus the worker note, and no workers of its own. On the stable context its
          // instructions are the chat's (its note opens its brief).
          system: turn.worker && !turn.req.stable ? `${turn.req.systemPrompt}\n\n${WORKER_NOTE}` : turn.req.systemPrompt,
          ...contextTools(turn.req, !!turn.worker, this.opts.coreOnly?.() ?? false),
          ...(turn.req.bare ? { bare: true } : {}),
          ...(turn.req.stable
            ? {
                stable: true,
                describe: Object.fromEntries(
                  Object.entries(turn.req.descriptions ?? {}).map(([n, d]) => [`krewbot_${n.replace(/[^a-zA-Z0-9_-]/g, "_")}`, d]),
                ),
                // The workers' how-to, on the tool that starts one.
                extend: { subagent: WORKERS_HOW_TO },
              }
            : {}),
        });
      }
      case "/summary": {
        // A summary of OpenCode's own (its compaction), from the guard plugin: what to use in its place, if anything
        // (local/summary.ts). Its text and the chat stay on this machine; nothing of them is logged.
        if (typeof body.url !== "string" || !URL.canParse(body.url) || typeof body.response !== "string") return Response.json({});
        // The checkpoint keeps the latest turns within about a quarter of the model's context (its own limit, at most
        // the cap).
        const ref = (body.model ?? {}) as { providerID?: unknown; id?: unknown; modelID?: unknown };
        const model = typeof ref.providerID === "string" ? `${ref.providerID}/${String(ref.modelID ?? ref.id)}` : undefined;
        const point = model && this.running ? await this.compactPoint(this.running, model) : undefined;
        const request = typeof body.request === "string" ? body.request : "";
        // `retried`: the answer to KrewBot's retry (the plugin sends it with OpenCode's own credentials), or that it failed.
        const retried = body.retried === true ? { failed: body.failed === true } : undefined;
        const context = Math.min(point ?? CONTEXT_CAP, CONTEXT_CAP);
        const check = checkedSummary(new URL(body.url).pathname, request, body.response, context, retried);
        if (!check) return Response.json({});
        if ("retry" in check) return Response.json({ retry: check.retry });
        return Response.json({ body: await check.use.text(), contentType: check.use.headers.get("content-type") ?? "application/json" });
      }
      case "/after": {
        if (!turn || typeof body.output !== "string") return Response.json({ hint: null });
        const shell = body.shell === true ? turn.req.afterShell?.(body.output) : undefined;
        const again =
          typeof body.tool === "string"
            ? (turn.worker?.afterTool ?? turn.req.afterTool)?.({
                toolCallId: typeof body.callID === "string" ? body.callID : "",
                rawName: body.tool,
                input: body.args ?? {},
                output: body.output,
              })
            : undefined;
        const hint = [shell, again].filter(Boolean).join("\n\n");
        return Response.json({ hint: hint || null });
      }
      case "/ready": {
        // Only the process it was started with, and once: a stale plugin can't vouch for a new OpenCode.
        const mark = typeof body.token === "string" ? this.guardTokens.get(body.token) : undefined;
        if (!mark) return new Response("unknown", { status: 409 });
        this.guardTokens.delete(body.token as string);
        mark();
        return Response.json({ ok: true });
      }
    }
    return new Response("not found", { status: 404 });
  }

  /**
   * The stable context's memory message for a provider OpenCode reaches itself (keyless): the model proxy, which adds
   * it for every other provider, never sees those requests, so the guard plugin adds it.
   */
  private memoryOf(session: unknown): string | undefined {
    if (typeof session !== "string" || !PROVIDERS[this.opts.provider()!]?.keyless) return undefined;
    const chatId = this.chatOfSession(session);
    const memory = chatId ? this.opts.memoryOf?.(chatId) : undefined;
    return memory === undefined ? undefined : memoryText(memory);
  }

  private async guard(c: GuardCall): Promise<{
    allow: boolean;
    reason?: string;
    command?: string;
    env?: Record<string, string>;
    run?: string;
    mask?: string[];
    prompt?: string;
  }> {
    const turn = this.turns.get(c.sessionID);
    if (!turn) return { allow: false, reason: "No KrewBot turn is running for this session" };
    await turn.envReady;
    // The stable context lists it for workers too (one tool list): they can't start workers.
    if (c.tool === "subagent" && turn.worker) return { allow: false, reason: "Workers can't start workers: do it yourself." };
    // OpenCode would refuse it for a missing argument, naming only that: KrewBot names what was sent wrong too. The
    // guard gets the arguments with names OpenCode doesn't know dropped; the call's event has them as sent.
    const shape = OPENCODE_TOOL_ARGS[c.tool];
    if (shape && argNamesProblem(c.tool, c.args, shape)) {
      for (const until = Date.now() + 500; !turn.inputs.has(c.callID) && Date.now() < until;) await Bun.sleep(20);
      const sent = turn.inputs.get(c.callID);
      turn.inputs.delete(c.callID);
      return { allow: false, reason: argNamesProblem(c.tool, sent ?? c.args, shape) ?? argNamesProblem(c.tool, c.args, shape) };
    }
    turn.inputs.delete(c.callID);
    const call = toNeutralCall(c.tool, c.args as Record<string, unknown>, turn.req.cwd);
    // A name that's neither one of OpenCode's nor KrewBot's, and that the session wasn't offered, can't run: the model
    // made it up. Refused with the nearest real name, never asked about on a card. A session whose tools aren't known
    // (no request seen) goes on to the guard as before.
    const offered = call.kind === "external" ? this.opts.offeredTools?.(c.sessionID) : undefined;
    if (offered && !offered.has(c.tool))
      return { allow: false, reason: unknownToolReason(c.tool, offered, this.opts.krewbotTools?.() ?? []) };
    // Its tools not known (a provider OpenCode reaches itself): one of KrewBot's called without its prefix isn't another
    // service's tool either. Refused without naming one this session may not have.
    if (call.kind === "external" && !offered && (this.opts.krewbotTools?.() ?? []).includes(c.tool.replace(/^mcp__krewbot__/, "")))
      return { allow: false, reason: `There's no tool named ${c.tool}: KrewBot's tools are named krewbot_….` };
    let d: GuardDecision;
    try {
      // A worker's call acts for its chat.
      d = await (turn.worker?.guard ?? turn.req.guard)({
        chatId: turn.worker?.chatId ?? turn.req.chatId,
        toolCallId: c.callID,
        rawName: c.tool,
        call,
        input: c.args ?? {},
      });
    } catch (err) {
      log.error("guard failed", { error: String(err) });
      return { allow: false, reason: "KrewBot's permission check failed" };
    }
    if (d.decision !== "allow") return { allow: false, reason: d.reason };
    if (c.tool === "subagent") {
      // Its child session shows up next: the brief goes with it (OpenCode adds its own first line to the prompt).
      const a = (c.args ?? {}) as Record<string, unknown>;
      this.chats.get(c.sessionID)?.briefs.push({ title: String(a.description ?? ""), brief: String(a.prompt ?? "") });
      // The stable context: the worker note opens its brief (its instructions are the chat's).
      if (turn.req.stable) {
        const brief = String(a.prompt ?? "");
        return { allow: true, prompt: turn.req.briefWorker?.(brief) ?? workerBrief(brief) };
      }
    }
    // A plain send runs on the server's side (plain-run.ts): the plugin gets only the command that prints its masked
    // result, never a value. In the call's folder (its workdir, as OpenCode's shell resolves it).
    if (d.vault && "config" in d.vault) {
      const a = (c.args ?? {}) as Record<string, unknown>;
      const cwd = resolve(turn.req.cwd, typeof a.workdir === "string" ? a.workdir : "");
      const run = this.opts.plainRuns?.start({
        config: d.vault.config,
        mask: d.vault.mask,
        cwd,
        env: curlEnv(this.opts.extraEnv?.TMPDIR),
        sandboxProfile: turn.req.sandboxProfile,
      });
      if (!run) return { allow: false, reason: NO_PLAIN_RUNS };
      this.runs.set(c.callID, { run, sessionId: c.sessionID });
      // Gone once curl ends, whether or not a result for the call ever comes.
      void run.done.then(() => this.runs.get(c.callID)?.run === run && this.runs.delete(c.callID));
      // No mask either (its entries are the values): what it prints is masked already.
      return { allow: true, run: run.command };
    }
    // OpenCode keeps a call's arguments in its history, so vault values go in as environment variables.
    if (d.vault) return { allow: true, command: d.vault.envCommand, env: d.vault.env, mask: d.vault.mask };
    return { allow: true };
  }

  /** Forwards OpenCode's MCP traffic to our endpoint; tool calls go out with their turn's token. */
  private async proxyMcp(req: Request): Promise<Response> {
    if (req.headers.get("authorization") !== `Bearer ${this.opts.mcpCatalogToken}`) return new Response("forbidden", { status: 403 });
    const headers = new Headers(req.headers);
    headers.delete("host");
    headers.delete("content-length");
    let body: string | undefined = req.method === "POST" ? await req.text() : undefined;
    let desktop: ActiveTurn | undefined;
    if (body) {
      try {
        const msg = JSON.parse(body);
        // OpenCode names the calling session on each tool call.
        const call = msg?.method === "tools/call" ? msg.params : undefined;
        if (call) {
          const sessionId = call._meta?.[SESSION_META];
          if (sessionId !== undefined) delete call._meta[SESSION_META];
          // Set only here, so a value the model wrote itself never reaches the server.
          if (call.arguments) delete call.arguments[WORKER_ARG];
          const turn = typeof sessionId === "string" ? this.turns.get(sessionId) : undefined;
          if (turn) headers.set("authorization", `Bearer ${turn.req.mcp.token}`);
          const name = bareTool(call.name ?? "");
          const tool = name === "run_tool" ? bareTool(String(call.arguments?.name ?? "")) : name;
          if (tool.startsWith("cua_")) desktop = turn;
          if (turn?.worker) call.arguments = { ...call.arguments, [WORKER_ARG]: turn.worker.chatId };
          body = JSON.stringify(msg);
        }
      } catch {
        // not JSON: pass through
      }
    }
    const res = await fetch(this.mcpUpstream, { method: req.method, headers, body });
    const out = new Headers(res.headers);
    out.delete("content-encoding");
    out.delete("content-length");
    if (desktop && res.ok) {
      const response = await res.json();
      const images = takeDesktopImages(response);
      if (!desktop.over && !desktop.req.signal.aborted) desktop.desktopImages = images;
      return Response.json(response, { status: res.status, headers: out });
    }
    return new Response(res.body, { status: res.status, headers: out });
  }
}

interface GuardCall {
  sessionID: string;
  callID: string;
  tool: string;
  args: unknown;
}

/** Map OpenCode's native tool calls onto the neutral calls the guard understands. */
export function toNeutralCall(tool: string, input: Record<string, unknown>, cwd: string): NeutralCall {
  const str = (k: string) => (typeof input?.[k] === "string" ? (input[k] as string) : "");
  switch (tool) {
    case "shell":
      return { kind: "bash", command: str("command") };
    case "read":
      return { kind: "read", path: str("path") };
    case "write":
    case "edit":
      return { kind: "edit", path: str("path") };
    case "patch":
      return { kind: "edit", path: cwd };
    case "glob":
      return { kind: "read", path: str("path") || cwd, pattern: str("pattern") };
    case "grep":
      return { kind: "read", path: str("path") || cwd };
    case "webfetch":
      return { kind: "fetch", url: str("url") };
    case "websearch":
      return { kind: "search", query: str("query") };
    // "invalid" stands in for a call OpenCode couldn't use (a tool that doesn't exist, input that didn't parse):
    // it runs nothing and only hands the error back to the model, which then tries again.
    case "subagent":
      return { kind: "worker", title: str("description"), brief: str("prompt") };
    case "todowrite":
    case "skill":
    case "invalid":
      return { kind: "safe" };
  }
  if (tool.startsWith("krewbot_")) return krewbotCall(tool.slice("krewbot_".length), input);
  return { kind: "external", tool };
}

/** What the chat says when the free models refuse; the card under it offers the sign-ins. */
/** The reply's text when the turn runner doesn't word it (turn-runner `limited`, with the time and time zone). */
export const FREE_MODELS_USED_UP = freeLimitMessage();

/** The free models' quota used up: when it comes back, when Zen said (its retry-after, which OpenCode passes on). */
export function freeLimitOutcome(error: OpenCodeError | undefined, now = Date.now()): Extract<TurnOutcome, { ok: false }> {
  const ms = error?.retryAfterMs;
  const limit = { kind: "usage" as const, ...(ms && ms > 0 ? { resetsAt: now + ms } : {}) };
  return { ok: false, cancelled: false, error: FREE_MODELS_USED_UP, code: "free_limit", limit };
}

/**
 * OpenCode Zen refused a free model (HTTP 429 FreeUsageLimitError). Told by OpenCode's own error type
 * (`provider.free-limit`), or by Zen's error type in the response body when an OpenCode doesn't classify it; never
 * by the English message.
 */
export function isFreeLimit(error: { type?: string; response?: { body?: string } } | undefined): boolean {
  if (!error) return false;
  if (error.type === "provider.free-limit") return true;
  return /\bFreeUsageLimitError\b/.test(error.response?.body ?? "");
}

/** OpenCode's error when it's a provider's limit (the turn runner words it). */
function limitOutcome(error: OpenCodeError | undefined): Ended | undefined {
  const limit = limitFromOpenCode(error);
  return limit ? { ok: false, cancelled: false, error: error?.message || "Model limit", code: "model_limit", limit } : undefined;
}

function describeError(err: unknown): string {
  const e = err as { name?: string; data?: { message?: string }; message?: string } | undefined;
  return e?.data?.message ?? e?.message ?? e?.name ?? "OpenCode reported an error";
}

function pick(...keys: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) if (process.env[k]) out[k] = process.env[k]!;
  return out;
}

async function freePort(): Promise<number> {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}

async function drain(stream: ReadableStream<Uint8Array> | number | undefined | null, onLine: (l: string) => void) {
  if (!stream || typeof stream === "number") return;
  const decoder = new TextDecoder();
  let buf = "";
  for await (const chunk of stream) {
    buf += decoder.decode(chunk);
    let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      onLine(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  }
}

/**
 * One entry per model, each with a name of its own (seen 2026-12-02: "GPT-6.2 Sol" three times in the menu). OpenCode
 * lists a model's versions (Sol, Sol Fast, Sol Pro) as models of their own: a session takes the version's `id`; its
 * `modelID` is the model under it, the same for all of them. A name two versions share gets the id after it.
 */
export function distinctNames(models: Array<{ id: string; name: string }>): Array<{ id: string; name: string }> {
  const unique = [...new Map(models.map((m) => [m.id, m])).values()];
  const count = new Map<string, number>();
  for (const m of unique) count.set(m.name, (count.get(m.name) ?? 0) + 1);
  return unique.map((m) => ((count.get(m.name) ?? 0) > 1 && m.name !== m.id ? { id: m.id, name: `${m.name} (${m.id})` } : m));
}

/** Find the platform opencode binary installed by the @opencode/cli package. */
export function findOpenCodeBinary(): string {
  if (process.env.KREWBOT_OPENCODE_BIN) return process.env.KREWBOT_OPENCODE_BIN;
  const require = createRequire(import.meta.url);
  const platform = process.platform === "win32" ? "windows" : process.platform;
  for (const pkg of [`@opencode/cli-${platform}-${process.arch}`, `@opencode/cli-${platform}-${process.arch}-baseline`]) {
    try {
      return join(dirname(require.resolve(`${pkg}/package.json`)), "bin", "opencode");
    } catch {
      // Not this variant: try the next.
    }
  }
  throw new Error("OpenCode binary not found");
}

interface ModelLimit {
  context: number;
  input?: number;
  output: number;
}

/** What OpenCode 2.3.2 keeps of the latest chat word for word at a summary, by default (its own token estimate). */
export const OPENCODE_KEEP_TOKENS = 15_000;
/** About what a chat starts with on a local model (instructions, tools, memory): a summary can't shorten it. */
const LOCAL_START_TOKENS = 15_000;

/**
 * What a summary keeps word for word on a model the person runs: a third of the room the chat has (its compaction
 * point less its start), on a window between SMALL_CONTEXT and 64K. There (48K) OpenCode's default left a chat at its
 * compaction point after a summary, so the next reply was summarized again. From 64K, and at SMALL_CONTEXT and below
 * (where it already keeps about the last turn, and less made summaries more often): OpenCode's default.
 */
export function keptTokens(context: number | undefined): { keep?: { tokens: number } } {
  if (context === undefined || context <= SMALL_CONTEXT || context >= DEFAULT_CONTEXT) return {};
  const room = (localCompactPoint(context) ?? 0) - LOCAL_START_TOKENS;
  return { keep: { tokens: Math.min(OPENCODE_KEEP_TOKENS, Math.max(1_000, Math.round(room / 3))) } };
}

/**
 * OpenCode's overflow point (2.3.2, read from its build): the usable window (the input limit, capped by the
 * context; or the context) less `buffer` when one is set (its `compaction.buffer`, in tokens) and smaller, else less
 * 15% of it, and at least 16k once the window is 32k or more. A model with no limits never compacts.
 */
export function opencodeCompactPoint(l: ModelLimit, buffer?: number): number | undefined {
  const usable = l.input && l.context ? Math.min(l.input, l.context) : l.input || l.context;
  if (!usable) return undefined;
  if (buffer !== undefined && buffer < usable) return usable - buffer;
  return usable - Math.max(Math.floor(usable * 0.15), usable >= 32_000 ? 16_000 : 0);
}

/** Where OpenCode summarizes a chat on a model the person runs at `context` (localModelLimits, localCompactionBuffer). */
export function localCompactPoint(context: number): number | undefined {
  return opencodeCompactPoint(localModelLimits(context), localCompactionBuffer(context));
}

/** OpenCode's `compaction` settings for a model the person runs, beside `background: false`. */
export function localCompaction(context: number | undefined): { keep?: { tokens: number }; buffer?: number } {
  const buffer = context === undefined ? undefined : localCompactionBuffer(context);
  return { ...keptTokens(context), ...(buffer === undefined ? {} : { buffer }) };
}

/**
 * Whether OpenCode has this session: false only when it says it hasn't. Any other error (just after a start it can
 * answer a few requests with plain-text errors) is tried again for a few seconds, then thrown: never taken for a
 * session that's gone, which would start the chat over from a rebuilt one.
 */
async function sessionFound(client: OpenCodeClient, sessionID: string): Promise<boolean> {
  for (let tries = 1; ; tries++) {
    try {
      await client.session.get({ sessionID });
      return true;
    } catch (err) {
      if ((err as { _tag?: string })._tag === "SessionNotFoundError") return false;
      if (tries >= 10) throw err;
      await Bun.sleep(500);
    }
  }
}

function newTurn(req: TurnRequest, sink: TurnSink): ActiveTurn {
  let end: (e: Ended) => void = () => {};
  const ended = new Promise<Ended>((r) => (end = r));
  return {
    req,
    sink,
    emitted: new Map(),
    toolNames: new Map(),
    tools: new Map(),
    inputs: new Map(),
    steps: new Map(),
    ended,
    end,
    person: req.asker,
  };
}
