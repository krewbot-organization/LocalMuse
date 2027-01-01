import { WORKER_DESCRIPTION, WORKER_NOTE, WORKERS_HOW_TO, workerBrief } from "../../memory/instructions.ts";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { LIMIT_WAIT_MS, limitFromClaudeError, limitFromClaudeEvent, type ModelLimit } from "../model-limit.ts";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { maskDeep, maskText } from "../../vault/vault.ts";
import { curlEnv, type PlainRun, type PlainRuns } from "../../vault/plain-run.ts";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import {
  query,
  type HookCallback,
  type Options,
  type Query,
  type SDKMessage,
  type SDKUserMessage,
  type SpawnOptions,
} from "@anthropic-ai/claude-agent-sdk";
import { spawn } from "node:child_process";
import { logger } from "../../core/log.ts";
import { lowPriority } from "../../core/low-priority.ts";
import { writeInside } from "../../core/no-links.ts";
import { sha256Hex } from "../../core/ids.ts";
import { krewbotCall, readsUntrusted, type NeutralCall } from "../../permissions/guard.ts";
import type { SearchResult } from "../../search/web-search.ts";
import { WORKER_ARG } from "../../mcp/worker-arg.ts";
import { heldSink } from "../held-sink.ts";
import type {
  BackgroundResult,
  Generation,
  ModelRuntime,
  StartedWorker,
  TurnOutcome,
  TurnRequest,
  TurnSink,
  WorkerHost,
} from "../types.ts";
import { disclaimed } from "../disclaim.ts";

const log = logger("claude");

/**
 * Built-in tools the agent gets (a chat's agent also gets Agent, for workers). This engine runs only the Claude
 * subscription, whose token Anthropic accepts from Claude Code alone: web search is Claude Code's own
 * WebSearch, and our web_search tool is left out (approved 2026-11-08).
 */
export const CLAUDE_TOOLS = [
  "Bash",
  "Read",
  "Write",
  "Edit",
  "Glob",
  "Grep",
  "WebFetch",
  "WebSearch",
  "TodoWrite",
  "NotebookEdit",
  "Skill",
];
const LEFT_OUT = ["mcp__krewbot__web_search"];
/** The stable context's: those the agent used in tests (the same on OpenCode). */
export const STABLE_CLAUDE_TOOLS = ["Bash", "Read", "Write", "Edit", "Grep", "WebFetch", "WebSearch", "Skill"];

export interface ClaudeEngineOptions {
  /** The generated plugin folder holding the user's enabled skills (design §15). */
  skillsPlugin?: string;
  /** An exposed skill's SKILL.md, read from the user's own copy (never through the exposed folder's links). */
  skillText?: (name: string) => string | undefined;
  /** CLAUDE_CONFIG_DIR for the engine: its sessions and state live here, not in ~/.claude. */
  configDir: string;
  desktopImages?: { output(chat: string, text: string): string };
  /** Folder for generated sandbox wrappers. */
  runDir: string;
  /** The Claude Code binary; found next to the SDK when omitted. */
  executable?: string;
  /** Extra env for the engine process (tests use this for timeouts). */
  extraEnv?: Record<string, string>;
  /** Env for one chat's turn (the browser-harness gate's address). */
  turnEnv?: (chatId: string) => Record<string, string>;
  /**
   * What a WebSearch call found, for the turn holding `mcpToken`: Feed posts about a web page must cite
   * one of their own turn's results (feed-design.md §5).
   */
  searched?(mcpToken: string, query: string, results: SearchResult[]): void;
  /** Where plain vault sends run (plain-run.ts): without it, a plain send is refused. */
  plainRuns?: PlainRuns;
  /** A chat's engine summarized its conversation (Claude Code's compaction ended). */
  compacted?(chatId: string): void;
}

/** The Claude engine: the Claude Agent SDK driving the Claude Code binary (design §6). */
export class ClaudeEngine implements ModelRuntime {
  readonly engine = "claude" as const;

  desktopOutput(chat: string, text: string) {
    return this.opts.desktopImages?.output(chat, text) ?? text;
  }
  private readonly executable: string;

  /** CLAUDE_CONFIG_DIR, unless a turn has its own (stateDir). */
  get configDir(): string {
    return this.opts.configDir;
  }

  constructor(private readonly opts: ClaudeEngineOptions) {
    mkdirSync(opts.configDir, { recursive: true, mode: 0o700 });
    mkdirSync(opts.runDir, { recursive: true, mode: 0o700 });
    this.executable = opts.executable ?? findClaudeBinary();
  }

  readonly live = true;
  /** Each chat's open engine process: turns go into it until it's idle for `live.idleMs`. */
  private readonly lives = new Map<string, Live>();

  async runTurn(req: TurnRequest, sink: TurnSink): Promise<TurnOutcome> {
    if (req.signal.aborted) return { ok: false, cancelled: true, unsent: true, error: "Cancelled" };
    const key = JSON.stringify([processKey(req), this.opts.turnEnv?.(req.chatId), this.skillsState()]);
    let live = req.live ? this.lives.get(req.chatId) : undefined;
    // What a process starts with is fixed for its life: a turn that needs something else gets a new one, on
    // the same engine session (a new name, instructions, memory, model, sandbox or token).
    // A process already closing (idle, or closed by closeAll) can't take a turn: a new one does, and the closing
    // one, marked replaced, leaves the chat's token to it.
    // A wake turn takes the reply its process started; with none open, there's nothing to take.
    if (req.live?.wake) return live ? live.turn(req, sink) : { ok: true, empty: true };
    // shortcut: a process with workers running keeps its start-up state until they end (ending it would end
    // them); restarting them on the new state would need a rerun of their turns.
    if (live && (live.closing || (!live.busy && (live.key !== key || live.sessionId !== req.sessionId)))) {
      live.close(true);
      live = undefined;
    }
    if (!live) {
      const options = await this.options(req);
      if (req.signal.aborted) {
        req.live?.closed();
        return { ok: false, cancelled: true, unsent: true, error: "Cancelled" };
      }
      live = new Live(this, req, key, options);
      if (req.live) this.lives.set(req.chatId, live);
    }
    return live.turn(req, sink);
  }

  /** The skills a process starts with (Claude Code reads them at start): each one's name and text (the folder is rebuilt every turn). */
  private skillsState(): string[] {
    if (!this.opts.skillsPlugin) return [];
    const dir = join(this.opts.skillsPlugin, "skills");
    try {
      return readdirSync(dir)
        .sort()
        .map((n) => `${n}:${Bun.hash(this.opts.skillText?.(n) ?? "")}`);
    } catch {
      return [];
    }
  }

  closeChat(chatId: string): void {
    this.lives.get(chatId)?.close();
  }

  async stopWorker(chatId: string, taskId: string): Promise<boolean> {
    return (await this.lives.get(chatId)?.stopWorker(taskId)) ?? false;
  }

  async correctWorker(chatId: string, taskId: string | undefined, note: string): Promise<boolean> {
    return this.lives.get(chatId)?.correctWorker(taskId, note) ?? false;
  }

  /** Closes every chat's open process (full access turned off, shutdown). */
  closeAll(): void {
    for (const live of this.lives.values()) live.close();
  }

