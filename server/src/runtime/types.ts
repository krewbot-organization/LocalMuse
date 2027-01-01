import type { ModelLimit } from "./model-limit.ts";
import type { ModelEndpoint } from "./model-access.ts";
import type { VaultRewrite } from "../vault/vault.ts";
// The model runtime (design §6): one interface, two engines (Claude Agent SDK now, OpenCode in phase 2).
// The rest of the server only talks to this interface and never sees engine-specific events.

import type { NeutralCall } from "../permissions/guard.ts";

export type EngineId = "claude" | "opencode";

export interface ImageInput {
  mime: string;
  base64: string;
}

export interface TurnRequest {
  chatId: string;
  /** The engine's own session to resume, if this chat has one for this engine. */
  sessionId?: string;
  /** What this engine's session missed in the chat (switching engines); sent before the prompt. */
  seed?: string;
  /** Text sent as the user's turn (context blocks already included by the turn runner). */
  prompt: string;
  images: ImageInput[];
  systemPrompt: string;
  /** Model id; undefined means the engine's default. */
  model?: string;
  cwd: string;
  /** Our MCP endpoint, scoped to this chat by its bearer token. */
  /** `listed`: the chat's tool names now; an engine that keeps a process open starts a new one when they change. */
  mcp: { url: string; token: string; listed?: string };
  /**
   * Tools on our endpoint this chat hasn't revealed (design §15), for an engine whose one MCP connection
   * lists every chat's revealed tools: it switches these off for the turn.
   */
  hiddenTools?: string[];
  /** The workers' tool listed as in a chat turn, with no worker host (calls are refused): a hidden turn standing in for a chat. */
  workersListed?: boolean;
  /** Where the engine reaches the model, and the only credential it holds (ModelAccess). */
  modelEndpoint: ModelEndpoint;
  /** Run the engine inside this sandbox-exec profile (macOS), or undefined for none. */
  sandboxProfile?: string;
  /** No built-in tools and no skills: only our MCP tools (scoped by the token) — a friend session (friends.md). */
  bare?: boolean;
  /** With `bare`: the engine's own web search stays (the daily news). */
  engineSearch?: boolean;
  /**
   * The chat is on the stable context (settings.json model.stableContext): the same start for every chat and day (no
   * engine date or environment block, fewer built-in tools, no tool search of the engine's own), the memory as a
   * first message the model proxy adds (`x-krewbot-chat` names the chat), and workers on the chat's instructions with
   * their note in their brief.
   */
  stable?: boolean;
  /** On the stable context: our tools' descriptions, with their how-tos, in place of the shared list's. */
  descriptions?: Record<string, string>;
  /** On the stable context: a worker's first message, from its brief (memory/instructions.ts workerBrief). */
  briefWorker?(brief: string): string;
  /** The engine's own state folder for this run, in place of the usual one (a friend session's are kept apart). */
  stateDir?: string;
  /** Asked before every tool call. */
  guard: (call: GuardRequest) => Promise<GuardDecision>;
  /** Given a call that worked, a line to add for the model (it came back as it did a moment ago: turns/repeats.ts). */
  afterTool?: AfterTool;
  /**
   * Set while sandboxed: given a shell command's output, a line to add for the agent (the next step after a
   * sandbox block), or undefined. Engines add it to the output the model sees.
   */
  afterShell?: (output: string) => string | undefined;
  signal: AbortSignal;
  /** Whose turn it is ("" the owner's; security #15): background work it starts is that person's. */
  asker?: string;
  /**
   * Set when the turn's processes are watched (stuck-task detection, hosted): the engine says which process
   * runs the turn (its tree is the turn's). Absent: the engine starts its process as it always does.
   */
  onProcess?: (pid: number, exited: Promise<unknown>) => void;
  /**
   * A chat turn whose engine process may stay open for the next ones: it closes after `idleMs`
   * with nothing to do, and then calls `closed`. Absent: the process ends with the turn.
   */
  live?: {
    idleMs: number;
    closed(): void;
    /** Workers: the chat's agent may start background subagents; each is reported here. */
    workers?: WorkerHost;
    /** Take the reply the main agent started on its own (a worker's result woke it), if it's still unclaimed. */
    wake?: boolean;
  };
}

/** The runner's side of a chat's workers: each is its own chat, with its transcript and its end. */
export interface WorkerHost {
  /** `person`: whose turn started it (none known: the chat's asker's). */
  started(w: { taskId: string; title: string; brief: string; person?: string }): StartedWorker;
  /** A background command of the main agent's ended (Claude Code's Bash): its result, kept as its person's note. */
  commandEnded?(c: { taskId: string; title: string; summary: string; person?: string }): void;
  /**
   * The main agent started a reply on its own: the runner takes it with a `wake` turn. `results`: the background
   * tasks whose results woke it.
   */
  woke(results: BackgroundResult[]): void;
  /**
   * A runner turn of their person's took the wake carrying `results`: answered there. (A turn of another person's
   * stops it instead: `during`, with the results that turn's.)
   */
  taken(results: BackgroundResult[]): void;
  /**
   * Results that came while a turn of `person`'s ran: put into it (Claude Code adds what ended before the turn's next
   * model call), or kept out of it (OpenCode: another person's).
   */
  during(results: BackgroundResult[], person: string | undefined): void;
}

/** A background task's result reaching the main agent: whose it is, the person whose turn started it. */
export interface BackgroundResult {
  taskId: string;
  person?: string;
  /** A background command's that reads from outside (a curl or wget): the turn it goes into has read from outside. */
  untrusted?: boolean;
}