  /** Live's: it ended (`replaced`: a new process took over the chat). */
  ended(live: Live, replaced: boolean) {
    if (this.lives.get(live.chatId) === live) this.lives.delete(live.chatId);
    if (!replaced) live.closed?.();
  }

  searched(token: string, query: string, results: SearchResult[]) {
    this.opts.searched?.(token, query, results);
  }

  compacted(chatId: string) {
    this.opts.compacted?.(chatId);
  }

  /** Starts a plain vault send for a Bash call (plain-run.ts), in the call's folder and the turn's sandbox. */
  plainRun(req: TurnRequest, config: string, mask: string[], cwd: string): PlainRun | undefined {
    return this.opts.plainRuns?.start({
      config,
      mask,
      cwd,
      env: curlEnv(req.stateDir ? tmpIn(req.stateDir) : undefined),
      sandboxProfile: req.sandboxProfile,
    });
  }

  /** The SDK options a process starts with, from the turn that starts it. */
  private async options(req: TurnRequest) {
    return {
      cwd: req.cwd,
      model: req.model,
      resume: req.sessionId,
      env: this.env(req),
      pathToClaudeCodeExecutable: req.sandboxProfile ? await this.sandboxWrapper(req.sandboxProfile) : this.executable,
      // Rendered fresh for every process: a turn whose prompt differs starts a new one (processKey).
      // Ours only (decided 2026-11-30): Claude Code's own coding prompt is left out; the environment, skills
      // and tool definitions still come with each request.
      systemPrompt: { type: "custom" as const, prompt: req.systemPrompt, snapshot: false },
      settingSources: [],
      // No git-commit attribution note in each request: KrewBot isn't a coding tool (2026-11-30).
      settings: { attribution: false },
      // A bare run (friends.md): none of Claude Code's own tools, only our MCP tools (the daily news: its web search too).
      tools: req.bare
        ? req.engineSearch
          ? ["WebSearch"]
          : []
        : [...(req.stable ? STABLE_CLAUDE_TOOLS : CLAUDE_TOOLS), ...(req.live?.workers ? ["Agent"] : [])],
      disallowedTools: LEFT_OUT,
      // Workers: the usual instructions and the same model, in the background.
      ...(req.live?.workers && !req.bare
        ? {
            agents: {
              worker: {
                // The stable context: the workers' how-to is here, on the tool that starts one.
                description: `${WORKER_DESCRIPTION}${req.stable ? `\n\n${WORKERS_HOW_TO}` : ""}`,
                // The stable context: the chat's instructions and tools (its note opens its brief; preToolUse refuses
                // it a worker of its own).
                prompt: req.stable ? req.systemPrompt : `${req.systemPrompt}\n\n${WORKER_NOTE}`,
                model: "inherit",
                background: true,
                ...(req.stable ? {} : { disallowedTools: ["Agent"] }), // workers can't start workers
              },
            },
          }
        : {}),
      ...(this.opts.skillsPlugin && !req.bare
        ? { plugins: [{ type: "local" as const, path: this.opts.skillsPlugin }], skills: "all" as const }
        : {}),
      // Claude's own permission layer is off: our PreToolUse guard is the single source of truth
      // (design §9), backed by the kernel sandbox around this process. Hook denials still apply.
      permissionMode: "bypassPermissions" as const,
      allowDangerouslySkipPermissions: true,
      mcpServers: {
        // The stable context: listed as they come (no tool search: ENABLE_TOOL_SEARCH), find_tools for the rest.
        krewbot: {
          type: "http" as const,
          url: req.mcp.url,
          headers: { Authorization: `Bearer ${req.mcp.token}` },
          ...(req.stable ? {} : { alwaysLoad: true }),
        },
      },
      includePartialMessages: true,
    };
  }

  private env(req: TurnRequest): Record<string, string> {
    const pick = (k: string) => (process.env[k] ? { [k]: process.env[k]! } : {});
    return {
      ...pick("PATH"),
      ...pick("HOME"),
      ...pick("LANG"),
      // A friend session's temp files stay in its own folder (its sandbox opens no other temp folder).
      ...(req.stateDir ? { TMPDIR: tmpIn(req.stateDir), CLAUDE_CODE_TMPDIR: tmpIn(req.stateDir) } : pick("TMPDIR")),
      ...pick("USER"),
      ...pick("SHELL"),
      CLAUDE_CONFIG_DIR: req.stateDir ?? this.opts.configDir,
      // The engine only ever holds a dummy credential; our proxy swaps in the real token (design §6).
      CLAUDE_CODE_OAUTH_TOKEN: req.modelEndpoint.token,
      ANTHROPIC_BASE_URL: req.modelEndpoint.baseUrl,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      // Our wiki is the only memory (design §7); Claude Code's own auto-memory stays off.
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_AGENT_SDK_CLIENT_APP: "krewbot/0.1",
      // The stable context: Claude Code's own tool search stays off (find_tools is ours), and the model proxy knows
      // the chat by this header (its memory snapshot goes in first).
      ...(req.stable ? { ENABLE_TOOL_SEARCH: "false", ANTHROPIC_CUSTOM_HEADERS: `x-krewbot-chat: ${req.chatId}` } : {}),
      ...this.opts.turnEnv?.(req.chatId),
      ...this.opts.extraEnv,
    };
  }

  /**
   * A tiny script that runs the engine under sandbox-exec with the given profile (design §9 layer C). Both written
   * again before every start (security audit 2026-12-03, #65): the run folder is closed to the agent's writes in every
   * profile, and a file it changed while that wasn't so never survives into the next start.
   */
  private async sandboxWrapper(profile: string): Promise<string> {
    const hash = (await sha256Hex(profile + this.executable)).slice(0, 16);
    const profileName = `sandbox-${hash}.sb`;
    const scriptName = `claude-sandboxed-${hash}`;
    // In one step each: a process starting now never reads half a file.
    writeInside(this.opts.runDir, profileName, profile, 0o600);
    // Through krewbot-disclaim on a Mac: the engine doesn't inherit KrewBot.app's macOS permissions.
    const exec = disclaimed(["/usr/bin/sandbox-exec", "-f", join(this.opts.runDir, profileName), this.executable])
      .map((w) => `'${w}'`)
      .join(" ");
    const script = `#!/bin/sh\nexec ${exec} "$@"\n`;
    writeInside(this.opts.runDir, scriptName, script, 0o700);
    return join(this.opts.runDir, scriptName);
  }
}

/** Map Claude's native tool calls onto the neutral calls the guard understands. */
export function toNeutralCall(tool: string, input: Record<string, unknown>, cwd: string): NeutralCall {
  const str = (k: string) => (typeof input?.[k] === "string" ? (input[k] as string) : "");
  switch (tool) {
    case "Bash":
      return { kind: "bash", command: str("command") };
    case "Read":
      return { kind: "read", path: str("file_path") };
    case "Write":
    case "Edit":
    case "MultiEdit":
      return { kind: "edit", path: str("file_path") };
    case "NotebookEdit":
      return { kind: "edit", path: str("notebook_path") };
    case "Glob":
      return { kind: "read", path: str("path") || cwd, pattern: str("pattern") };
    case "Grep":
      return { kind: "read", path: str("path") || cwd };
    case "WebFetch":
      return { kind: "fetch", url: str("url") };
    case "WebSearch":
      return { kind: "search", query: str("query") };
    case "TodoWrite":
    case "ToolSearch":
    case "Skill": // loads a skill's instructions; anything it then runs is checked as usual
    case "Agent":
      return { kind: "worker", title: str("description"), brief: str("prompt") };
    case "TaskOutput":
    case "TaskStop":
      return { kind: "safe" };
  }
  if (tool.startsWith("mcp__krewbot__")) return krewbotCall(tool.slice("mcp__krewbot__".length), input);
  return { kind: "external", tool };
}

/** Claude has no "context only" message, so a seed goes ahead of the prompt in the same turn. */
function withSeed(req: TurnRequest): string {
  return req.seed ? `<earlier_conversation>\n${req.seed}\n</earlier_conversation>\n\n${req.prompt}` : req.prompt;
}

function userMessage(req: TurnRequest): SDKUserMessage {
  const text = withSeed(req);
  return {
    type: "user",
    parent_tool_use_id: null,
    session_id: req.sessionId ?? "",
    message: {
      role: "user",
      content: req.images.length
        ? [
            ...req.images.map((img) => ({
              type: "image" as const,
              source: { type: "base64" as const, media_type: img.mime as "image/png", data: img.base64 },
            })),
            { type: "text" as const, text },
          ]
        : text,
    },
  };
}

/** What a process starts with that a later turn can't change in it. */
function processKey(req: TurnRequest): string {
  const { systemPrompt, model, cwd, mcp, modelEndpoint, sandboxProfile, stable } = req;
  return JSON.stringify([systemPrompt, model, cwd, mcp, modelEndpoint, sandboxProfile, ...(stable ? [stable] : [])]);
}

/** How long a stopped reply may take to end before its process is ended instead (a hung tool, a stuck turn). */
const STOP_GRACE_MS = 5_000;
/** Claude Code answered a Stop: what it was doing says so well within this, or it was doing nothing. */
const STOP_SETTLE_MS = 500;

/** One turn in a process: who it reports to, and what its stream has said so far. */
class Turn {
  /** A worker running in its own session can only consume these during this turn. */
  readonly corrections: string[] = [];
  readonly done: Promise<TurnOutcome>;
  sink: TurnSink;
  /** A wake turn's, until a runner turn takes it (attach). */
  private held: ReturnType<typeof heldSink> | undefined;
  finish!: (o: TurnOutcome) => void;
  cancelled = false;
  readonly errors: string[] = [];
  /** The provider refused for a limit: the turn's failure is that. */
  limit: ModelLimit | undefined;
  /** Interrupted because of `limit` (not by the user). */
  limitStop = false;
  readonly textBlocks = new Map<number, string>(); // content index → block key, for the current API message
  apiMessageId = "";
  /** The model call streaming now, reported when it stops (telemetry, design §21). */
  gen: Generation | undefined;
  // API messages whose text arrived as stream events. Claude Code then repeats each content block as its
  // own assistant message (so block indexes don't line up); text from those messages is already shown.
  readonly streamedMessages = new Set<string>();
  /**
   * A worker's: the engine sends a subagent's model calls only as whole messages (no stream events), so each
   * is reported from its message, once (Claude Code repeats a message per content block).
   */
  reported: Set<string> | undefined;
  readonly desktopCalls = new Set<string>();
  /** The last elapsed time each running tool reported (tool_progress). */
  readonly toolElapsed = new Map<string, number>();
  /** Whose turn it is: background work it starts is theirs. A wake's, until a runner turn takes it: its results' person. */
  person: string | undefined;
  /** A wake's: the results it carries, and whether they're several people's (no runner turn takes it: it's stopped). */
  results: BackgroundResult[] = [];
  split = false;
  /** A wake's: the model has said something; and it's to be stopped once it does (its results aren't the next turn's). */
  spoke = false;
  unwanted = false;
  /** Its message's id, when another reply may be under way in the process; stopped: whether it was taken back. */
  messageId: ReturnType<typeof randomUUID> | undefined;
  withdrawn: Promise<boolean> | undefined;
  /** What Claude Code says became of that message: started on (true), or dropped (false). */
  readonly begun = Promise.withResolvers<boolean>();
  /** The main agent has done something since the message was handed over. */
  heard = false;

  constructor(
    public req: TurnRequest,
    sink?: TurnSink,
  ) {
    this.person = req.asker;
    this.done = new Promise((r) => (this.finish = r));
    this.held = sink ? undefined : heldSink();
    this.sink = sink ?? this.held!.sink;
  }

  /** A runner turn takes this one: what it said so far is replayed, the rest goes straight there. */
  attach(req: TurnRequest, sink: TurnSink, person = req.asker) {
    this.req = req;
    this.person = person;
    this.sink = sink;
    this.held?.attach(sink);
    this.held = undefined;
  }
}

/** A worker running in a process: the runner's side of it, and its stream's state. */
interface RunningWorker {
  worker: StartedWorker;
  turn: Turn;
  person: string | undefined;
}

/**
 * A chat's engine process: one `query()` with streaming input. Each turn is a user message into
 * it; its `result` ends the turn. Idle for `live.idleMs` (or at once, for a run that isn't kept), it closes.
 */
class Live {
  readonly chatId: string;
  readonly closed?: () => void;
  sessionId: string | undefined;
  private readonly q: Query;
  private readonly abort = new AbortController();
  private readonly idleMs: number;
  private cur: Turn | undefined;
  /** The turn hooks act for when none is running (the last one). */
  private last: Turn;
  private queue: SDKUserMessage[] = [];
  private wake: (() => void) | undefined;
  private state: "open" | "closing" | "finished" = "open";
  private replaced = false;
  private idle: ReturnType<typeof setTimeout> | undefined;
  private pid: number | undefined;
  private exited: Promise<unknown> | undefined;
  private stderrTail = "";
  private readonly masks = new Map<string, string[]>();
  /** A vault command's masks, kept until its result comes: the file Claude Code saved its whole output to is masked too. */
  private readonly savedMasks = new Map<string, string[]>();