export interface StartedWorker {
  /** The worker's chat: its tool calls act for it. */
  chatId: string;
  /** Its transcript. */
  sink: TurnSink;
  guard(call: GuardRequest): Promise<GuardDecision>;
  /** As TurnRequest.afterTool, for the worker's calls. */
  afterTool?: AfterTool;
  /** The engine's own end for it. */
  end(status: "completed" | "failed" | "stopped", summary: string): void;
  /** Its process ended under it (closed, crashed): it never got an end. */
  cutOff(): void;
}

export type AfterTool = (t: { toolCallId: string; rawName: string; input: unknown; output: string }) => string | undefined;

export interface GuardRequest {
  chatId: string;
  toolCallId: string;
  rawName: string;
  call: NeutralCall;
  /** The call's arguments as the model sent them (a run's repeat count, turns/repeats.ts). */
  input?: unknown;
}

export type GuardDecision =
  /** `vault`: the command uses vault values (design §15); run it filled in and hide the values in its output. */
  | { decision: "allow"; vault?: VaultRewrite }
  /** `wait`: not the model's failure (a full worker slot), so a run's repeat count skips it. */
  | { decision: "deny"; reason: string; wait?: boolean }
  | { decision: "queued"; approvalId: number; reason: string };

/** What an engine reports while a turn runs. Calls arrive in order. */
export interface TurnSink {
  /** Text streaming into a text block. `blockKey` is stable for one text block. */
  textDelta(blockKey: string, text: string): void;
  toolStarted(t: { toolCallId: string; rawName: string; input: unknown }): void;
  toolFinished(t: { toolCallId: string; ok: boolean; output: string }): void;
  /** The engine compacted its context; store the summary as a neutral checkpoint. */
  checkpoint(summary: string): void;
  /** The engine's session id for this chat (new or unchanged). */
  session(sessionId: string): void;
  /** Anything else came from the engine for this turn (a sign of life: turns/stuck.ts); not tool heartbeats. */
  activity?(): void;
  /** The turn waits for other chats to finish before the engine restarts with new settings (decisions of 2026-11-15). */
  waiting?(on: boolean): void;
  /**
   * The engine works without sending anything until then (ms): compacting (Infinity) or a model call's retry; undefined
   * once it's over. Not silence (turns/stuck.ts SILENT_AFTER_MS).
   */
  quiet?(until: number | undefined): void;
  /** One model call finished (telemetry: design §21). Engines report what their stream says about it. */
  generation?(g: Generation): void;
  /** Where this chat's session compacts its context, in tokens, as the engine says (Settings → Usage). */
  compactsAt?(tokens: number): void;
  /** The model the engine says it runs this turn on (Claude Code's init message). */
  engineModel?(model: string): void;
}

/** One call to the model within a turn: what it cost and when, for telemetry (design §21). */
export interface Generation {
  model: string;
  startedAt: Date;
  /** When its first text or tool call arrived. */
  firstTokenAt?: Date;
  endedAt: Date;
  /** Langfuse's usage keys: input, output, and Anthropic's cache_read_input_tokens / cache_creation_input_tokens. */
  usage: Record<string, number>;
  /** The provider's own cost (OpenCode reports it), in USD; else Langfuse infers it from the model. */
  costUsd?: number;
  /** What it said, its thinking (reasoning models), and the tools it called. */
  text: string;
  thinking?: string;
  toolCalls: Array<{ id: string; name: string }>;
  stopReason?: string;
}

/**
 * Why a turn failed, when it's something the apps act on: `free_limit` is OpenCode's free models refusing
 * (Zen's FreeUsageLimitError): the chat offers Sign in with Claude / ChatGPT. `model_limit` is any other
 * provider refusing for a limit (a plan's usage limit, no credit, a rate limit), with `limit`.
 */
export type TurnFailureCode = "free_limit" | "model_limit";

/** `empty`: a wake turn found no reply to take (a user's turn already took it).
 * `unsent`: the prompt was never submitted: the previous process ended first, or the turn was stopped while the
 * engine finished a reply of its own. Never infer this from a timeout. */
export type TurnOutcome =
  | { ok: true; empty?: boolean }
  | { ok: false; cancelled: boolean; error: string; unsent?: true; code?: TurnFailureCode; limit?: ModelLimit };

export interface ModelRuntime {
  readonly engine: EngineId;
  /** Takes `TurnRequest.live`: its processes outlive a turn, so a chat's MCP token lasts as long as they do. */
  readonly live?: boolean;
  runTurn(req: TurnRequest, sink: TurnSink): Promise<TurnOutcome>;
  /** The chat (or worker's chat) a model call of this engine session is for, when the engine knows it. */
  chatOfSession?(session: string): string | undefined;
  /** Closes the processes kept open (full access turned off, shutdown). */
  closeAll?(): void;
  /** Ends a chat's open process and its workers (the chat was deleted). */
  closeChat?(chatId: string): void;
  /** Summarizes `req.sessionId` now, as the engine does on its own near the limit: its summary, or why not. */
  compact?(req: TurnRequest): Promise<{ ok: true; summary: string } | { ok: false; error: string }>;
  /** Stop one worker of a chat's open process; false when it isn't running there. */
  stopWorker?(chatId: string, taskId: string): Promise<boolean>;
  /** Target a native child by parent and task ID, or an independent turn by its own chat ID and no task ID. */
  correctWorker?(chatId: string, taskId: string | undefined, note: string): Promise<boolean>;
}