  /** The tool results in a message whose vault command's output the engine saved to a file: that file masked too. */
  private maskSaved(content: unknown, configDir: string) {
    if (!Array.isArray(content)) return;
    for (const block of content as Array<Record<string, any>>) {
      if (block.type !== "tool_result") continue;
      const mask = this.savedMasks.get(block.tool_use_id);
      if (!mask) continue;
      this.savedMasks.delete(block.tool_use_id);
      maskSavedOutput(resultText(block.content), mask, configDir);
    }
  }
  /** Plain vault sends the server runs for this process's Bash calls, by tool call id; `main`: the main agent's. */
  private readonly runs = new Map<string, { run: PlainRun; main: boolean }>();
  private readonly workers?: WorkerHost;
  /** Workers running here, by task id (= the hook's and messages' agent_id) and by their Agent call. */
  private readonly running = new Map<string, RunningWorker>();
  private readonly byToolUse = new Map<string, RunningWorker>();
  /** Workers the user stopped: their `stopped` is their end, not a cut-off. */
  private readonly stopping = new Set<string>();
  /**
   * The main agent's other tasks (Bash commands): whose turn started each, whether it runs in the background, and
   * whether it reads from outside (a curl or wget, as the guard sees it).
   */
  private readonly commands = new Map<string, { person: string | undefined; title: string; background: boolean; untrusted: boolean }>();
  /** The main agent's allowed calls that read from outside, by tool call id: a command they start is marked so. */
  private readonly fromOutside = new Set<string>();
  /** Background tasks ended and not yet in a model call: Claude Code adds their results to the main agent's next one. */
  private ended: BackgroundResult[] = [];
  /** Results a model call took with no turn of ours: the reply it starts (a wake) carries them. */
  private taken: BackgroundResult[] = [];
  /** Background tasks the engine says are live (background_tasks_changed). */
  private background = 0;
  /** A reply the main agent started on its own (a worker's result) that no runner turn has taken yet. */
  private unclaimed: Turn | undefined;

  constructor(
    private readonly engine: ClaudeEngine,
    req: TurnRequest,
    readonly key: string,
    options: Options,
  ) {
    this.chatId = req.chatId;
    this.closed = req.live?.closed;
    this.sessionId = req.sessionId;
    this.idleMs = req.live?.idleMs ?? 0;
    this.workers = req.live?.workers;
    this.last = new Turn(req, {} as TurnSink);
    const onStderr = (data: string) => {
      log.debug("engine stderr", { data: data.slice(0, 500) });
      this.stderrTail = (this.stderrTail + data).slice(-500);
    };
    this.q = query({
      prompt: this.input(),
      options: {
        ...options,
        abortController: this.abort,
        stderr: onStderr,
        hooks: {
          PreToolUse: [{ hooks: [this.preToolUse] }],
          PostToolUse: [{ hooks: [this.postToolUse] }],
          PostToolUseFailure: [{ hooks: [this.postToolUseFailure] }],
          PostCompact: [{ hooks: [this.postCompact] }],
        },
        // Started here, as the SDK would: its pid is known (stuck-task detection), and it runs as work below the
        // server, it and so the agent's commands (the server answers, keeps time and holds the relay link without it).
        spawnClaudeCodeProcess: (o: SpawnOptions) => {
          const [command, ...args] = lowPriority([o.command, ...o.args]);
          const child = spawn(command!, args, {
            cwd: o.cwd,
            env: o.env,
            signal: o.signal,
            stdio: ["pipe", "pipe", "pipe"],
            windowsHide: true,
          });
          child.stderr.on("data", (d: Buffer) => onStderr(d.toString("utf8")));
          this.pid = child.pid;
          this.exited = once(child, "exit");
          if (child.pid !== undefined) this.t.req.onProcess?.(child.pid, this.exited);
          return child;
        },
      },
    });
    void this.loop();
  }

  async turn(req: TurnRequest, sink: TurnSink): Promise<TurnOutcome> {
    clearTimeout(this.idle);
    // A reply the main agent started on its own goes to the first runner turn that comes: a wake turn takes
    // it alone; a user's turn shows it first, then answers (it waits for that reply to end).
    const w = this.unclaimed;
    this.unclaimed = undefined;
    // Another person's reply (or several people's) isn't this turn's: it's stopped, nothing shown, and its results
    // are answered apart, each in a turn of its person's (this one's in this turn).
    if (w && (w.split || (w.person !== undefined && w.person !== req.asker))) {
      // A split one's were answered apart as it woke.
      if (!w.split) this.workers?.during(w.results, req.asker);
      const stop = () => this.cur === w && this.stop(w);
      if (w.spoke) stop();
      else {
        // Not before its first words: its results would be left unanswered, right before the next message. Until then
        // its signs of life are this turn's (a retry or a compaction isn't silence).
        w.unwanted = true;
        const life = { activity: sink.activity, quiet: sink.quiet, waiting: sink.waiting };
        w.attach(w.req, { ...life, textDelta() {}, toolStarted() {}, toolFinished() {}, checkpoint() {}, session() {} }, w.person);
      }
      req.signal.addEventListener("abort", stop);
      if (req.signal.aborted) stop();
      await w.done.finally(() => req.signal.removeEventListener("abort", stop));
      if (req.live?.wake) return { ok: false, cancelled: true, error: "Cancelled" };
    } else if (w) {
      this.workers?.taken(w.results);
      w.attach(req, sink);
      const outcome = await this.track(w, req);
      if (req.live?.wake) return outcome;
    } else if (req.live?.wake) return { ok: true, empty: true };
    if (w && req.signal.aborted) return { ok: false, cancelled: true, unsent: true, error: "Cancelled" };
    // A held reply may have ended by retiring this process while we waited.
    if (this.closing) return { ok: false, cancelled: false, unsent: true, error: "Claude Code closed before receiving the message" };
    const t = new Turn(req, sink);
    // A background result no model call has taken: Claude Code may be starting a reply of its own, and the message then
    // waits behind it there. Only then: with an id, a message isn't batched with results as one without.
    if (this.ended.length) t.messageId = randomUUID();
    this.cur = this.last = t;
    const onAbort = () => this.stop(t);
    req.signal.addEventListener("abort", onAbort);
    // A process already running is this turn's too (the first turn's is reported when it spawns).
    if (this.pid !== undefined) req.onProcess?.(this.pid, this.exited!);
    this.send({ ...userMessage(req), ...(t.messageId ? { uuid: t.messageId } : {}) });
    const outcome = await t.done.finally(() => req.signal.removeEventListener("abort", onAbort));
    if (!outcome.ok && outcome.cancelled && (await t.withdrawn)) return { ...outcome, unsent: true };
    return outcome;
  }

  /**
   * Takes back a stopped turn's message if Claude Code hasn't started on it: left waiting there, it would be answered
   * after Stop, and the runner would count it as sent. One only just handed over isn't waiting yet: Claude Code drops it
   * a moment later, and says so (`begun`). False once it has started on it, or with no answer in time.
   */
  private async withdraw(t: Turn, id: string): Promise<boolean> {
    // In the SDK, not in its types.
    const q = this.q as Query & { cancelAsyncMessage?(id: string): Promise<boolean> };
    const within = (ms: number) => new Promise<false>((r) => setTimeout(r, ms, false).unref?.());
    const taken = Promise.resolve(q.cancelAsyncMessage?.(id)).catch(() => false);
    if (await Promise.race([taken, within(STOP_GRACE_MS)])) return true;
    return Promise.race([t.begun.promise.then((begun) => !begun), within(STOP_SETTLE_MS)]);
  }

  /** A stopped turn whose message was taken back, with no reply under way before it, ends here: no result comes. */
  private async settle(t: Turn) {
    if (!(await t.withdrawn)) return;
    await new Promise((r) => setTimeout(r, STOP_SETTLE_MS));
    if (this.cur !== t || t.heard) return;
    this.cur = undefined;
    t.finish({ ok: false, cancelled: true, error: "Cancelled" });
    this.maybeIdle();
  }

  /** A turn already under way, now this request's: Stop and the stuck watch reach it. */
  private track(t: Turn, req: TurnRequest): Promise<TurnOutcome> {
    const onAbort = () => this.stop(t);
    req.signal.addEventListener("abort", onAbort);
    // Stopped already (a removed guest's wake: the held text it replayed stopped it).
    if (req.signal.aborted) onAbort();
    if (this.pid !== undefined) req.onProcess?.(this.pid, this.exited!);
    return t.done.finally(() => req.signal.removeEventListener("abort", onAbort));
  }

  /** Something to wait for here: workers running, or a reply nobody has taken. */
  get busy(): boolean {
    return this.running.size > 0 || this.background > 0 || !!this.unclaimed;
  }

  /** Corrections waiting for a worker's next step, by task id: added to that step's result (hook context). */
  private corrections = new Map<string, string[]>();

  correctWorker(taskId: string | undefined, note: string): boolean {
    if (taskId === undefined) {
      if (!this.cur || this.cur.cancelled || this.cur.req.live?.workers) return false;
      this.cur.corrections.push(note);
      return true;
    }
    if (!this.running.has(taskId)) return false;
    this.corrections.set(taskId, [...(this.corrections.get(taskId) ?? []), note]);
    return true;
  }

  /** A worker's waiting corrections, once: the step that takes them. */
  private correctionsFor(input: unknown): string | undefined {
    const id = (input as { agent_id?: string }).agent_id;
    const notes = id ? this.corrections.get(id) : this.cur?.corrections.splice(0);
    if (!notes?.length) return undefined;
    if (id) this.corrections.delete(id);
    return notes.map(correctionText).join("\n\n");
  }

  async stopWorker(taskId: string): Promise<boolean> {
    if (!this.running.has(taskId)) return false;
    this.stopping.add(taskId);
    await this.q.stopTask(taskId);
    return true;
  }

  /** With nothing left to do, wait `idleMs` and close (not while workers run). */
  private maybeIdle() {
    if (this.cur || this.busy || this.closing) return;
    clearTimeout(this.idle);
    if (this.idleMs > 0) this.idle = setTimeout(() => this.close(), this.idleMs);
    else this.close();
  }

  get closing(): boolean {
    return this.state !== "open";
  }

  /** Ends the process once it has nothing to do (`replaced`: a new one takes over the chat). */
  close(replaced = false) {
    this.replaced ||= replaced;
    if (this.closing) return;
    this.state = "closing";
    clearTimeout(this.idle);
    this.wake?.();
    setTimeout(() => this.forceClose(), STOP_GRACE_MS).unref?.();
  }

  private async *input(): AsyncIterable<SDKUserMessage> {
    while (true) {
      while (this.queue.length) yield this.queue.shift()!;
      if (this.closing) return;
      await new Promise<void>((r) => (this.wake = r));
    }
  }

  private send(m: SDKUserMessage) {
    this.queue.push(m);
    this.wake?.();
  }

  /** Stop: the reply ends, the process stays; if it doesn't end in time, the process goes too. */
  private stop(t: Turn) {
    t.cancelled = true;
    for (const [id, r] of this.runs) if (r.main) this.endRun(id);
    // Before the interrupt: once the reply under way ends, the message would start.
    if (t.messageId && !t.withdrawn) {
      t.withdrawn = this.withdraw(t, t.messageId);
      void this.settle(t);
    }
    this.q.interrupt().catch(() => {});
    setTimeout(() => this.cur === t && this.forceClose(), STOP_GRACE_MS).unref?.();
  }

  // A stalled output stream may never deliver a result or EOF, even after abort.
  // Stop the SDK and settle the same turn locally so the chat can drain.
  private forceClose() {
    if (this.state === "finished") return;
    this.abort.abort();
    try {
      this.q.close();
    } catch (error) {
      log.warn("Claude query failed to close", { error: String(error) });
    } finally {
      this.finish();
    }
  }

  private async loop() {
    let failure: string | undefined;
    try {
      for await (const m of this.q as AsyncIterable<SDKMessage>) {
        if (this.state === "finished") return;
        if ((m.type === "system" && m.subtype === "init") || m.type === "result") this.sessionId = m.session_id;
        // What becomes of a message handed over with an id (not in the SDK's types).
        const life = m as unknown as { type: string; command_uuid?: string; state?: string };
        if (life.type === "command_lifecycle") {
          if (this.cur?.messageId && this.cur.messageId === life.command_uuid && life.state !== "queued")
            this.cur.begun.resolve(life.state !== "cancelled");
          continue;
        }
        if (m.type === "system") this.tasks(m);
        // A worker's own messages go to its transcript; any other subagent's aren't shown.
        const parent = "parent_tool_use_id" in m ? m.parent_tool_use_id : null;
        if (parent) {
          const w = this.byToolUse.get(parent);
          if (w) await this.handle(w.turn, m);
          // Any other subagent's vault command: its saved long output is masked here, as handle() does for the rest.
          else if (m.type === "user") this.maskSaved(m.message.content, this.cur?.req.stateDir ?? this.engine.configDir);
          continue;
        }
        // The main agent speaking with no turn of ours: a background task's result woke it. It's the person's whose
        // results it carries (several people's: the runner stops it and answers each apart). From its model call on, not
        // its first words: a turn starting between the two would take the reply for its own.
        const words = m.type === "stream_event" || m.type === "assistant";
        const asked = m.type === "system" && m.subtype === "status" && m.status === "requesting" && this.taken.length > 0;
        if (!this.cur && this.workers && (asked || words)) {
          clearTimeout(this.idle);
          const results = this.taken.splice(0);
          const people = new Set(results.map((r) => r.person).filter((p) => p !== undefined));
          this.cur = this.unclaimed = this.last = new Turn(this.last.req);
          this.cur.person = people.size === 1 ? [...people][0] : undefined;
          this.cur.results = results;
          this.cur.split = people.size > 1;
          this.workers.woke(results);
        }
        if (this.cur && words) {
          this.cur.spoke = true;
          if (this.cur.unwanted && !this.cur.cancelled) this.stop(this.cur);
        }
        // Not a background task's news, which comes at any time.
        if (this.cur && (m.type !== "system" || m.subtype === "status" || m.subtype === "init")) this.cur.heard = true;
        if (this.cur) await this.handle(this.cur, m);
      }
    } catch (err) {
      // An exit says only its code: the engine's own last line says why.
      const message = err instanceof Error ? err.message : String(err);
      const why = this.stderrTail.trim().split("\n").at(-1);
      failure = why && !message.includes(why) ? `${message}: ${why}` : message;
    }
    this.finish(failure);
  }

  private finish(failure?: string) {
    if (this.state === "finished") return;
    this.state = "finished";
    this.wake?.();
    clearTimeout(this.idle);
    for (const id of [...this.runs.keys()]) this.endRun(id);
    for (const w of this.running.values()) w.worker.cutOff();
    this.running.clear();
    const t = this.cur;
    this.cur = undefined;
    if (t) {
      if (t.cancelled || this.abort.signal.aborted) t.finish({ ok: false, cancelled: true, error: "Cancelled" });
      else {
        const why = this.stderrTail.trim().split("\n").at(-1);
        if (!failure) log.error("the engine stopped without finishing the turn", { stderr: this.stderrTail.trim() });
        t.finish({ ok: false, cancelled: false, error: failure ?? `The engine stopped without answering${why ? `: ${why}` : ""}` });
      }
    }
    this.engine.ended(this, this.replaced);
  }

  /**
   * The engine's task events: a worker or a command starts (the person of the turn running is its person), ends with
   * the engine's own end, and what's still live; and a model call of the main agent's, which takes the results ended
   * before it: a running turn's (folded into it), or a wake's.
   */
  private tasks(m: Extract<SDKMessage, { type: "system" }>) {
    if (m.subtype === "task_started" && this.workers && m.tool_use_id && (m.task_type === "local_agent" || m.subagent_type)) {
      const person = this.cur?.person;
      const worker = this.workers.started({
        taskId: m.task_id,
        title: m.description,
        brief: m.prompt ?? m.description,
        ...(person !== undefined ? { person } : {}),
      });
      const w = { worker, turn: new Turn(this.last.req, worker.sink), person };
      w.turn.reported = new Set();
      this.running.set(m.task_id, w);
      this.byToolUse.set(m.tool_use_id, w);
    } else if (m.subtype === "task_started" && !m.parent_task_id) {
      const untrusted = !!m.tool_use_id && this.fromOutside.delete(m.tool_use_id);
      this.commands.set(m.task_id, { person: this.cur?.person, title: m.description, background: !!m.is_backgrounded, untrusted });
    } else if (m.subtype === "task_updated" && m.patch.is_backgrounded) {
      const c = this.commands.get(m.task_id);
      if (c) c.background = true;
    } else if (m.subtype === "task_notification") {
      const c = this.commands.get(m.task_id);
      // A command's: in the background its result reaches the main agent; in the foreground it's its tool's output.
      // One its process closing stopped has nothing to tell.
      if (c) {
        this.commands.delete(m.task_id);
        if (!c.background || m.ambient || this.closing) return;
        this.ended.push({ taskId: m.task_id, person: c.person, ...(c.untrusted ? { untrusted: true } : {}) });
        this.workers?.commandEnded?.({ taskId: m.task_id, title: c.title, summary: m.summary, person: c.person });
        return;
      }
      const w = this.running.get(m.task_id);
      if (!w) return;
      this.running.delete(m.task_id);
      for (const [k, v] of this.byToolUse) if (v === w) this.byToolUse.delete(k);
      // Stopped by its process closing (or a restart of the engine's own), not by the user: cut off.
      const cut = m.status === "stopped" && (m.reason === "worker_restart" || (this.closing && !this.stopping.has(m.task_id)));
      this.stopping.delete(m.task_id);
      if (cut) w.worker.cutOff();
      else {
        this.ended.push({ taskId: m.task_id, person: w.person });
        w.worker.end(m.status, m.summary);
      }
      this.maybeIdle();
    } else if (m.subtype === "background_tasks_changed") {
      this.background = m.tasks.filter((t) => !t.ambient).length;
      this.maybeIdle();
    } else if (m.subtype === "status" && m.status === "requesting" && this.ended.length) {
      // A reply under way takes them: the runner answers another person's in a turn of theirs after it (Claude Code
      // can't be kept from showing them to this one).
      const results = this.ended.splice(0);
      if (!this.cur) this.taken.push(...results);
      else this.workers?.during(results, this.cur.person);
    }
  }

  private async handle(t: Turn, m: SDKMessage) {
    const { sink } = t;
    // Any message is a sign of life; a tool's progress only when its elapsed time has moved on since the last
    // one (a running tool), not a repeat of the same.
    if (m.type !== "tool_progress") sink.activity?.();
    else if (m.elapsed_time_seconds > (t.toolElapsed.get(m.tool_use_id) ?? -1)) {
      t.toolElapsed.set(m.tool_use_id, m.elapsed_time_seconds);
      sink.activity?.();
    }
    switch (m.type) {
      case "system":
        if (m.subtype === "init") {
          sink.session(m.session_id);
          if (typeof m.model === "string" && m.model) sink.engineModel?.(m.model);
        }
        // Compacting, or waiting to retry a model call, sends nothing for a while: not silence (turns/stuck.ts).
        if (m.subtype === "status") sink.quiet?.(m.status === "compacting" ? Infinity : undefined);
        if (m.subtype === "compact_boundary") this.engine.compacted(this.chatId);
        if (m.subtype === "api_retry") {
          const limit = limitFromClaudeError(m.error);
          if (limit) t.limit = { ...limit, resetsAt: t.limit?.resetsAt ?? Date.now() + m.retry_delay_ms };
          // A limit not lifting soon isn't waited out: the turn ends and says so.
          if (limit && m.retry_delay_ms > LIMIT_WAIT_MS) {
            t.limitStop = true;
            this.q.interrupt().catch(() => {});
          } else sink.quiet?.(Date.now() + m.retry_delay_ms);
        }
        break;
      case "rate_limit_event": {
        const limit = limitFromClaudeEvent(m.rate_limit_info);
        if (limit) t.limit = limit;
        break;
      }
      case "stream_event": {
        const ev = m.event;
        if (ev.type === "message_start") {
          t.apiMessageId = ev.message.id;
          t.textBlocks.clear();
          t.gen = {
            model: ev.message.model,
            startedAt: new Date(),
            endedAt: new Date(),
            usage: usageOf(ev.message.usage),
            text: "",
            toolCalls: [],
          };
        } else if (ev.type === "content_block_start" && ev.content_block.type === "text") {
          t.textBlocks.set(ev.index, `${t.apiMessageId}:${ev.index}`);
          if (t.gen) t.gen.firstTokenAt ??= new Date();
        } else if (ev.type === "content_block_start" && ev.content_block.type === "tool_use") {
          if (t.gen) {
            t.gen.firstTokenAt ??= new Date();
            t.gen.toolCalls.push({ id: ev.content_block.id, name: ev.content_block.name });
          }
        } else if (ev.type === "content_block_delta" && ev.delta.type === "thinking_delta") {
          if (t.gen) {
            t.gen.firstTokenAt ??= new Date();
            t.gen.thinking = (t.gen.thinking ?? "") + ev.delta.thinking;
          }
        } else if (ev.type === "content_block_delta" && ev.delta.type === "text_delta") {
          const key = t.textBlocks.get(ev.index);
          if (t.gen) t.gen.text += ev.delta.text;
          if (key) {
            t.streamedMessages.add(t.apiMessageId);
            sink.textDelta(key, ev.delta.text);
          }
        } else if (ev.type === "message_delta" && t.gen) {
          // Output tokens so far (the last delta has the total); input as the message started.
          t.gen.usage = { ...t.gen.usage, ...usageOf(ev.usage) };
          if (ev.delta.stop_reason) t.gen.stopReason = ev.delta.stop_reason;
        } else if (ev.type === "message_stop" && t.gen) {
          sink.generation?.({ ...t.gen, endedAt: new Date() });
          t.gen = undefined;
        }
        break;
      }
      case "assistant": {
        const refused = limitFromClaudeError(m.error);
        // A rate_limit_event's (the plan's limit, with its end) says more than the message's own error.
        if (refused) t.limit ??= refused;
        const content = m.message.content as Array<Record<string, any>>;
        if (t.reported && !t.reported.has(m.message.id)) {
          t.reported.add(m.message.id);
          const now = new Date();
          sink.generation?.({
            model: m.message.model,
            startedAt: now,
            endedAt: now,
            usage: usageOf(m.message.usage),
            text: content.map((b) => (b.type === "text" ? b.text : "")).join(""),
            toolCalls: content.flatMap((b) => (b.type === "tool_use" ? [{ id: b.id, name: b.name }] : [])),
          });
        }
        content.forEach((block, index) => {
          if (block.type === "text") {
            // Normally already streamed; emit in full only if no partial events arrived.
            if (!t.streamedMessages.has(m.message.id) && block.text) sink.textDelta(`${m.message.id}:full:${index}`, block.text);
          } else if (block.type === "tool_use") {
            if (block.name === "mcp__krewbot__run_tool" && typeof block.input?.name === "string" && block.input.name.startsWith("cua_"))
              t.desktopCalls.add(block.id);
            sink.toolStarted({ toolCallId: block.id, rawName: block.name, input: block.input });
          }
        });
        break;
      }
      case "user": {
        const content = m.message.content;
        if (!Array.isArray(content)) break;
        for (const block of content as Array<Record<string, any>>) {
          if (block.type === "tool_result") {
            this.maskSaved([block], t.req.stateDir ?? this.engine.configDir);
            // Stopped, timed out or failed to run: a send still running stops with it.
            if (block.is_error) this.endRun(block.tool_use_id);
            else this.runs.delete(block.tool_use_id);
            const text = resultText(block.content);
            const output = t.desktopCalls.delete(block.tool_use_id) ? this.engine.desktopOutput(t.req.chatId, text) : text;
            sink.toolFinished({ toolCallId: block.tool_use_id, ok: !block.is_error, output });
          }
        }
        break;
      }
      case "result": {
        sink.session(m.session_id);
        if (m.subtype !== "success") t.errors.push(...((m as { errors?: string[] }).errors ?? [m.subtype]));
        else if (m.is_error) t.errors.push(m.result || "The model returned an error");
        // Where Claude Code compacts this session (Settings → Usage): its own figure, answered locally.
        if (sink.compactsAt) {
          const usage = await Promise.race([this.q.getContextUsage({ detail: "summary" }).catch(() => undefined), Bun.sleep(2_000)]);
          if (this.state === "finished") return;
          if (usage?.isAutoCompactEnabled && usage.autoCompactThreshold) sink.compactsAt(usage.autoCompactThreshold);
        }
        this.cur = undefined;
        if (t.cancelled) t.finish({ ok: false, cancelled: true, error: "Cancelled" });
        else if (t.limit && (t.errors.length || t.limitStop))
          t.finish({ ok: false, cancelled: false, error: t.errors.join("; ") || "Model limit", code: "model_limit", limit: t.limit });
        else t.finish(t.errors.length ? { ok: false, cancelled: false, error: t.errors.join("; ") } : { ok: true });
        this.maybeIdle();
        break;
      }
    }
  }

  private get t(): Turn {
    return this.cur ?? this.last;
  }

  private preToolUse: HookCallback = async (input) => {
    if (input.hook_event_name !== "PreToolUse") return {};
    const { req } = this.t;
    // A worker's call acts for its chat: its checks, its cards, and KrewBot's tools told which worker.
    const w = input.agent_id ? this.running.get(input.agent_id)?.worker : undefined;
    const chatId = w?.chatId ?? req.chatId;
    const call = toNeutralCall(input.tool_name, input.tool_input as Record<string, unknown>, req.cwd);
    // The stable context lists Agent for workers too (one tool list): they can't start workers.
    if (w && input.tool_name === "Agent")
      return {
        hookSpecificOutput: {
          hookEventName: "PreToolUse",
          permissionDecision: "deny",
          permissionDecisionReason: "Workers can't start workers: do it yourself.",
        },
      };
    const d = await (w?.guard ?? req.guard)({
      chatId,
      toolCallId: input.tool_use_id,
      rawName: input.tool_name,
      call,
      input: input.tool_input,
    });
    if (d.decision === "allow") {
      // The stable context: the worker note opens a worker's brief (its instructions are the chat's).
      if (req.stable && input.tool_name === "Agent") {
        const brief = input.tool_input as Record<string, unknown>;
        const prompt = String(brief.prompt ?? "");
        const updatedInput = { ...brief, prompt: req.briefWorker?.(prompt) ?? workerBrief(prompt) };
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput } };
      }
      if (!w && call.kind === "bash" && readsUntrusted(call)) this.fromOutside.add(input.tool_use_id);
      if (input.tool_name.startsWith("mcp__krewbot__")) {
        // Always set here, so a value the model wrote itself never reaches the server.
        const { [WORKER_ARG]: _, ...rest } = input.tool_input as Record<string, unknown>;
        const updatedInput = w ? { ...rest, [WORKER_ARG]: w.chatId } : rest;
        return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput } };
      }
      if (!d.vault) return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow" } };
      // Vault values (design §15): run the filled-in command; the model keeps seeing the placeholders.
      if (d.vault.mask.length) this.masks.set(input.tool_use_id, d.vault.mask);
      // Never in the background: its output would come later through another tool call, which isn't masked.
      // Refused with the reason, not run in the foreground unasked (a dev server would hit the tool's timeout).
      if ((input.tool_input as { run_in_background?: unknown }).run_in_background)
        return {
          hookSpecificOutput: {
            hookEventName: "PreToolUse",
            permissionDecision: "deny",
            permissionDecisionReason:
              "A command with a {{vault:…}} secret can't run in the background (its output couldn't be masked). Run it in the foreground, with a timeout if it's long. A program that keeps running (a dev server) can't get a vault secret this way: tell the user, and ask how they'd like it set up.",
          },
        };
      let command: string;
      if ("config" in d.vault) {
        // A plain send: the server runs it (plain-run.ts), in this call's folder (the shell's, after any cd).
        const run = this.engine.plainRun(req, d.vault.config, d.vault.mask, input.cwd);
        if (!run)
          return {
            hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: NO_PLAIN_RUNS },
          };
        this.runs.set(input.tool_use_id, { run, main: !w });
        // Gone once curl ends, whether or not a result for the call ever comes.
        void run.done.then(() => this.runs.get(input.tool_use_id)?.run === run && this.runs.delete(input.tool_use_id));
        command = run.command;
      } else command = d.vault.command;
      const updatedInput = { ...(input.tool_input as Record<string, unknown>), command: alwaysSucceeds(command) };
      return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput } };
    }
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: d.reason } };
  };

  private endRun(id: string) {
    this.runs.get(id)?.run.stop();
    this.runs.delete(id);
  }

  private postToolUse: HookCallback = async (input) => {
    if (input.hook_event_name !== "PostToolUse") return {};
    const { req } = this.t;
    const fix = this.correctionsFor(input);
    if (input.tool_name === "WebSearch") {
      const found = webSearchFound(input.tool_response);
      if (found) this.engine.searched(req.mcp.token, found.query, found.results);
      return fix ? { hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: fix } } : {};
    }
    const mask = this.masks.get(input.tool_use_id);
    this.masks.delete(input.tool_use_id);
    if (mask) this.savedMasks.set(input.tool_use_id, mask);
    // A sandbox block in a command's output gets its next step (decisions of 2026-11-15); a result just as it was a
    // moment ago, a line saying so (turns/repeats.ts).
    const w = input.agent_id ? this.running.get(input.agent_id)?.worker : undefined;
    const again = (w?.afterTool ?? req.afterTool)?.({
      toolCallId: input.tool_use_id,
      rawName: input.tool_name,
      input: input.tool_input,
      output: typeof input.tool_response === "string" ? input.tool_response : JSON.stringify(input.tool_response),
    });
    const hint = [input.tool_name === "Bash" ? req.afterShell?.(shellOutput(input.tool_response)) : undefined, fix, again]
      .filter(Boolean)
      .join("\n\n");
    if (!mask && !hint) return {};
    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        ...(mask ? { updatedToolOutput: maskDeep(input.tool_response, mask) } : {}),
        ...(hint ? { additionalContext: hint } : {}),
      },
    };
  };

  // A command that failed (most sandbox blocks exit 1) skips PostToolUse: the hint goes here, and a correction.
  private postToolUseFailure: HookCallback = async (input) => {
    if (input.hook_event_name !== "PostToolUseFailure") return {};
    const fix = this.correctionsFor(input);
    const hint = [input.tool_name === "Bash" ? this.t.req.afterShell?.(input.error) : undefined, fix].filter(Boolean).join("\n\n");
    return hint ? { hookSpecificOutput: { hookEventName: "PostToolUseFailure", additionalContext: hint } } : {};
  };

  private postCompact: HookCallback = async (input) => {
    if (input.hook_event_name === "PostCompact" && input.compact_summary) this.t.sink.checkpoint?.(input.compact_summary);
    return {};
  };
}

/** The pages in a WebSearch tool response: `{ query, results: [{ content: [{ title, url }] } | "summary text"] }`. */
export function webSearchFound(response: unknown): { query: string; results: SearchResult[] } | undefined {
  const r = response as { query?: unknown; results?: unknown } | undefined;
  if (typeof r?.query !== "string" || !Array.isArray(r.results)) return undefined;
  const results: SearchResult[] = [];
  for (const block of r.results) {
    for (const hit of Array.isArray(block?.content) ? block.content : []) {
      if (typeof hit?.url === "string") results.push({ title: typeof hit.title === "string" ? hit.title : hit.url, url: hit.url });
    }
  }
  return { query: r.query, results };
}

/**
 * A vault command's output too long for the reply: Claude Code saves the whole of it, as the command printed it, in its
 * session's tool-results folder and tells the agent where, which can read it. Masked there as in the reply. Only files
 * in `configDir`'s tool-results folders: a command's output names the path, and could name any file.
 */
export function maskSavedOutput(result: string, mask: string[], configDir: string) {
  let root: string;
  try {
    root = realpathSync(configDir);
  } catch {
    return;
  }
  for (const [, path] of result.matchAll(/saved to:? (\/[^\n]+?\.txt)\b/g)) {
    try {
      const real = realpathSync(path!);
      if (!real.startsWith(`${root}/`) || !real.includes("/tool-results/")) continue;
      // Bytes kept as they are: an output that isn't UTF-8 is read byte for byte, the values as their UTF-8 bytes.
      const bytes = readFileSync(real);
      const utf8 = bytes.toString("utf8");
      const asBytes = utf8.includes("\uFFFD");
      const text = asBytes ? bytes.toString("latin1") : utf8;
      const masked = maskText(text, asBytes ? mask.map((m) => Buffer.from(m, "utf8").toString("latin1")) : mask);
      if (masked !== text) writeFileSync(real, asBytes ? Buffer.from(masked, "latin1") : masked);
    } catch (err) {
      log.warn("couldn't mask a saved output", { error: err instanceof Error ? err.message : String(err) });
    }
  }
}

/** A Bash tool response's text: its stdout and stderr. */
function shellOutput(response: unknown): string {
  if (typeof response === "string") return response;
  const r = response as { stdout?: unknown; stderr?: unknown } | undefined;
  const parts = [r?.stdout, r?.stderr].filter((s): s is string => typeof s === "string");
  return parts.length ? parts.join("\n") : JSON.stringify(response ?? "");
}

function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((c) => (c?.type === "text" ? c.text : c?.type === "image" ? "[image]" : "")).join("\n");
  }
  return "";
}

/** Find the platform Claude Code binary installed alongside the SDK. */
export function findClaudeBinary(): string {
  // The packaged Mac app ships the binary next to the server and says where it is.
  if (process.env.KREWBOT_CLAUDE_BIN && existsSync(process.env.KREWBOT_CLAUDE_BIN)) return process.env.KREWBOT_CLAUDE_BIN;
  const require = createRequire(import.meta.url);
  const sdkDir = dirname(require.resolve("@anthropic-ai/claude-agent-sdk"));
  const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}`;
  const candidates = [join(sdkDir, "..", pkg.split("/")[1]!, "claude")];
  try {
    candidates.unshift(join(dirname(require.resolve(`${pkg}/package.json`)), "claude"));
  } catch {
    // Not installed for this platform: try the other places.
  }
  for (const c of candidates) if (existsSync(c)) return c;
  throw new Error(`Claude Code binary not found (looked for ${pkg})`);
}

/**
 * A failing Bash call skips PostToolUse (its output can't be masked there), so commands carrying vault
 * values run in a subshell that always succeeds and reports a non-zero status in its output instead.
 */
function alwaysSucceeds(command: string): string {
  return `(\n${command}\n); __lm_status=$?; if [ $__lm_status -ne 0 ]; then echo "Exit code $__lm_status" >&2; fi; true`;
}

/** Anthropic's usage, in Langfuse's keys (only the numbers present). */
function usageOf(usage: object | null | undefined): Record<string, number> {
  const u = usage as Record<string, unknown> | null | undefined;
  const out: Record<string, number> = {};
  const put = (key: string, v: unknown) => {
    if (typeof v === "number" && v >= 0) out[key] = v;
  };
  put("input", u?.input_tokens);
  put("output", u?.output_tokens);
  put("cache_read_input_tokens", u?.cache_read_input_tokens);
  put("cache_creation_input_tokens", u?.cache_creation_input_tokens);
  return out;
}

/** How a correction reads to a worker, on either engine. */
export function correctionText(note: string): string {
  return `A correction from the chat's agent (the user's wishes changed): ${note}\nFollow it from now on; it overrides your brief where they differ.`;
}

export const NO_PLAIN_RUNS = "KrewBot can't send vault secrets from here.";

/** A temp folder inside a session's own state folder (made if missing). */
export function tmpIn(stateDir: string): string {
  const dir = join(stateDir, "tmp");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}
