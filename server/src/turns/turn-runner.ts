import { WORKER_NOTE, workerBrief } from "../memory/instructions.ts";
import { EARLIER_APPROVED, EARLIER_RUNS, earlierRunsText } from "../schedules/earlier-runs.ts";
import type { RunContext } from "../schedules/schedules.ts";
import type { BriefLink } from "../proactive/look.ts";
import { coveredLine, runLines } from "../schedules/run-lines.ts";
import { realpathSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { stopProcesses, treeOf } from "./process-tree.ts";
import type { AttachmentStore } from "../attachments/attachment-store.ts";
import { RpcError } from "../core/errors.ts";
import { commandHosts, PLACEHOLDER, sendHosts, unencrypted, Vault } from "../vault/vault.ts";
import { NOBODY_TO_ASK } from "../approvals/nobody.ts";
import { AFTER_APPROVED, REJECTED, type Approvals } from "../approvals/approvals.ts";
import { retireWorkerCards, workerRequest } from "../chats/cards.ts";
import { FOLLOWS_END, RESTARTED_NOTE, STOPPED, type ChatStore } from "../chats/chat-store.ts";
import { logger } from "../core/log.ts";
import { queuedText } from "../mcp/approval.ts";
import type { McpEndpoint } from "../mcp/endpoint.ts";
import { namedSites, privateQuery, privateSearch, publicSearchLink } from "../permissions/search.ts";
import {
  bareTool,
  callKey,
  dataLinks,
  evaluate,
  readsUntrusted,
  type GuardContext,
  type NeutralCall,
  type Verdict,
} from "../permissions/guard.ts";
import { blockedMessage, sandboxHint } from "../permissions/access.ts";
import type { Approval, AttachmentPart, Message, Part, Platform, ToolPart, Worker } from "../protocol/models.ts";
import type { EventHub } from "../core/events.ts";
import type {
  AfterTool,
  BackgroundResult,
  EngineId,
  GuardDecision,
  GuardRequest,
  ImageInput,
  ModelRuntime,
  StartedWorker,
  TurnFailureCode,
  TurnOutcome,
  TurnSink,
  WorkerHost,
} from "../runtime/types.ts";
import { isValidTimeZone, withOffset } from "../schedules/recurrence.ts";
import { buildSeed } from "./seed.ts";
import {
  SILENT_AFTER_MS,
  SILENT_CHECK_MS,
  SILENT_CONTINUE,
  SILENT_NOTE,
  SILENT_SYSTEM_NOTE,
  WAITING_FOR_MODEL,
  SILENT_RETRIES,
  STUCK_AFTER_MS,
  STUCK_CHECK_MS,
  CAPPED,
  cappedNote,
  cappedResult,
  RUN_CAP_GRACE_MS,
  RUN_CAP_MS,
  RunClock,
  TaskWatch,
  retryLine,
  type CpuReader,
} from "./stuck.ts";
import { canonicalToolName, CUT_OFF, ENGINE_REJECTED, friendlyToolName, toolPhrases, toolSummary, truncate } from "./tool-display.ts";
import { REPEAT_LAST_WORDS, REPEAT_NOTE, REPEAT_RESULT, Repeats, WORDS_ONLY } from "./repeats.ts";
import type { ModelEndpoint } from "../runtime/model-access.ts";
import { freeLimitMessage, limitMessage, type ModelLimit } from "../runtime/model-limit.ts";
import { PROVIDERS } from "../runtime/providers.ts";
import { neutralise } from "../runtime/stable-request.ts";
import type { Telemetry } from "../telemetry/telemetry.ts";
import { traced, type TurnTraceInfo } from "../telemetry/turn-trace.ts";
import { tokensOf, type TurnResult, type Usage } from "../telemetry/usage.ts";
import { CACHE_IDLE_MS, CLAUDE_CACHE_IDLE_MS } from "../memory/snapshot.ts";
import type { watchOutputs } from "../chats/made.ts";
import { NOTES_FOLLOW, pastedNotesAt } from "../memory/moving-in.ts";

const log = logger("turns");

function realPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}
const PERSIST_EVERY_MS = 750;

/** Everything a turn needs from the environment, resolved fresh for each turn. */
export interface TurnEnvironment {
  /** When things happen (AppOptions.clock): the time the agent is told, deadlines and a message's age. Durations stay
   *  on the real time. */
  now?(): number;
  desktopEnd?(chatId: string, signal: AbortSignal): void;
  /** A chat's or worker's turn is over, however it ended (not a hidden run beside it). */
  turnOver?(chatId: string): void;
  runtime(): ModelRuntime | undefined;
  /** The chat's instructions (a chat on the stable context gets its own kind). */
  systemPrompt(chatId?: string): string;
  /**
   * Whether the chat is on the stable context (settings.json model.stableContext): a chat that starts while it's on
   * joins it (its memory snapshot is taken then); one started before keeps the old layout.
   */
  stable?(chatId: string): boolean;
  promptRejected?(error: string): boolean;
  promptFit?(session: string | undefined, prompt: string, used: number, signal: AbortSignal): Promise<"fit" | "compact" | "split">;
  /** On the stable context: the memory changes since the snapshot the chat (or a worker's chat) reads, as notes. */
  memoryChanges?(chatId: string): string[];
  model(): string | undefined;
  /** What answers a message said on a voice call (alpha voiceCalls); undefined: the chats' model. */
  voiceModel?(): string | undefined;
  /** A run starts on this model, and stays on it whatever is chosen meanwhile: a hidden one by its passId, else by its chat. */
  runsOn?(key: string, model: string | undefined): void;
  /** A hidden run is over. */
  ranOn?(key: string): void;
  cwd: string;
  guardContext(): GuardContext;
  sandboxProfile(): string | undefined;
  /** Token usage and context per chat (Settings → Usage, metrics). */
  usage?: Usage;
  mcpUrl: string;
  /** Where model calls go (ModelAccess), read per turn. */
  modelEndpoint(): ModelEndpoint;
  /** Keeps the machine awake while a turn runs (WakeClock.hold); absent: nothing to hold. */
  hold?(reason: string): () => void;
  /** At most this many workers run at once (settings.json workers.max). */
  maxWorkers?(): number;
  /** How long a chat's engine process stays open after its last reply (settings.json model.keepOpenMinutes). */
  keepOpenMs?(): number;
  /** How long scheduled results wait to go to a chat's agent together; default a minute. */
  resultWindowMs?(): number;
  /** Once a new user message is saved, before its turn can read its notes. */
  userMessageAccepted(chatId: string, asker: string, ideaBrief?: string): MessageNotes;
  /** Other things the agent should hear at the start of its next turn in a chat, by heading. */
  /**
   * `untrusted`: written by others (friends' assistants, websites, Ideas): on the stable context these go before the
   * person's words, KrewBot's own facts after. `asker`: whose turn it is.
   */
  agentNotes?(
    chatId: string,
    asker: string | undefined,
    messages: MessageNotes[],
  ): Array<{ heading: string; notes: string[]; untrusted?: boolean }>;
  /**
   * The guests' accounts here (hosted; undefined otherwise): nothing of one no longer here runs (a resumed or queued
   * message or note, a wake with their worker's result, an approval of theirs someone else approved).
   */
  guests?(): string[] | undefined;
  /** A write failed for want of space: the disk reserve goes and the person is told (core/disk-reserve.ts). */
  diskFull?(): void;
  /**
   * The model is one the person runs: the turn's notes go after the message, not before it, so everything before
   * them (the instructions, the conversation) stays the same from turn to turn and the model doesn't re-read it.
   */
  notesLast?(): boolean;
  /** A chat's conversation was compacted (the local model's memory snapshot is taken again then). */
  compacted?(chatId: string): void;
  startedFresh?(chatId: string): void;
  /**
   * Fills {{vault:…}} placeholders in allowed commands (design §15); `sendsTo` says whether the secrets may go
   * to the command's hosts without asking, and `remember` keeps an approved host for a secret with no site.
   */
  vault?: Pick<Vault, "rewrite" | "sendsTo" | "remember" | "problem">;
  watchOutputs?(chatId: string): ReturnType<typeof watchOutputs>;
  /** Called after each reply, e.g. to commit the memory wiki. */
  afterTurn(chatTitle: string, chatId: string): Promise<void>;
  /** The model the engine ran a chat turn on (what Claude Code picks when no model is chosen). */
  engineModel?(engine: string, model: string): void;
  /** The chat has nothing more to run (its task is over for now): e.g. close its finished browsers. */
  chatIdle?(chatId: string): Promise<void>;
  /** finished: it ended by itself with a report, also one that says it couldn't do its task. Without it: its state. */
  finishWorkerPages?(id: string, finished?: boolean): void;
  /** The owner's morning brief, where looks send messages too (Look.forBrief). */
  brief?(scheduleId: string): BriefLink | undefined;
  manualPage?(id: string): string | undefined;
  closeWorkerPages?(id: string): Promise<void>;
  /** The user's time zone when a turn's messages name none (settings.json timeZone, else the owner's apps' last). */
  timeZone?(): string;
  /** A user message came with the device's time zone (valid): remembered for the check-ins. */
  sawTimeZone?(timeZone: string, asker: string): void;
  /** A user message came from a device of this platform: the setup steps follow the device the user is on. */
  sawPlatform?(platform: Platform, asker: string): void;
  /**
   * Stuck-task detection (turns/stuck.ts): on when `on()` says so (hosted). Tests shorten the times and stand
   * in for the CPU reading.
   */
  stuck?: {
    on(): boolean;
    cpu: CpuReader;
    afterMs?: number;
    checkEveryMs?: number;
    silentAfterMs?: number;
    silentRetries?: number;
    /** A scheduled run's working time cap and the grace for a step under way (RUN_CAP_MS, RUN_CAP_GRACE_MS). */
    runCapMs?: number;
    runCapGraceMs?: number;
  };
  /** Conversation telemetry (design §21): each turn becomes a trace while the user hasn't turned it off. */
  telemetry?: Telemetry;
  /** What a trace says about the setup (its tags and metadata): the model provider and the version. */
  traceContext?(): { provider?: string; version: string };
  /** OpenCode's free models refused a turn: a hosted assistant tells the cloud with its next heartbeat. */
  freeLimit?(): void;
  /** The model provider refused for a limit: background passes wait until it lifts. */
  modelLimit?(limit: ModelLimit): void;
}

/** A watched task: its signs of life, how to stop it, and (once stopped) what it was stuck on. */
interface Watched {
  watch: TaskWatch;
  stop(): void;
  stuckOn?: string;
  /** Stopped by the silence rule (SILENT_AFTER_MS). */
  silent?: boolean;
  /** While true, silence doesn't stop it: that would cut off other work, for no one waiting. */
  hold?(): boolean;
  /** Whether the 30-minute stuck rule applies too (hosted only). */
  stuckRule: boolean;
  /** The engine's session the task runs in, once it says. */
  session?: string;
  /** A worker's: its own events only, never the process it shares. */
  cpu?: CpuReader;
  /** Its calls, counted for repeats (turns/repeats.ts). */
  repeats: Repeats;
  /** Stopped for repeating the same failing call. */
  repeated?: boolean;
  /** Its last words after that stop: no tool runs, and a call stops it again. */
  wordsOnly?: boolean;
  /** A scheduled run's working time (RunClock) and whether it waits on the person's decision now. */
  cap?: { clock: RunClock; paused(): boolean };
  /** Stopped at the cap; `step`: what was under way then. */
  capped?: { step?: string };
}

/** A turn with no chat transcript (design §11: the background check-in runs as a hidden session). */
export interface HiddenTurn {
  /** Approvals and the agent's MCP tools act on behalf of this chat. */
  chatId: string;
  /** Names this run for its tools (e.g. which pass wrote a Feed post). */
  passId?: string;
  prompt: string;
  model?: string;
  timeZone: string;
  /** Extra rule checked before the normal guard: a reason to refuse the call, or undefined to go on. */
  refuse?(call: NeutralCall, rawName: string): string | undefined;
  /**
   * In place of the assistant's own instructions: a background job's (the check-in, the news pass, titles), or
   * a session that must not see the owner's memory (answering a friend, friends.md; it gets an empty folder too).
   */
  systemPrompt?: string;
  cwd?: string;
  /** In place of the usual sandbox profile (when there is one): e.g. one that opens only `cwd`. */
  sandboxProfile?(): string | undefined;
  /** Only these of our tools, and no built-in ones or skills (a friend session, friends.md; the ideas pass). */
  onlyTools?: readonly string[];
  /** With onlyTools: the engine's own web search too (Claude Code's, which a Claude subscription needs). */
  engineSearch?: boolean;
  /** Only these of our KrewBot tools are shown; apps' and the engine's own stay (the check-in). */
  krewbotTools?: ReadonlySet<string>;
  /**
   * onlyTools only to keep the request short, not to keep tools from the pass: where the provider wants the usual
   * tool list (ProviderSpec.passesListTools), the pass runs like this instead, with the engine's own tools listed
   * (`krewbotTools`: only these of ours; absent: all of them). Its `refuse` still turns down what it mustn't use.
   */
  listedForm?: { krewbotTools?: ReadonlySet<string> };
  /**
   * Never sent to telemetry (friends.md, owner's decision of 2026-11-18): a friend session carries another
   * person's messages and what the owner shares with them, which neither agreed to upload.
   */
  untraced?: boolean;
  /** What its trace shows as the prompt, where that isn't all of it. */
  tracedPrompt?: string;
  /**
   * `friends`: a friend session (answering, side chat, drafting). Its usage carries this source (decision of
   * 2026-11-25: an "Answering friends" line in Usage), and the free models refusing it never warns the owner or
   * shows a card: friend answering pauses instead (`code`).
   */
  source?: "friends";
  /** The engine's state folder for this run, apart from the owner's sessions. */
  stateDir?: string;
  /**
   * The engine session to resume (a friend conversation keeps one per conversation, friends.md): only for
   * the engine that made it (`HiddenTurnResult.engine`).
   */
  resume?: { engine: string; sessionId: string };
  /** Sent as a chat turn's request is (its tools too): the shared start's read (runtime/local/gate.ts). */
  asChat?: boolean;
  /** With asChat: as a chat on the stable context (its instructions are `systemPrompt`, its tools the fixed list). */
  stable?: boolean;
  signal?: AbortSignal;
  /** Told the engine's session as soon as it has one, before its first model call. */
  onSession?: (id: string) => void;
}

export interface HiddenTurnResult {
  ok: boolean;
  /** The agent's final text block. */
  text: string;
  error?: string;
  toolCalls: Array<{ rawName: string; ok: boolean }>;
  /** The engine that ran it and its session (to resume next time). */
  engine?: string;
  sessionId?: string;
  /** `resume` was asked for but the engine no longer has that session (missing, expired, other engine). */
  resumeFailed?: boolean;
  /** Why it failed, when it's something the caller acts on (`free_limit`: OpenCode's free models refused). */
  code?: TurnFailureCode;
}

type ReplyWatch = { started(): void; finish(reply?: Message): void };
type UserMessageOptions = {
  watch?: (message: Message) => ReplyWatch;
  attachmentIds?: string[];
  timeZone?: string;
  clientMsgId?: string;
  platform?: Platform;
  via?: "call";
  /** The sending device's account determines where Mac tools run (security #15). */
  asker?: string;
  idea?: { id: string; brief: string };
};

type MessageNotes = { skipped: string[]; handBacks: string[]; ideaBrief?: string };
type SystemOptions = { hidden?: boolean; note?: string; asker?: string };

/** `via: "call"`: said on a voice call (design §16), so the reply is spoken. */
type MessageItem = (
  | { kind: "user"; watch?: ReplyWatch; message: Message; timeZone?: string; via?: "call"; asker?: string; notes?: MessageNotes }
  | {
      kind: "system";
      message: Message;
      note?: string;
      /** Whose it is (an approval's, a worker's or a schedule's person: security #15); none, the chat's asker's. */
      asker?: string;
      /** A background task's result note, answered in a turn of its person's (what it read is from outside). */
      result?: true;
      /** Replies in followed conversations only: the answer is held back unless it has something to tell. */
      held?: true;
      onReply?: (reply?: Message) => void;
      /** An earlier reply that ended before it said anything: this item's answer goes there, in a turn of its own. */
      into?: Message;
    }
) & {
  /** Resumed after a restart (resumeQueued): one from before RESUME_WITHIN_MS reads as old. */
  resumed?: true;
};

/** Told in a turn whose message was said on a voice call (alpha voiceCalls); the voice-call skill has the rest. */
export const VOICE_CALL_NOTE =
  "The user is on a voice call with you: they said this message out loud, and your reply will be read aloud to them as you write it. Reply in one to three short spoken sentences, with no Markdown, lists, links or emoji; put anything long in the chat and say so. Follow the voice-call skill.";
/** `wake`: take the reply the main agent started on its own (a background task's result woke it). */
/** `asker`: the person whose results woke the agent (security #15). `split`: several people's: it's stopped, each answered apart. */
type QueueItem = MessageItem | { kind: "wake"; results: BackgroundResult[]; asker?: string; split?: true };

/** KrewBot's note with a worker's or a scheduled run's result (what it read is from outside). */
/** Why a removed guest's approval expired. */
const GONE_REASON = "its person is no longer on this assistant";
/** A scheduled run's command KrewBot can't read, the first time: back to the agent, with how to write it. */
export const UNREADABLE_BACK =
  "Not run, and no card: in a scheduled task KrewBot doesn't run a command it can't read, and doesn't ask about it. Write it more simply and try once more: save notes or other text with the file tool (or in a command of its own), then run the rest as separate plain commands.";
/** The second time in a row: the step is skipped, and the report says so. */
export const UNREADABLE_SKIP =
  "Not run: this command can't be read either. Skip this step, carry on with the rest of the task, and say in your report that this step was skipped because KrewBot couldn't read its command (a worker says it in the report it sends back, so the task's own report says it too).";
/** The hints a scheduled run gets in all; after them, each unreadable command is skipped at once. */
const MAX_UNREADABLE_HINTS = 5;
const RESULT_NOTE = /^The (worker|scheduled task|background command) "/;

/** Whose an item is: a person's message, its sender's; KrewBot's note or a wake, its person's if it has one. */
function personOf(i: QueueItem): string | undefined {
  return i.kind === "user" ? (i.asker ?? "") : i.asker;
}

const WORKER_LIFETIME = 6 * 60 * 60_000;
const INPUT_WAIT = 30 * 60_000;

/** How long an allowed worker start holds a slot before it starts (the engine says so within seconds). */
const STARTING_MS = 60_000;
/** Messages left unanswered by a stop run at the next start if they're this recent (a join waits as long for approval). */
export const RESUME_WITHIN_MS = 60 * 60_000;
/** Chats resumed at once after a restart. */
const RESUME_AT_ONCE = 2;
/** A person's message left unanswered by a restart and not resumed is told so only this recent: older ones stay as they are. */
export const RESTARTED_TOLD_MS = 24 * 60 * 60_000;
/** Scheduled results landing this close together reach the chat's agent once, together. */
const RESULT_WINDOW_MS = 60_000;
/** How a scheduled run ends its report: its Schedules row's words, and whether it's worth telling. */
/** A followed conversation's wake with nothing for the person: its answer is never shown. */
const NOTHING_TO_TELL = /^nothing to tell\.?$/i;
const RUN_ENDING =
  "A run has up to two hours of working time: do all of what the task asks. Working through a list, go on until every item is done; " +
  "an item that fails twice, leave out, note in your report and go on with the next. " +
  "End your report with three lines. `Result: <a few words for the schedule's list, like no change, 2 new emails, couldn't sign in>`. " +
  "Then `Tell the user: yes` only if you found what the task looks for or a change it watches, or the user must do something " +
  "(sign in again, solve a check, fix the task); otherwise `Tell the user: no`, also when some checks didn't finish " +
  "(count them in the Result line, like no change, 31 unverified). A failure the user can fix (an expired login, a page gone, a block) is always yes. " +
  "Then `Could do the task: no` if the user didn't get what the task asks for because something kept you from it (couldn't sign in, " +
  "a page wouldn't load, most checks didn't finish, a source the task names couldn't be reached); otherwise `Could do the task: yes`, " +
  "also when there was nothing new, or when a source you couldn't reach wasn't needed for what the task asks.";
/** A repeating task's run (RunContext.carries): what it didn't get to on its list is where the next one starts. */
const NOT_REACHED_ASK =
  " Only if items of the task's list were never tried (not ones done or left out after failing), add " +
  "`Not reached: <their short names, separated by ;>`: the next run starts with them.";
/** A watch's run tells only what meets the user's bar, which its prompt carries in their words. */
const WATCH_RUN = " A watch tells only what meets the bar its task sets; something optional or low-stakes is `Tell the user: no`.";
/** A watch that ends once it reports what it waits for: the run says whether it found it. */
const WATCH_ENDS = " Last, `Found: yes` only if you found what it waits for: the watch then ends.";
/** How an engine says the session to resume is gone. */
const SPLIT_MESSAGE = "This message is too long for the available context. Split it into smaller parts and send them one at a time.";
const SESSION_MISSING = /no conversation found|session.*not found/i;

/**
 * Runs agent turns (engine-neutral). One turn at a time per chat; messages that arrive while a turn
 * runs are queued and sent together afterwards. Streams engine output into message parts, routes
 * every tool call through the guard, and posts "#N approved, do it now" when the user approves.
 */
export class TurnRunner {
  private queues = new Map<string, QueueItem[]>();
  /** Background tasks' result notes not yet in a model call, by chat and task id: answered apart when they must be. */
  private resultNotes = new Map<string, MessageItem>();
  /** Results to answer apart that came before their note (OpenCode may queue a worker's result before its end). */
  private apartEarly = new Set<string>();
  private running = new Map<string, AbortController & { asker?: string }>();
  private idleWaiters = new Map<string, Array<() => void>>();
  /** Set during a migration's handoff (design §17): why new turns can't start right now. */
  private frozen: string | undefined;
  /** Tasks watched for being stuck, and the timer that looks at them while there are any. */
  private watched = new Set<Watched>();
  private watchTimer?: ReturnType<typeof setInterval>;
  /** The engines' processes (process-tree.ts), and the stops of running background passes. */
  private engines = new Set<number>();
  /** Each chat's open engine process's MCP token, and its hold (counts as work while open, when hosted). */
  /** Keyed by engine and chat: after a switch, the old engine's process closing mustn't revoke the new one's token. */
  private open = new Map<string, { token: string; release: () => void }>();
  private hiddenStops = new Set<AbortController>();
  private desktopWorkers = new Map<string, AbortController>();
  /** Chats with a turn a person started, by whose account ("": the owner's). */
  private ownerTurns = new Map<string, string>();
  /** Engine sessions' chats, as their turns said (the local model's queue names calls by session). */
  private sessionChats = new Map<string, string>();
  /** Why a chat's running turn was stopped, shown on its reply instead of "Stopped". */
  private stopNotes = new Map<string, string>();
  private shuttingDown = false;
  /** Workers waiting for a slot, oldest first: their chat is told when one frees. */
  /** When each worker start was allowed, until it starts (or STARTING_MS passes: it never did). */
  private startingWorkers: number[] = [];
  /** Workers stopped because the Mac is going to sleep: left running, rerun on wake. */
  private slept = new Set<string>();
  /** Chats whose last reply was stopped, and why: the next turn tells the agent. */
  private stoppedLast = new Map<string, string>();
  /** Chats whose resumed messages wait for a turn (resumeQueued), shown busy. */
  private resumeWaiting = new Set<string>();

  constructor(
    private readonly chats: ChatStore,
    private readonly events: EventHub,
    private readonly approvals: Approvals,
    private readonly attachments: AttachmentStore,
    private readonly mcp: McpEndpoint,
    private readonly env: TurnEnvironment,
  ) {
    events.subscribe((e) => {
      if (e.type === "worker.deleted") {
        this.clearDeadline(e.workerId);
        this.stopped.delete(e.workerId);
      }
      if (e.type === "worker.upserted" && !e.worker.scheduleId && !this.shuttingDown) this.trackDeadline(e.worker);
    });
    approvals.onDecision = (a, waiting) => this.approvalDecision(a, waiting);
  }

  /**
   * At start, after an update may have changed the rules: a waiting card whose shell command the guard now allows, with
   * no link that carries data and no secret to fill, is approved as the person would (owner 2026-12-21).
   */
  recheckWaiting(): void {
    const ctx = this.env.guardContext();
    this.approvals.recheckWaiting((call) => {
      const c = call as { kind?: unknown; command?: unknown };
      if (c.kind !== "bash" || typeof c.command !== "string" || c.command.includes("{{vault")) return false;
      const bash = { kind: "bash" as const, command: c.command };
      return evaluate(bash, ctx).tier === "allow" && dataLinks(bash).length === 0;
    });
  }

  /** A user message: store it and run (or queue) a turn. */
  send(chatId: string, text: string, options: UserMessageOptions = {}): Message {
    const { attachmentIds = [], timeZone, clientMsgId, platform, via, asker = "", idea } = options;
    if (this.frozen) throw RpcError.conflict(this.frozen);
    this.chats.assertOpen(chatId);
    const parts: Part[] = [];
    for (const id of attachmentIds) {
      const a = this.attachments.get(id);
      parts.push({ type: "attachment", attachmentId: a.id, name: a.name, mime: a.mime, size: a.size, kind: a.kind });
    }
    if (text.trim()) parts.push({ type: "text", text });
    if (!parts.length) throw new Error("Empty message");
    const message = this.chats.addMessage(chatId, "user", parts, "complete", clientMsgId, asker, idea?.id, idea?.brief);
    const notes = this.env.userMessageAccepted(chatId, asker, idea?.brief);
    if (timeZone && isValidTimeZone(timeZone)) this.env.sawTimeZone?.(timeZone, asker);
    if (platform) this.env.sawPlatform?.(platform, asker);
    this.enqueue(chatId, { kind: "user", watch: options.watch?.(message), message, timeZone, asker, via, notes });
    return message;
  }

  /** A batch can answer multiple notes. A dropped note has no reply, even if a later turn succeeds. */
  systemReply(chatId: string, text: string, opts: SystemOptions = {}): Promise<Message | undefined> {
    return new Promise((resolve) => this.sendSystem(chatId, text, opts, resolve));
  }

  /** A system message the agent should act on (approval results, schedules); `hidden` keeps it out of the chat. */
  /** `note`: said to the agent after the text, never shown in the chat. */
  /** `asker`: whose it is (security #15): it runs in a turn of that person's, on their Mac. */
  sendSystem(chatId: string, text: string, opts: SystemOptions = {}, onReply?: (reply?: Message) => void): Message {
    this.chats.assertOpen(chatId);
    const parts: Part[] = [{ type: "text", text }];
    const message = opts.hidden
      ? this.chats.addHiddenMessage(chatId, "system", parts, opts.asker)
      : this.chats.addMessage(chatId, "system", parts, "complete", undefined, opts.asker);
    this.enqueue(chatId, { kind: "system", message, note: opts.note, asker: opts.asker, onReply });
    return message;
  }

  /**
   * A system message whose reply was cut off or failed (the first greeting, while the local model downloads): asked
   * again, answered in that reply's place. Not once something after it was answered, or the chat started fresh.
   */
  systemAgain(message: Message, note: string, onReply: (reply?: Message) => void): boolean {
    if (this.chats.movedOn(message)) return false;
    // Its own is the first one after it.
    const own = this.chats.repliesAfter(message)[0];
    const into = own && own.status !== "streaming" && own.error !== RESTARTED_NOTE ? own : undefined;
    this.enqueue(message.chatId, { kind: "system", message, note, onReply, resumed: true, ...(into ? { into } : {}) });
    return true;
  }

  /** Stop: the running turn ends; what's queued behind it (follow-ups, approvals' "do it now", worker reports) runs next. */
  cancel(chatId: string): boolean {
    const ctl = this.running.get(chatId);
    if (!ctl) {
      // Waiting for its turn after a restart (resumeQueued): Stop drops what was resumed, and a stopped reply says
      // so (it answers what came before it, so a later restart doesn't resume it again).
      if (!this.resumeWaiting.delete(chatId)) return false;
      this.discardQueue(chatId);
      this.chats.setBusy(chatId, false);
      const stopped = this.chats.addMessage(chatId, "agent", [], "complete");
      this.chats.updateMessage({ ...stopped, error: STOPPED });
      return true;
    }
    // Also as the server stops: what the person stopped doesn't run after the restart.
    this.cutOff.delete(chatId);
    ctl.abort();
    return true;
  }

  private discardQueue(chatId: string) {
    for (const i of this.queues.get(chatId) ?? [])
      if (i.kind === "system") i.onReply?.();
      else if (i.kind === "user") i.watch?.finish();
    this.queues.delete(chatId);
    this.notifyIdle(chatId);
  }

  /** Nothing of the chat runs any more (deleted, started fresh, a worker stopped): its queue goes too. */
  private drop(chatId: string): boolean {
    this.discardQueue(chatId);
    // Waiting to resume: it just goes (no stopped reply: that's the person's Stop).
    if (this.resumeWaiting.delete(chatId)) this.chats.setBusy(chatId, false);
    return this.cancel(chatId);
  }

  /**
   * Full access was turned off (decisions of 2026-11-15): every running turn and background pass stops now,
   * and so does everything the engines started. Queued messages run next, sandboxed.
   */
  stopAll(note: string): void {
    // Read the trees first: an engine that exits hands its children to launchd.
    const pids = treeOf([...this.engines]);
    this.engines.clear();
    this.pause(note);
    this.env.runtime()?.closeAll?.();
    stopProcesses(pids);
  }

  /**
   * Stops every running turn, saying `note` on its reply, and every background pass; the chats it stopped.
   * shortcut: a message queued behind a stopped turn runs next even if the Mac is about to sleep; hold the
   * queues too if that shows up.
   */
  pause(note: string): string[] {
    const chats = [...this.running.keys()];
    for (const [chatId, ctl] of this.running) {
      this.stopNotes.set(chatId, note);
      ctl.abort();
    }
    for (const ctl of this.hiddenStops) ctl.abort();
    for (const ctl of this.desktopWorkers.values()) ctl.abort();
    return chats;
  }

  /** The Mac is going to sleep: its workers stop, still running to the user, and are rerun on wake. */
  sleepWorkers(): void {
    for (const w of this.chats.unendedWorkers()) {
      const taskId = this.chats.taskOf(w.id);
      if (!taskId) continue;
      this.slept.add(w.id);
      void this.env.runtime()?.stopWorker?.(w.chatId, taskId);
    }
  }

  /** The Mac woke: the workers its sleep stopped are rerun from their briefs; nothing in the chat. */
  awake(): void {
    const ids = [...this.slept];
    for (const id of this.deadlines.keys()) this.expireWorker(id);
    this.slept.clear();
    this.rerun(
      ids.filter((id) => this.chats.exists(id) && this.chats.worker(id).state === "running"),
      "the Mac slept",
    );
  }

  /** The chat's open process's token: kept while it's open, with this turn's time zone and id. */
  private openToken(engine: string, chatId: string, timeZone: string, stable?: boolean): string {
    const open = this.open.get(`${engine} ${chatId}`);
    if (open) {
      this.mcp.renewToken(open.token, timeZone);
      return open.token;
    }
    const token = this.mcp.issueToken({ chatId, timeZone, ...(stable ? { stable } : {}) });
    this.open.set(`${engine} ${chatId}`, { token, release: this.env.hold?.(`chat ${chatId} open`) ?? (() => {}) });
    return token;
  }

  /** The engine closed the chat's process that holds `token`. */
  private closed(engine: string, chatId: string, token: string) {
    const open = this.open.get(`${engine} ${chatId}`);
    if (open?.token !== token) return;
    this.open.delete(`${engine} ${chatId}`);
    this.mcp.revokeToken(token);
    open.release();
  }

  /** An engine's process, known until it exits (a pid freed for reuse is never stopped). */
  private process(pid: number, exited: Promise<unknown>, watched: Watched | undefined) {
    this.engines.add(pid);
    const drop = () => void this.engines.delete(pid);
    exited.then(drop, drop); // an aborted spawn rejects: that's an exit too
    watched?.watch.process(pid);
  }

  /** Chats with a turn running now (the owner's own work; friends' questions wait for it). */
  busyCount(): number {
    return this.running.size;
  }

  busyChats(): string[] {
    return [...this.running.keys()];
  }

  /** A conversation for this person's ongoing work. A worker's own turn belongs to its parent. */
  ongoingChat(asker: string): string | undefined {
    const worker = this.chats.activeWorkerChat(asker);
    if (worker) return worker;
    const visible = (id: string) => this.chats.exists(id) && !this.chats.parentOf(id);
    for (const [id, turn] of this.running) if (turn.asker === asker && visible(id)) return id;
    for (const [id, q] of this.queues) if (q.some((item) => personOf(item) === asker) && visible(id)) return id;
    for (const note of this.resultNotes.values()) if (personOf(note) === asker && visible(note.message.chatId)) return note.message.chatId;
    return this.chats.pendingReports().find((r) => r.asker === asker)?.chatId;
  }

  isBusy(chatId: string): boolean {
    return this.running.has(chatId);
  }

  /** Whether the chat's running turn is one the owner started (friend_ask, friends.md). */
  ownerTurn(chatId: string): boolean {
    return this.ownerTurns.get(chatId) === "";
  }

  desktopSignal(chatId: string): AbortSignal | undefined {
    return this.running.get(chatId)?.signal ?? this.desktopWorkers.get(chatId)?.signal;
  }

  /** Chats whose last messages never reached the engine: they count as unseen until a turn's does. */
  private unsent = new Map<string, Message[]>();
  /**
   * Chats that read notes pasted from another AI, with how many of the person's messages after them still write from
   * their words (in memory: a restart forgets it, as it does the turn's marks).
   */
  private afterNotes = new Map<string, number>();

  /** At shutdown: each chat's first waiting message, and the chats whose turn it stopped. */
  private waitedAtStop = new Map<string, string | undefined>();
  private cutOff = new Set<string>();

  /** The oldest message waiting in the chat's queue. */
  private firstWaiting(chatId: string): string | undefined {
    return oldest((this.queues.get(chatId) ?? []).flatMap((i) => (i.kind === "wake" ? [] : [i.message.id])));
  }

  /** Chats whose running turn is a reply the agent started on its own (runWake). */
  private waking = new Set<string>();

  /** The chat's last message its engine session knows of: what a summary of it covers. */
  private toldThrough(chatId: string, engine: EngineId): string | null {
    return (this.unsent.has(chatId) ? this.chats.engineSeen(chatId, engine)?.upTo : this.chats.lastMessageId(chatId)) ?? null;
  }

  /** The local model's queue: a call of this engine session is for a chat turn the person started, so it goes first. */
  personWaits(session: string | undefined): boolean {
    const chatId = session && this.chatForSession(session);
    return !!chatId && this.ownerTurns.has(chatId);
  }

  chatForSession(session: string): string | undefined {
    return this.sessionChats.get(session);
  }

  /**
   * The local model's queue: a model call of this engine session waits (the download, the load, a slot: not
   * silence), or shows a sign of life (prefill progress, streamed tokens).
   */
  modelCall(session: string | undefined, waiting: boolean): void {
    if (!session) return;
    for (const w of this.watched) {
      if (w.session !== session) continue;
      w.watch.waiting = waiting;
      w.watch.sign(Date.now());
    }
  }

  /**
   * At start: what was queued and never answered before the last stop (the queue lives in memory) runs now, as if
   * nothing happened, the chat busy meanwhile: what was sent in the last RESUME_WITHIN_MS (older is stale: an approval
   * Stopped weeks ago), RESUME_AT_ONCE chats at a time (a small machine), the latest active first. A person's message
   * that doesn't run (stale; or, with guests here, whose Mac it was isn't stored) gets a reply saying to send it again,
   * if it's from the last RESTARTED_TOLD_MS (an old chat suddenly answered with an error would look broken).
   * Queued at once, so a message sent meanwhile runs with them, after them. Again after another restart, until a reply
   * answers it.
   */
  async resumeQueued(now = this.now()): Promise<void> {
    const since = now - RESUME_WITHIN_MS;
    const guests = this.env.guests?.() ?? [];
    const waiting: string[] = [];
    for (const chatId of this.chats.chatsByActivity()) {
      // Each of the person's runs as its sender (security #15); one sent before senders were kept, as the chat's
      // last, but only with no guests here. Null: it can't run (that, with guests; or a guest no longer here).
      const left = this.chats.unansweredMessages(chatId).map(({ message, sender, askedAgain, ideaBrief }) => {
        // KrewBot's note: its person's (one of no one's, as today's chat); a removed guest's doesn't run.
        const asker =
          sender === undefined
            ? message.author !== "user"
              ? undefined
              : guests.length
                ? null
                : this.chats.askerOf(chatId)
            : sender === "" || guests.includes(sender)
              ? sender
              : null;
        if (asker === null) this.chats.rejectQueued(message);
        return { message, asker, askedAgain, ideaBrief };
      });
      if (left.length > 50) left.splice(0, left.length - 50); // Bound replay only after every sender has been checked.
      if (!left.length) continue;
      type Left = (typeof left)[number];
      const recent = (l: Left) => l.message.createdAt >= since;
      const today = (l: Left) => l.message.createdAt >= now - RESTARTED_TOLD_MS;
      const users = left.filter((l) => l.message.author === "user");
      // The person's resume when one that can is recent: those of the last RESTARTED_TOLD_MS go with it (they wait as
      // well), but not one told to send it again by an earlier restart. Any other of the day gets a reply to send it
      // again, once. KrewBot's notes resume when recent. Anything older stays as it is.
      const resumeUser = users.some((l) => l.asker !== null && recent(l));
      const runs = (l: Left) => l.asker !== null && (recent(l) || (resumeUser && today(l) && !l.askedAgain));
      if (users.some((l) => !runs(l) && today(l) && !l.askedAgain)) {
        const reply = this.chats.addMessage(chatId, "agent", [], "streaming");
        reply.status = "error";
        reply.error = RESTARTED_NOTE;
        this.chats.updateMessage(reply);
      }
      const items: QueueItem[] = left
        .filter((l) => (l.message.author === "user" ? runs(l) : recent(l) && l.asker !== null))
        .map(({ message, asker, ideaBrief }) =>
          message.author === "user"
            ? {
                kind: "user",
                message,
                asker: asker ?? "",
                resumed: true,
                ...(ideaBrief ? { notes: { skipped: [], handBacks: [], ideaBrief } } : {}),
              }
            : {
                kind: "system",
                message,
                ...(typeof asker === "string" ? { asker } : {}),
                resumed: true,
                ...(textOf(message).endsWith(FOLLOWS_END) ? { held: true as const } : {}),
              },
        );
      if (!items.length) continue;
      log.info("resuming queued messages", { chatId, n: items.length });
      this.queues.set(chatId, [...items, ...(this.queues.get(chatId) ?? [])]);
      if (!this.running.has(chatId)) this.resumeWaiting.add(chatId);
      this.chats.setBusy(chatId, true);
      waiting.push(chatId);
    }
    const next = async () => {
      for (let chatId = waiting.shift(); chatId !== undefined && !this.shuttingDown; chatId = waiting.shift()) {
        if (!this.running.has(chatId) && !this.frozen && this.queues.get(chatId)?.length) void this.drain(chatId);
        await this.idle(chatId);
      }
    };
    await Promise.all(Array.from({ length: RESUME_AT_ONCE }, next));
  }

  /** The server is stopping: a turn that ends now was cut off, not answered. */
  get stopping(): boolean {
    return this.shuttingDown;
  }

  /** Resolves when the chat has no running or queued turn (used by tests and shutdown). */
  idle(chatId: string): Promise<void> {
    if (!this.running.has(chatId) && !this.queues.get(chatId)?.length) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.set(chatId, [...(this.idleWaiters.get(chatId) ?? []), r]));
  }

  /** The server is stopping: no turn starts any more, and those running now end cut off (shutdown stops them). */
  closing(): void {
    this.shuttingDown = true;
    // What waited, and the turns this stops (not those the person stopped just before): they run after a restart.
    for (const id of this.queues.keys()) this.waitedAtStop.set(id, this.firstWaiting(id));
    for (const [id, ctl] of this.running) if (!ctl.signal.aborted) this.cutOff.add(id);
  }

  async shutdown(): Promise<void> {
    this.closing();
    for (const id of this.deadlines.keys()) this.clearDeadline(id);
    for (const id of this.queues.keys()) this.discardQueue(id);
    for (const ctl of this.running.values()) ctl.abort();
    // Hidden turns (the background passes) stop too: what waits on one returns now, not when the model answers.
    for (const ctl of this.hiddenStops) ctl.abort();
    await Promise.all([...this.running.keys()].map((id) => this.idle(id)));
    this.env.runtime()?.closeAll?.();
  }

  /**
   * Runs one turn in a fresh engine session whose transcript isn't stored or shown. Tool calls go through
   * the same guard and approvals as chat turns; approvals land in `chatId`.
   */
  async runHidden(t: HiddenTurn): Promise<HiddenTurnResult> {
    const release = this.env.hold?.(`hidden run ${t.passId}`) ?? (() => {});
    try {
      return await this.runHiddenHeld(this.passForm(t));
    } finally {
      release();
    }
  }

  /** A short pass (listedForm) on a provider that wants the usual tool list: its listed form (ProviderSpec.passesListTools). */
  private passForm(t: HiddenTurn): HiddenTurn {
    const id = this.env.traceContext?.().provider;
    if (!t.listedForm || !t.onlyTools || !id || !PROVIDERS[id as keyof typeof PROVIDERS]?.passesListTools) return t;
    const { onlyTools: _only, listedForm, ...rest } = t;
    return { ...rest, ...(listedForm.krewbotTools ? { krewbotTools: listedForm.krewbotTools } : {}) };
  }

  private async runHiddenHeld(t: HiddenTurn): Promise<HiddenTurnResult> {
    if (this.frozen) return { ok: false, text: "", error: this.frozen, toolCalls: [] };
    if (this.shuttingDown) return { ok: false, text: "", error: "The server is stopping", toolCalls: [] };
    const runtime = this.env.runtime();
    if (!runtime) return { ok: false, text: "", error: "No model is set up", toolCalls: [] };
    const blocks = new Map<string, string>();
    let lastBlock = "";
    const calls = new Map<string, { rawName: string; ok: boolean }>();
    let sessionId: string | undefined;
    if (t.resume && t.resume.engine !== runtime.engine)
      return { ok: false, text: "", error: "the session was made by another engine", toolCalls: [], resumeFailed: true };
    // Its own stop, so a stuck run can be ended whatever signal it came with.
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    t.signal?.addEventListener("abort", onAbort);
    if (t.signal?.aborted) ctl.abort();
    // A run listing the chat's fixed list (asChat, stable), not a pass's own tools.
    const watched = this.watch(() => ctl.abort(), undefined, !!(t.asChat && t.stable && !t.krewbotTools && !t.onlyTools));
    this.hiddenStops.add(ctl);
    const sink: TurnSink = this.watchedSink(watched, t.chatId, {
      textDelta: (key, text) => {
        blocks.set(key, (blocks.get(key) ?? "") + text);
        lastBlock = key;
      },
      toolStarted: (c) => calls.set(c.toolCallId, { rawName: c.rawName, ok: true }),
      toolFinished: (c) => {
        const call = calls.get(c.toolCallId);
        if (call) call.ok = c.ok;
      },
      checkpoint: () => {},
      session: (id) => {
        sessionId = id;
        t.onSession?.(id);
      },
      generation: (g) => this.env.usage?.generation(runtime.engine, g, undefined, t.source),
    });
    const stable = !!(t.asChat && t.stable);
    const mcpToken = this.mcp.issueToken({
      chatId: t.chatId,
      desktopSignal: ctl.signal,
      timeZone: t.timeZone,
      ...(stable ? { stable } : {}),
      ...(t.passId ? { turnId: t.passId } : {}),
      background: true,
      // Never the person's own turn, also while one is running in the same chat.
      ownerTurn: false,
      ...(t.onlyTools ? { only: t.onlyTools } : {}),
      ...(t.krewbotTools ? { krewbotTools: t.krewbotTools } : {}),
    });
    // A background pass's trace is named for its kind: "check-in 2026-…" → check-in.
    const kind = (t.passId ?? "background").split(" ")[0]!;
    const started = Date.now();
    let counted = false;
    if (t.passId) this.env.runsOn?.(t.passId, t.model);
    try {
      let outcome = await traced(
        t.untraced ? undefined : this.env.telemetry,
        this.traceInfo(kind, runtime.engine, { input: t.tracedPrompt ?? t.prompt, tags: ["background"] }),
        sink,
        (traceSink) =>
          runtime.runTurn(
            {
              chatId: t.chatId,
              prompt: t.prompt,
              images: [],
              systemPrompt: t.systemPrompt ?? this.env.systemPrompt(),
              model: t.model,
              cwd: t.cwd ?? this.env.cwd,
              mcp: { url: this.env.mcpUrl, token: mcpToken, ...(stable ? { listed: this.mcp.listedNames(t.chatId, true) } : {}) },
              ...(stable ? { stable, descriptions: this.mcp.stableDescriptions() } : {}),
              // A friend session (onlyTools) lists only its own tools. An engine with one catalog connection
              // (OpenCode) switches every other tool off for the turn.
              ...(t.onlyTools
                ? { bare: true, ...(t.engineSearch ? { engineSearch: true } : {}), hiddenTools: this.mcp.catalogExcept(t.onlyTools) }
                : {
                    // A pass's own tools (passOnly) stay on for the pass that names them.
                    hiddenTools: [
                      ...this.mcp.hiddenFor(t.chatId, stable),
                      ...(t.krewbotTools ? this.mcp.notIn(t.krewbotTools) : []),
                    ].filter((n) => !t.krewbotTools?.has(n)),
                  }),
              ...(t.stateDir ? { stateDir: t.stateDir } : {}),
              ...(t.asChat ? { workersListed: true } : {}),
              ...(t.resume ? { sessionId: t.resume.sessionId } : {}),
              modelEndpoint: this.env.modelEndpoint(),
              sandboxProfile: t.sandboxProfile ? t.sandboxProfile() : this.env.sandboxProfile(),
              afterShell: this.afterShell(),
              afterTool: this.afterTool(watched, t.chatId),
              guard: (g) =>
                this.counted(watched, g, () => {
                  const refusal = t.refuse?.(g.call, g.rawName);
                  if (refusal) return Promise.resolve({ decision: "deny", reason: refusal });
                  return this.guard(g);
                }),
              signal: ctl.signal,
              onProcess: (pid: number, exited: Promise<unknown>) => this.process(pid, exited, watched),
            },
            traceSink,
          ),
        (o) => ({ text: (blocks.get(lastBlock) ?? "").trim(), ...(o.ok ? {} : { error: o.error }) }),
      );
      const text = (blocks.get(lastBlock) ?? "").trim();
      const toolCalls = [...calls.values()];
      this.env.usage?.turn(
        runtime.engine,
        resultOf(outcome, !!(watched?.stuckOn || watched?.silent)),
        (Date.now() - started) / 1000,
        t.source,
      );
      counted = true;
      const session = { engine: runtime.engine, ...(sessionId ? { sessionId } : {}) };
      // A worker's or scheduled run's: no card follows. A friend session's refusal doesn't make the owner's own
      // passes wait (friends pause on their own; its retries would keep extending the wait).
      outcome = this.limited(outcome, false, t.source !== "friends");
      const note = this.stoppedNote(watched);
      if (note) return { ok: false, text, error: note, toolCalls, ...session };
      // A friend's run never warns the owner (decision of 2026-11-25): the friends service pauses on `code`.
      if (!outcome.ok && outcome.code === "free_limit" && t.source !== "friends") this.env.freeLimit?.();
      if (!outcome.ok && outcome.code) return { ok: false, text, error: outcome.error, toolCalls, ...session, code: outcome.code };
      if (outcome.ok) return { ok: true, text, toolCalls, ...session };
      const resumeFailed = !!t.resume && !outcome.cancelled && SESSION_MISSING.test(outcome.error);
      return { ok: false, text, error: outcome.error, toolCalls, ...session, ...(resumeFailed ? { resumeFailed } : {}) };
    } finally {
      if (!counted) this.env.usage?.turn(runtime.engine, "failed", (Date.now() - started) / 1000, t.source);
      this.unwatch(watched);
      this.env.desktopEnd?.(t.chatId, ctl.signal);
      if (t.passId) this.env.ranOn?.(t.passId);
      this.hiddenStops.delete(ctl);
      t.signal?.removeEventListener("abort", onAbort);
      this.mcp.revokeToken(mcpToken);
    }
  }

  /** When things happen (TurnEnvironment.now). */
  private now(): number {
    return this.env.now?.() ?? Date.now();
  }

  private get stuckAfterMs(): number {
    return this.env.stuck?.afterMs ?? STUCK_AFTER_MS;
  }

  /** Starts watching a task for silence, and for being stuck when that's on; `stop` ends it. */
  /** `stable`: a run on the stable context, listing the fixed core; its repeated looks can name the way on (wayOut). */
  private watch(stop: () => void, cpu?: CpuReader, stable = false): Watched | undefined {
    const stuck = this.env.stuck;
    if (!stuck) return undefined;
    const w: Watched = {
      watch: new TaskWatch(Date.now()),
      stop,
      cpu,
      stuckRule: stuck.on(),
      repeats: new Repeats(Date.now, stable ? (tool) => this.mcp.wayOut(bareTool(tool)) : undefined),
    };
    this.watched.add(w);
    this.watchTimer ??= setInterval(() => this.lookAtWatched(), Math.min(stuck.checkEveryMs ?? STUCK_CHECK_MS, SILENT_CHECK_MS));
    return w;
  }

  /** What a watched task that was stopped says, or undefined when it wasn't. */
  private stoppedNote(w: Watched | undefined): string | undefined {
    if (w?.capped) return cappedNote(this.env.stuck?.runCapMs ?? RUN_CAP_MS, w.capped.step);
    if (w?.silent) return SILENT_NOTE;
    if (w?.repeated) return REPEAT_NOTE;
    return w?.stuckOn ? stuckNote(w.stuckOn, this.stuckAfterMs) : undefined;
  }

  private unwatch(w: Watched | undefined) {
    if (!w) return;
    this.watched.delete(w);
    if (!this.watched.size) {
      clearInterval(this.watchTimer);
      this.watchTimer = undefined;
    }
  }

  private lookAtWatched() {
    const stuck = this.env.stuck;
    if (!stuck) return;
    for (const w of this.watched) {
      if (w.stuckOn || w.silent || w.capped) continue;
      const running = w.watch.running();
      if (w.cap?.clock.look(Date.now(), w.cap.paused(), running.length)) {
        w.capped = running.length ? { step: running.join("; ") } : {};
        log.warn("stopping a scheduled run at its time cap", { during: running.length });
        w.stop();
        continue;
      }
      if (w.hold?.()) w.watch.sign(Date.now());
      if (w.watch.silentFor(Date.now()) >= (stuck.silentAfterMs ?? SILENT_AFTER_MS)) {
        w.silent = true;
        log.warn("stopping a silent task");
        w.stop();
        continue;
      }
      if (!w.stuckRule) continue;
      const on = w.watch.check(Date.now(), w.cpu ?? stuck.cpu, this.stuckAfterMs);
      if (!on) continue;
      w.stuckOn = on;
      log.warn("stopping a stuck task", { on });
      w.stop();
    }
  }

  /** A call as the tool it runs: run_tool runs our own tools too (McpEndpoint), and an app's stays run_tool. */
  private ownCall(name: string, input: unknown): { name: string; input: unknown } {
    const inner = (input ?? {}) as { name?: unknown; input?: unknown };
    if (name !== "run_tool" || typeof inner.name !== "string" || !this.mcp.isOwn(bareTool(inner.name))) return { name, input };
    return { name: bareTool(inner.name), input: inner.input };
  }

  /** The sink, with every call counted as a sign of life of the watched task, and the links results show kept (leakAsk). */
  private watchedSink(w: Watched | undefined, chatId: string, sink: TurnSink): TurnSink {
    const finished = sink.toolFinished;
    sink = { ...sink, toolFinished: (t) => (this.approvals.sawLinks(chatId, t.output), finished(t)) };
    if (this.approvals.neverAsks(chatId)) {
      const started = sink.toolStarted;
      const calls = new Map<string, { name: string; input: unknown }>();
      sink.toolStarted = (t) => {
        this.approvals.wrote(chatId, t.input);
        calls.set(t.toolCallId, this.ownCall(bareTool(t.rawName), t.input));
        started(t);
      };
      sink.toolFinished = (t) => {
        const call = calls.get(t.toolCallId);
        const name = call?.name ?? "";
        // A search's results come from the search itself (Approvals.searchFound): its text may be a model's, written from the query.
        if (/^web_?search$/i.test(name)) return finished(t);
        const web = /^(?:browser_|web_?fetch$)/i.test(name);
        // The rest holds the assistant's own words (chats, To-do, memory). Claude Code's WebFetch answers in a model's words,
        // and a connected app may too: its links aren't ones to open.
        const shows = /^(?:mail_search|mail_read|calendar_list|webfetch|browser_\w+)$/.test(name);
        const url = (call?.input as { url?: unknown } | undefined)?.url;
        const base = call?.name.startsWith("browser_")
          ? /^Browser page: (\S+)/m.exec(t.output)?.[1]
          : typeof url === "string"
            ? url
            : undefined;
        const inner = name === "run_tool" ? (call?.input as { name?: unknown } | undefined)?.name : name;
        const app = typeof inner === "string" && inner.includes("__") ? inner : undefined;
        if (call && t.ok) this.approvals.wasShown(chatId, t.output, { base, given: !web, words: !shows, app });
        finished(t);
      };
    }
    if (!w) return sink;
    const sign = () => w.watch.sign(Date.now());
    // Our own tools' calls, whose results may be marked to wait on (ToolResult.wait).
    const ours = new Map<string, { name: string; input: unknown }>();
    return {
      textDelta: (k, t) => (sign(), sink.textDelta(k, t)),
      toolStarted: (t) => {
        w.repeats.started(t.toolCallId, t.rawName, t.input);
        if (bareTool(t.rawName) !== t.rawName || this.mcp.hasTool(t.rawName))
          ours.set(t.toolCallId, { name: bareTool(t.rawName), input: t.input });
        // Its last words take no tools: a call ends them.
        if (w.wordsOnly) w.stop();
        w.watch.toolStarted(
          t.toolCallId,
          `${friendlyToolName(t.rawName, (n) => this.mcp.title(n), t.input)}: ${toolSummary(t.rawName, t.input)}`,
          Date.now(),
        );
        sink.toolStarted(t);
      },
      toolFinished: (t) => {
        w.watch.toolFinished(t.toolCallId, Date.now());
        sink.toolFinished(t);
        const call = ours.get(t.toolCallId);
        ours.delete(t.toolCallId);
        const wait = call ? this.mcp.tookWait(chatId, call.name, call.input) : undefined;
        if (w.repeats.finished(t.toolCallId, t.ok, t.output, wait)) this.stopRepeating(w, chatId);
      },
      checkpoint: (x) => (sign(), sink.checkpoint(x)),
      session: (x) => ((w.session = x), sign(), sink.session(x)),
      activity: () => (sign(), sink.activity?.()),
      waiting: (on) => ((w.watch.waiting = on), sign(), sink.waiting?.(on)),
      quiet: (until) => ((w.watch.quietUntil = until), sign()),
      generation: (g) => sink.generation?.(g),
      compactsAt: (n) => sink.compactsAt?.(n),
      ...(sink.engineModel ? { engineModel: (m: string) => sink.engineModel!(m) } : {}),
    };
  }

  private approvalDecision(a: Approval, waiting: boolean) {
    if (!this.chats.exists(a.chatId)) return;
    const asker = this.approvals.askerOf(a.id);
    if (this.gone(asker)) {
      if (a.status === "approved") this.approvals.drop(a.id, GONE_REASON);
      return;
    }
    const parent = a.parentChatId;
    const text =
      a.status === "approved"
        ? approvedNote(a.id, this.approvals.forAgent(a.action), a.says)
        : `#${a.id} ${REJECTED} Continue independent work.`;
    if (this.runningWorker(a)) {
      // A tool waiting on this exact decision already has its own continuation.
      if (!waiting) this.replyToWorker(a.chatId, text);
    } else if (a.status === "approved") {
      // A scheduled run still has the page: its chat is told once the page is handed over (Approvals.moveOpen).
      if (parent && a.tool.startsWith("browser_") && this.chats.worker(a.chatId).endedAt === undefined) return;
      this.answerTo(this.answeredIn(a), text, asker);
    }
  }

  /**
   * An answer to a chat that isn't a running worker's continuation. A worker that has ended acts on it in its own chat,
   * and what it then says reaches the chat it reports to, as its report did ("table booked"); any other chat answers
   * the person itself.
   */
  private answerTo(chatId: string, text: string, asker: string | undefined) {
    const w = this.chats.parentOf(chatId) ? this.chats.worker(chatId) : undefined;
    if (!w || w.scheduleId || w.endedAt === undefined) {
      this.sendSystem(chatId, text, { hidden: true, asker });
      return;
    }
    this.sendSystem(chatId, text, { hidden: true, asker }, (reply) => {
      // Only a step that went through: a stopped or failed turn says nothing, and one that asked again has its card.
      const said = reply?.status === "complete" && !reply.error ? textOf(reply) : "";
      if (!said || this.approvals.pendingForWorker(chatId) || !this.chats.exists(w.chatId) || this.chats.isClosing(w.chatId)) return;
      const message = this.chats.addHiddenMessage(
        w.chatId,
        "system",
        [{ type: "text", text: `The worker "${w.title}" finished. Its report:\n${said}` }],
        asker,
      );
      this.enqueue(w.chatId, { kind: "system", message, ...(asker !== undefined ? { asker } : {}) });
    });
  }

  /** A worker of a chat's that still runs: a card of its own is answered by continuing it (replyToWorker). */
  private runningWorker(a: Approval): boolean {
    if (!a.parentChatId) return false;
    const w = this.chats.worker(a.chatId);
    return !w.scheduleId && w.endedAt === undefined;
  }

  /**
   * Where an answer that isn't a running worker's continuation goes: a scheduled run's to its schedule's chat; a card of
   * a worker that had ended (its chat woken since by its own workers' results, where it asked) to that chat, which acts
   * on it as any chat does. A card is never left that nobody can answer.
   */
  private answeredIn(a: Approval): string {
    if (!a.parentChatId || this.chats.worker(a.chatId).scheduleId) return a.parentChatId ?? a.chatId;
    return a.chatId;
  }

  /** A closed page never authorizes its replacement. Retry requests a new review. */
  retryApproval(a: Approval, asker: string) {
    const parent = a.parentChatId;
    const when = a.expiredReason?.endsWith(AFTER_APPROVED) ? "after they approved it, before it was done" : "before they decided";
    const text = `The user asked to try this again: ${a.action}. #${a.id} expired ${when}, because its page closed. Open the page again, redo that step, and ask for a new approval.`;
    if (parent) this.checkWorkerAnswer(a.chatId, undefined, asker);
    if (this.runningWorker(a)) {
      this.replyToWorker(a.chatId, text, `approval-${a.id}`);
      return;
    }
    this.answerTo(this.answeredIn(a), text, this.approvals.askerOf(a.id));
  }

  /** The original request identifies the owning chat: a running worker continues; any other chat, an ended worker's too, is told. */
  cardAnswered(chatId: string, text: string, asker?: string, id?: string) {
    if (!this.chats.exists(chatId)) return;
    if (id && this.chats.parentOf(chatId) && !this.chats.worker(chatId).scheduleId && this.chats.worker(chatId).endedAt === undefined) {
      this.replyToWorker(chatId, text);
      return;
    }
    this.answerTo(chatId, text, asker);
  }

  handBackWorker(id: string, page: string, note: string) {
    const w = this.chats.worker(id);
    const text = note + " Take a fresh snapshot before continuing.";
    const q = w.question;
    // Only a live subagent owns an engine task. A resumed worker may finish its reply
    // without another tool step, so it must receive returns through the continuation queue.
    if (!q && w.state === "running" && this.chats.taskOf(id)) {
      void this.correctWorker(id, text)
        .catch(() => false)
        .then((accepted) => {
          if (!accepted) this.replyToWorker(id, text, `page-${page}`);
        });
      return;
    }
    const card = q?.kind === "card" && this.chats.getMessage(q.id).parts.some((p) => p.type === "card" && p.browser?.id === page);
    this.replyToWorker(id, text, card ? q.id : `page-${page}`);
  }

  /** A removed guest's account (hosted): nothing runs as them any more. */
  private gone(asker: string | undefined): boolean {
    const guests = this.env.guests?.();
    return !!asker && !!guests && !guests.includes(asker);
  }

  /** `first`: ahead of what's queued (a wake: the reply it takes is already coming). */
  private enqueue(chatId: string, item: QueueItem, first = false) {
    if (this.shuttingDown && item.kind === "system") return item.onReply?.();
    const q = this.queues.get(chatId) ?? [];
    if (first) q.splice(q.findIndex((i) => i.kind !== "wake") === -1 ? q.length : q.findIndex((i) => i.kind !== "wake"), 0, item);
    else q.push(item);
    this.queues.set(chatId, q);
    // Nothing new starts once shutting down: a worker ending then woke its chat on the closing database (CI).
    if (!this.running.has(chatId) && !this.frozen && !this.shuttingDown) void this.drain(chatId);
  }

  /**
   * The handoff's freeze: user messages and background passes are refused with `reason`; system messages
   * queue and run after `unfreeze` (if the handoff fails). Resolves when no turn is running, cancelling
   * what still runs after `timeoutMs`.
   */
  async freeze(reason: string, timeoutMs = 60_000): Promise<void> {
    this.frozen = reason;
    const running = [...this.running.keys()];
    const idle = Promise.all(running.map((id) => this.idle(id)));
    const late = await Promise.race([idle.then(() => false), Bun.sleep(timeoutMs).then(() => true)]);
    if (late) {
      for (const id of this.running.keys()) this.cancel(id);
      await Promise.all([...this.running.keys()].map((id) => this.idle(id)));
    }
  }

  unfreeze(): void {
    this.frozen = undefined;
    for (const chatId of this.queues.keys()) if (!this.running.has(chatId)) void this.drain(chatId);
  }

  get isFrozen(): boolean {
    return !!this.frozen;
  }

  private async drain(chatId: string) {
    this.resumeWaiting.delete(chatId);
    const release = this.env.hold?.(`turn in ${chatId}`) ?? (() => {});
    try {
      await this.drainHeld(chatId);
    } finally {
      release();
    }
    this.notifyIdle(chatId);
  }

  private notifyIdle(chatId: string) {
    if (this.running.has(chatId)) return;
    // Idle only now, so whoever waits for it sees the machine free too.
    for (const r of this.idleWaiters.get(chatId) ?? []) r();
    this.idleWaiters.delete(chatId);
  }

  private async drainHeld(chatId: string) {
    // A freeze lets the running turn finish but starts nothing new (the waiters are told it's idle).
    while (!this.frozen && !this.shuttingDown && this.queues.get(chatId)?.length) {
      // A turn with messages takes a waiting wake reply itself (the engine shows it first).
      // One person's messages per turn: its Mac tools run on that person's Mac (security #15).
      // KrewBot's notes and wakes go as their person's (an approval's, a worker's); those with none, with any turn.
      const q = this.queues.get(chatId)!;
      // A wake with several people's results: stopped on its own (their notes, queued after it, answer each).
      const split = q[0]!.kind === "wake" && !!q[0]!.split;
      // One answered in an earlier reply's place: a turn of its own.
      const again = q.findIndex((i) => i.kind === "system" && !!i.into);
      if (again === 0 && this.chats.movedOn((q[0] as MessageItem).message)) {
        (q.shift() as Extract<MessageItem, { kind: "system" }>).onReply?.();
        continue;
      }
      const asker = split || again === 0 ? undefined : q.map(personOf).find((a) => a !== undefined);
      const other = split || again === 0 ? 1 : q.findIndex((i) => personOf(i) !== undefined && personOf(i) !== asker);
      const end = Math.min(...[other, again].filter((n) => n > 0), q.length);
      let batch = q.splice(0, end);
      // A removed guest's: nothing runs as them (as resumeQueued drops theirs); a reply the engine started with their
      // worker's result is stopped. What's no one's goes back first, to run on its own.
      const gone = split || this.gone(asker);
      if (gone && !split) {
        q.unshift(...batch.filter((i) => personOf(i) === undefined));
        batch = batch.filter((i) => personOf(i) !== undefined);
        for (const i of batch) {
          if (i.kind !== "wake") this.chats.rejectQueued(i.message);
          if (i.kind === "system") i.onReply?.();
          else if (i.kind === "user") i.watch?.finish();
        }
        if (!batch.some((i) => i.kind === "wake")) continue;
      }
      const items = gone ? [] : batch.filter((i): i is MessageItem => i.kind !== "wake");
      // A wake alone: its reply runs on its results' person's Mac; one that's no one's, on the chat's asker's (the
      // owner's if that guest was removed).
      if (!gone && !items.length && this.chats.exists(chatId)) {
        if (asker !== undefined) this.chats.setAsker(chatId, asker);
        else if (this.gone(this.chats.askerOf(chatId))) this.chats.setAsker(chatId, "");
      }
      const ctl = new AbortController();
      this.running.set(chatId, Object.assign(ctl, { asker: gone ? undefined : asker }));
      this.chats.setBusy(chatId, true);
      let reply: Message | undefined;
      try {
        for (const i of items) if (i.kind === "user") i.watch?.started();
        if (items.length) reply = await this.runTurn(chatId, items, ctl.signal);
        else
          await this.runWake(
            chatId,
            ctl.signal,
            () => ctl.abort(),
            gone,
            batch.flatMap((i) => (i.kind === "wake" ? i.results : [])),
          );
      } catch (err) {
        log.error("turn crashed", { chatId, error: String(err) });
      } finally {
        for (const i of items)
          if (i.kind === "system") i.onReply?.(reply);
          else i.watch?.finish(ctl.signal.aborted && reply?.status !== "error" ? undefined : reply);
        this.env.desktopEnd?.(chatId, ctl.signal);
        this.env.turnOver?.(chatId);
        this.running.delete(chatId);
        this.stopNotes.delete(chatId);
        this.chats.setBusy(chatId, false);
      }
    }
    if (!this.queues.get(chatId)?.length) {
      try {
        await this.env.chatIdle?.(chatId);
      } catch (err) {
        log.warn("chat-idle hook failed", { chatId, error: String(err) });
      }
    }
  }

  /** Workers: each of the chat's agent's background subagents is its own chat, streamed as it runs. */
  private workerHost(chatId: string, engine: EngineId): WorkerHost {
    return {
      started: (w) => this.workerStarted(chatId, engine, w),
      // Kept as a hidden note too, as a worker's report is (its end): a restart before the agent answered it resumes it.
      commandEnded: (c) => {
        if (!this.chats.exists(chatId)) return;
        const text = `The background command "${c.title}" ended: ${c.summary}`;
        this.keepResult(chatId, c.taskId, this.chats.addHiddenMessage(chatId, "system", [{ type: "text", text }], c.person), c.person);
      },
      // Its reply is the person's whose results it carries (security #15); a removed guest's is stopped (drainHeld).
      // It goes first: the next turn takes the reply the engine started, so no other person's turn may come before
      // it. Several people's: it's stopped, and each one's results are answered in a turn of theirs, after it.
      woke: (results) => {
        const people = new Set(results.map((r) => r.person).filter((p) => p !== undefined));
        if (people.size > 1) {
          this.enqueue(chatId, { kind: "wake", results, split: true }, true);
          return this.answerApart(chatId, results);
        }
        // Their notes stay until a turn of their person's takes the reply (taken): another person's stops it.
        const [asker] = people;
        this.enqueue(chatId, { kind: "wake", results, ...(asker !== undefined ? { asker } : {}) }, true);
      },
      // A command's that read from outside (a curl or wget): what the turn sends out asks first, as after a foreground one.
      // A person's turn has its reply already: the note is answered there. A wake's, once its reply appears (runWake).
      taken: (results) => {
        for (const r of results)
          if (this.waking.has(chatId)) this.resultNotes.delete(`${chatId} ${r.taskId}`);
          else this.took(chatId, r.taskId);
        if (results.some((r) => r.untrusted)) this.approvals.readUntrusted(chatId);
      },
      // Into a turn of the same person's (or no one's results): answered there, so its note isn't resumed after a
      // restart (a command's that read from outside: what this turn sends out asks first). Another person's (put into
      // it, or kept out of it): answered in a turn of theirs, after it; one put into this turn, what it read is from
      // outside, so what this turn sends out asks first.
      during: (results, person) => {
        const apart = results.filter((r) => r.person !== undefined && r.person !== person);
        for (const r of results) if (!apart.includes(r)) this.took(chatId, r.taskId);
        if (apart.length || results.some((r) => r.untrusted)) this.approvals.readUntrusted(chatId);
        this.answerApart(chatId, apart);
      },
    };
  }

  /** A turn took a result: its note stays in the chat's history (seeds) but isn't resumed after a restart. */
  private took(chatId: string, taskId: string) {
    const note = this.resultNotes.get(`${chatId} ${taskId}`);
    this.resultNotes.delete(`${chatId} ${taskId}`);
    if (note) this.chats.markTaken(note.message.id);
  }

  /** A background task's result note, kept until the main agent's model call takes it. */
  private keepResult(chatId: string, taskId: string, message: Message, person: string | undefined) {
    const note: MessageItem = { kind: "system", message, ...(person !== undefined ? { asker: person } : {}), result: true };
    if (this.apartEarly.delete(`${chatId} ${taskId}`)) this.enqueue(chatId, note);
    else this.resultNotes.set(`${chatId} ${taskId}`, note);
  }

  /** Results answered in a turn of their own person's each (in order, through the queue). */
  private answerApart(chatId: string, results: BackgroundResult[]) {
    for (const r of results) {
      const note = this.resultNotes.get(`${chatId} ${r.taskId}`);
      this.resultNotes.delete(`${chatId} ${r.taskId}`);
      if (note) this.enqueue(chatId, note);
      else this.apartEarly.add(`${chatId} ${r.taskId}`);
    }
  }

  private workerStarted(
    chatId: string,
    engine: EngineId,
    w: { taskId: string; title: string; brief: string; person?: string },
  ): StartedWorker {
    this.startingWorkers.shift();
    const worker = this.chats.createWorker(chatId, w.title, { taskId: w.taskId, ...(w.person !== undefined ? { asker: w.person } : {}) });
    // Its brief may carry what its chat read from outside; its report carries what it read (end).
    this.approvals.inheritTurn(chatId, worker.id);
    // Native engine workers share the parent's MCP token, but finish independently of its turn.
    const desktop = new AbortController();
    this.desktopWorkers.set(worker.id, desktop);
    const finishDesktop = (cancel: boolean) => {
      this.desktopWorkers.delete(worker.id);
      if (cancel) desktop.abort();
      this.env.desktopEnd?.(worker.id, desktop.signal);
      this.env.turnOver?.(worker.id);
    };
    // The brief is its first message.
    this.chats.addMessage(worker.id, "system", [{ type: "text", text: w.brief }]);
    const stream = new ReplyStream(this.chats.addMessage(worker.id, "agent", [], "streaming"), this.chats, this.events, this.mcp);
    const started = Date.now();
    // The 30-minute stuck rule, per worker: stopped alone, by the engine's stop-task.
    const watched = this.watch(
      () => void this.env.runtime()?.stopWorker?.(chatId, w.taskId),
      () => 0,
      this.env.stable?.(chatId) ?? false,
    );
    return {
      chatId: worker.id,
      sink: this.watchedSink(watched, worker.id, {
        textDelta: (key, text) => stream.text(key, text),
        // Each step, its row's line (Worker.doing) follows: what it's doing now, on its browser's card.
        toolStarted: (t) => (stream.toolStarted(t.toolCallId, t.rawName, t.input), this.chats.workerStepped(worker.id)),
        toolFinished: (t) => (stream.toolFinished(t.toolCallId, t.ok, t.output), this.chats.workerStepped(worker.id)),
        checkpoint: () => {},
        session: () => {},
        // Its tokens count; its context is its own chat's (Usage ripple).
        generation: (g) => this.env.usage?.generation(engine, g, worker.id),
        waiting: (on) => stream.waiting(on),
      }),
      guard: (g) => this.counted(watched, g, () => this.guard(g, stream)),
      afterTool: this.afterTool(watched, worker.id),
      cutOff: () => {
        finishDesktop(true);
        this.unwatch(watched);
        if (!this.slept.has(worker.id)) this.rerun([worker.id], "its process ended");
      },
      end: (status, summary) => {
        finishDesktop(status !== "completed");
        this.unwatch(watched);
        if (this.chats.isClosing(chatId) || !this.chats.exists(worker.id)) return; // its chat is being deleted
        const note = this.stoppedNote(watched);
        if (note) {
          status = "failed";
          summary = note;
        }
        // Stopped for the Mac's sleep: still running to the user (no end), rerun on wake.
        if (this.slept.has(worker.id)) return stream.finish("complete", STOPPED);
        if (status === "completed") stream.finish("complete");
        else if (status === "stopped") stream.finish("complete", STOPPED);
        else stream.finish("error", summary || "The worker failed");
        if (this.approvals.afterUntrusted(worker.id)) this.approvals.readUntrusted(chatId);
        // A worker's run is a turn of its own (Usage ripple); its browsers close with it.
        this.env.usage?.turn(engine, status === "completed" ? "complete" : status, (Date.now() - started) / 1000);
        void this.env.chatIdle?.(worker.id)?.catch((err) => log.warn("chat-idle hook failed", { chatId: worker.id, error: String(err) }));
        if (status === "completed" && this.pauseForInput(worker.id)) return;
        const last = this.chats.workerRun(worker.id);
        const report = last ? textOf(last) || last.error || "" : "";
        const saved = this.finishWithReport(worker.id, report);
        if (saved) this.keepResult(chatId, w.taskId, saved.message, saved.asker);
        this.fillSlots();
      },
    };
  }

  /**
   * Workers cut off before their end (sleep or process loss within this server session): the chat's agent
   * reruns each from its brief, told what was approved while it ran. The old worker and its grants end; the user sees nothing. A server restart closes them instead.
   */
  private rerun(workerIds: string[], why: string): void {
    if (this.shuttingDown) return;
    for (const id of workerIds) {
      if (!this.chats.exists(id)) continue; // its chat was deleted
      const w = this.chats.worker(id);
      const brief = this.chats.briefOf(id);
      const asker = this.chats.askerOf(id);
      const approved = this.approvals.retireWorker(id, "The worker was interrupted");
      this.chats.delete(id);
      this.sendSystem(
        w.chatId,
        `The worker "${w.title}" was cut off before it finished (${why}). Start it again as a worker with the same brief, ` +
          `telling it to first check what it already did and not do it again.` +
          (approved.length
            ? `\nApproved while it ran, maybe already done (it checks before doing any again):\n${approved.join("\n")}`
            : "") +
          `\n\nIts brief:\n${brief}`,
        { hidden: true, asker },
      );
    }
  }

  /**
   * Summarizes the chat's session once its reply under way ends (a shorter context length, localModel.setContext),
   * as the engine does near its limit; nothing when its engine can't or it has no session. Throws the engine's reason.
   */
  async compact(chatId: string): Promise<void> {
    // A reply under way first: its turn would record the same summary again.
    while (this.running.has(chatId) || this.queues.get(chatId)?.length) await this.idle(chatId);
    if (this.frozen || this.shuttingDown) throw new Error(this.frozen ?? "KrewBot is stopping.");
    await this.runCompaction(chatId);
  }

  private async runCompaction(chatId: string): Promise<boolean> {
    const ctl = new AbortController();
    this.running.set(chatId, ctl);
    try {
      this.chats.assertOpen(chatId);
      return await this.compactNow(chatId, ctl.signal);
    } finally {
      this.running.delete(chatId);
      // What came meanwhile runs now.
      if (this.queues.get(chatId)?.length) void this.drain(chatId);
      else this.notifyIdle(chatId);
    }
  }

  private async compactNow(chatId: string, signal: AbortSignal, upTo?: string): Promise<boolean> {
    const runtime = this.env.runtime();
    const sessionId = runtime && this.chats.engineSession(chatId, runtime.engine);
    if (!runtime?.compact || !sessionId) return false;
    const stable = this.env.stable?.(chatId) ?? false;
    const through = upTo ?? this.toldThrough(chatId, runtime.engine);
    const r = await runtime.compact({
      chatId,
      sessionId,
      prompt: "",
      images: [],
      systemPrompt: this.env.systemPrompt(chatId),
      ...(stable
        ? {
            stable,
            descriptions: this.mcp.stableDescriptions(),
            hiddenTools: this.mcp.hiddenFor(chatId, stable),
            workersListed: !this.chats.parentOf(chatId),
          }
        : {}),
      model: this.env.model(),
      cwd: this.env.cwd,
      mcp: { url: this.env.mcpUrl, token: "" },
      modelEndpoint: this.env.modelEndpoint(),
      sandboxProfile: this.env.sandboxProfile(),
      guard: async () => ({ decision: "deny", reason: "Only summarizing" }),
      signal,
    });
    if (!r.ok) throw new Error(r.error);
    if (signal.aborted || this.chats.engineSession(chatId, runtime.engine) !== sessionId) return false;
    if (!r.summary.trim()) throw new Error("The model returned an empty summary.");
    this.chats.addCheckpoint(chatId, runtime.engine, r.summary, through);
    this.mcp.compacted(chatId);
    this.env.usage?.compacted(chatId, runtime.engine);
    this.env.compacted?.(chatId);
    return true;
  }

  /**
   * Start fresh (chats.startFresh): its reply under way stops, as Stop does, and its open process closes, so the next
   * turn starts a new engine session with nothing carried over. Not while its workers run: their results go to the
   * session they started from.
   */
  async startFresh(chatId: string): Promise<Message> {
    if (this.chats.unendedWorkers().some((w) => w.chatId === chatId && !w.scheduleId))
      throw RpcError.conflict("I'm still working in this chat. Wait until I finish or stop the work before starting fresh.");
    this.drop(chatId);
    await this.idle(chatId);
    this.stoppedLast.delete(chatId);
    this.env.runtime()?.closeChat?.(chatId);
    const divider = this.chats.startFresh(chatId);
    this.mcp.compacted(chatId);
    this.env.startedFresh?.(chatId);
    return divider;
  }

  /** The chat is being deleted: nothing of it keeps running (its workers stop with its process). */
  forget(chatId: string): void {
    this.drop(chatId);
    this.sentBack.delete(chatId);
    this.hintsGiven.delete(chatId);
    this.env.runtime()?.closeChat?.(chatId);
  }

  private readonly deadlines = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();
  /** Workers stopped on purpose (the person, the chat's agent, a dismissed question) in this server's run; not by an
   *  expiry. A restart ends every running worker, so nothing can wake one of these after it. */
  private readonly stopped = new Set<string>();
  /**
   * Scheduled runs' chats whose last command KrewBot couldn't read went back to the agent: if the next command is
   * unreadable too, with none run between, the step is skipped.
   */
  private readonly sentBack = new Set<string>();
  /** The hints each scheduled run (its chat's id) has had, up to MAX_UNREADABLE_HINTS. */
  private readonly hintsGiven = new Map<string, number>();
  private readonly continuations = new Map<string, string[]>();

  private trackDeadline(w: Worker) {
    if (w.endedAt !== undefined) return this.clearDeadline(w.id);
    const at = w.question?.expiresAt ?? w.startedAt + WORKER_LIFETIME;
    const previous = this.deadlines.get(w.id);
    if (previous?.at === at) return;
    clearTimeout(previous?.timer);
    const timer = setTimeout(() => this.expireWorker(w.id), Math.max(0, at - this.now()));
    this.deadlines.set(w.id, { at, timer });
  }

  private clearDeadline(id: string) {
    clearTimeout(this.deadlines.get(id)?.timer);
    this.deadlines.delete(id);
    this.continuations.delete(id);
  }

  private pauseForInput(id: string): boolean {
    const w = this.chats.worker(id);
    if (w.scheduleId || w.endedAt !== undefined || this.shuttingDown) return false;
    if (this.continuations.has(id)) {
      this.chats.queueContinuation(id);
      this.fillSlots();
      return true;
    }
    const message = workerRequest(this.chats, id);
    const approval = this.approvals.pendingForWorker(id);
    const page = this.env.manualPage?.(id);
    if (!message && !approval && !page) return false;
    const questionId = message?.id ?? (approval ? `approval-${approval.id}` : `page-${page}`);
    const expiresAt = Math.min(
      (message?.createdAt ?? approval?.createdAt ?? this.now()) + INPUT_WAIT,
      w.startedAt + WORKER_LIFETIME,
      approval?.expiresAt ?? Infinity,
    );
    this.chats.pauseWorker(id, { id: questionId, kind: message ? "card" : approval ? "approval" : "page", expiresAt });
    this.fillSlots();
    return true;
  }

  private expireWorker(id: string): boolean {
    const deadline = this.deadlines.get(id);
    if (!deadline || this.now() < deadline.at) return false;
    void this.stopWorker(id, { expired: true }).catch((error) => log.warn("worker expiry failed", { id, error: String(error) }));
    return true;
  }

  checkWorkerAnswer(id: string, questionId: string | undefined, asker: string) {
    const w = this.chats.worker(id);
    if (w.scheduleId) return;
    if (this.gone(asker) || this.chats.askerOf(id) !== asker)
      throw RpcError.forbidden("Only the person who requested this work can answer");
    // Stopped by the person: nothing of it happens any more. A card it asked since (its chat woken by its own workers'
    // results) closes, as its cards did at the stop.
    if (w.endedAt !== undefined && this.stopped.has(id)) {
      this.approvals.retireWorker(id, "The worker stopped");
      throw RpcError.conflict("This question is no longer available");
    }
    // A worker that has ended can still ask: its chat is woken by its own workers' results. An approval still pending
    // (a stop expires them) and a question asked since the end are answered as any chat's (answeredIn, cardAnswered).
    if (w.endedAt !== undefined && (questionId === undefined || this.chats.getMessage(questionId).createdAt > w.endedAt)) return;
    if (w.endedAt !== undefined || (questionId && w.question?.id !== questionId))
      throw RpcError.conflict("This question is no longer available");
    if (this.expireWorker(id)) throw RpcError.conflict("This question expired");
  }

  /** Keep every answer. A different page's return cannot answer the question currently on screen. */
  private replyToWorker(id: string, text: string, questionId?: string) {
    if (!this.deadlines.has(id) || this.expireWorker(id)) return;
    this.continuations.set(id, [...(this.continuations.get(id) ?? []), text]);
    const waiting = this.chats.worker(id).question;
    if (waiting && (!questionId || questionId === waiting.id)) {
      this.chats.queueContinuation(id);
      this.fillSlots();
    }
  }

  /** Chats' worker slots in use and how many there are: one of workers.max is kept for scheduled tasks. */
  private chatSlots(): { used: number; max: number } {
    // Starts allowed but not started yet count too: two in a row can't both take the last slot.
    this.startingWorkers = this.startingWorkers.filter((at) => Date.now() - at < STARTING_MS);
    const used = this.chats.unendedWorkers().filter((w) => !w.scheduleId && !w.question).length + this.startingWorkers.length;
    return { used, max: Math.max(1, (this.env.maxWorkers?.() ?? 4) - 1) };
  }

  /** Slots are free (a worker ended): the oldest waiting workers start, by themselves. */
  fillSlots(): void {
    if (this.shuttingDown) return;
    for (const w of this.chats.waitingWorkers()) {
      if (this.chats.isClosing(w.chatId) || this.chats.isClosing(w.id)) continue;
      if (this.expireWorker(w.id)) continue;
      const { used, max } = this.chatSlots();
      if (used >= max) return;
      void this.runWaiting(w.id).catch((err) => log.warn("a waiting worker failed to run", { workerId: w.id, error: String(err) }));
    }
  }

  /** Scheduled and waiting workers own a session. Finish it even if the parent no longer needs the report. */
  private finishWithReport(id: string, report: string) {
    const saved = this.chats.finishWithReport(id, (ended) =>
      ended.state === "done"
        ? `The worker "${ended.title}" finished. Its report:\n${report}`
        : `The worker "${ended.title}" ${ended.state === "stopped" ? "was stopped" : `failed: ${report || "an error"}`}.`,
    );
    this.env.finishWorkerPages?.(id);
    return saved;
  }

  private async closeWorkerSession(id: string) {
    await this.idle(id);
    this.env.runtime()?.closeChat?.(id);
    return this.chats.exists(id);
  }

  private async runWaiting(id: string): Promise<void> {
    const asker = this.chats.askerOf(id);
    if (this.gone(asker)) {
      this.chats.endStopped(id);
      return;
    }
    const w = this.chats.startWaiting(id);
    const answers = this.continuations.get(id);
    const brief = answers
      ? this.chats.addHiddenMessage(id, "system", [{ type: "text", text: answers.join("\n") }], asker)
      : this.chats.listMessages(id, { limit: 1 }).messages[0];
    this.continuations.delete(id);
    const reply =
      brief && (await new Promise<Message | undefined>((onReply) => this.enqueue(id, { kind: "system", message: brief, onReply })));
    try {
      if (!(await this.closeWorkerSession(id))) return;
      if (reply?.status === "complete" && !reply.error && this.pauseForInput(id)) {
        return;
      }
      if (!this.chats.exists(w.chatId) || this.chats.isClosing(w.chatId)) {
        this.chats.endWorker(id);
        this.env.finishWorkerPages?.(id);
        return;
      }
      if (this.approvals.afterUntrusted(id)) this.approvals.readUntrusted(w.chatId);
      const saved = this.finishWithReport(id, reply ? textOf(reply) || reply.error || "" : "");
      if (saved) this.enqueue(w.chatId, { kind: "system", message: saved.message, asker: saved.asker });
    } finally {
      this.fillSlots();
    }
  }

  /** Stop on a worker's row: that worker only. */
  async stopWorker(workerId: string, o: { expired?: boolean } = {}): Promise<void> {
    const w = this.chats.worker(workerId);
    if (!o.expired) this.stopped.add(workerId);
    const taskId = this.chats.taskOf(workerId);
    if (!w.scheduleId && !w.endedAt) {
      retireWorkerCards(this.chats, workerId);
      this.approvals.retireWorker(workerId, "The worker stopped");
      void this.env.closeWorkerPages?.(workerId).catch((err) => log.warn("worker pages could not close", { workerId, error: String(err) }));
    }
    if (w.question || w.state === "waiting") {
      this.chats.endStopped(workerId);
      return;
    }
    if (w.state !== "running") return;
    if (w.scheduleId) this.approvals.expire("the worker was stopped", () => true, workerId);
    if (this.slept.delete(workerId)) {
      this.chats.endStopped(workerId); // held for the sleep: it just ends
      return;
    }
    // Its own session (a scheduled run; one that waited for its slot): its turn is cancelled, and
    // what ran it ends it.
    if (w.scheduleId || !taskId) {
      if (!this.drop(workerId)) this.chats.endStopped(workerId);
      return;
    }
    // One its engine no longer runs (cut off meanwhile) just ends here.
    if (!(await this.env.runtime()?.stopWorker?.(w.chatId, taskId))) this.chats.endStopped(workerId);
  }

  /**
   * The chat's agent corrects a running worker: noted in the worker's chat, and the worker gets it at its
   * next step. False when it isn't running (it ended meanwhile).
   */
  async correctWorker(workerId: string, note: string): Promise<boolean> {
    const w = this.chats.worker(workerId);
    const taskId = this.chats.taskOf(workerId);
    if (w.state !== "running" || w.question || w.scheduleId || this.slept.has(workerId)) return false;
    if (!(await this.env.runtime()?.correctWorker?.(taskId ? w.chatId : workerId, taskId, note))) return false;
    this.chats.addMessage(workerId, "system", [{ type: "text", text: `Correction: ${note}` }]);
    return true;
  }

  earlierRuns(scheduleId: string, timeZone: string): string {
    const runs = this.chats.runsOf(scheduleId, EARLIER_RUNS).map((w) => ({
      startedAt: w.startedAt,
      result: w.result ?? "done",
      approved: this.approvals.approvedIn(w.id, EARLIER_APPROVED),
    }));
    return earlierRunsText(runs, timeZone);
  }

  /** A scheduled worker can finish after its task was changed or deleted. Defer schedule effects until acceptance. */
  async runScheduled(
    chatId: string,
    scheduleId: string,
    title: string,
    brief: string,
    first: boolean,
    watch = false,
    ends = false,
    untrusted = false,
    { fails = 0, failing, late, dueAt, missed, carries, repeats }: RunContext = {},
  ) {
    const worker = this.chats.createWorker(chatId, title, { scheduleId, dueAt, missed });
    // Its brief was written after its chat read something from outside, or shows reports of runs that did.
    if (untrusted) this.approvals.readUntrusted(worker.id);
    const link = this.env.brief?.(scheduleId);
    if (link?.others) this.approvals.readUntrusted(worker.id);
    const asker = this.chats.askerOf(worker.id);
    const remember = this.mcp.scheduleRunStarted(scheduleId, worker.id);
    const reply = await this.systemReply(
      worker.id,
      `${brief}\n\n${link ? `${link.ask}\n\n` : ""}${RUN_ENDING}${carries ? NOT_REACHED_ASK : ""}${watch ? WATCH_RUN : ""}${ends ? WATCH_ENDS : ""}`,
      {
        asker,
      },
    ).finally(() => {
      this.mcp.scheduleRunEnded(worker.id);
      this.hintsGiven.delete(worker.id);
      this.sentBack.delete(worker.id);
    });
    if (!(await this.closeWorkerSession(worker.id))) return { result: "deleted" };
    const ended = this.chats.endWorker(worker.id);
    // It ended by itself, with a report. One that says it couldn't do its task is a failed run in Schedules (its state,
    // the count, the notice), but its page, its report and what it found are handled as any finished run's.
    const finished = ended.state === "done" || (ended.state === "failed" && !!reply && reply.status !== "error");
    // A page it left waiting on the user goes to the schedule's chat; the rest close (as any worker's).
    this.env.finishWorkerPages?.(worker.id, finished);
    if (this.chats.isClosing(chatId)) return { result: "deleted" };
    const said = reply ? textOf(reply) || reply.error || "" : "";
    const covered = link && coveredLine(said);
    const lines = runLines(covered?.text ?? said);
    const report = lines.report;
    // Stopped for repeating a failing call (turns/repeats.ts): its row says so.
    const repeated = reply?.status === "error" && reply.error === REPEAT_NOTE;
    // Stopped at the time cap (turns/stuck.ts RUN_CAP_MS): said to the person, whatever runs before it did.
    const capped = reply?.status === "error" && reply.error?.startsWith(CAPPED) ? reply.error : undefined;
    const cappedStep = capped && /It was stopped during a step/.test(capped) ? "step" : undefined;
    // Its Schedules row (chat-store runResult's, or the stop's).
    const result = repeated
      ? REPEAT_RESULT
      : capped
        ? cappedResult(this.env.stuck?.runCapMs ?? RUN_CAP_MS, cappedStep)
        : (ended.result ?? "done");
    // The first run after setup or an edit always reports, even for a quiet success (#21), except a watch's: the user
    // asked to hear only when something matches, and saw the task when it was made. A watch's run that doesn't say to
    // tell stays quiet too. An error reports unless the run before it failed too: Schedules says when it keeps failing.
    const quiet =
      ((!first || watch) && finished && (lines.tell === "no" || (watch && lines.tell === undefined))) ||
      (ended.state === "failed" && !finished && !first && fails > 0 && !capped);
    // It ends only once its finding is told, never on a quiet run or an error.
    const found = ends && !quiet && finished && lines.found;
    const told = capped
      ? `The scheduled task "${title}" was ${capped[0]!.toLowerCase()}${capped.slice(1)}${repeats ? " Its next run starts from the beginning." : ""} Tell the user this plainly and briefly${cappedStep ? ", and keep that the step's outcome is unknown, naming the step, so they can check it" : ""}.`
      : finished
        ? `The scheduled task "${title}" ${ended.state === "failed" ? "couldn't do its job" : "finished"} (its run opens from its Schedules row)${first ? "; its first run since it was set up or changed, so tell the user how it went" : ""}${found ? "; it found what it watched for, so the watch ended" : ""}${watch ? `. Pass on only what's new in it: no recap of earlier reports, nothing as "still" or "unchanged"` : ""}. Its result:\n${report}`
        : `The scheduled task "${title}" ${ended.state === "stopped" ? "was stopped" : `failed: ${report || "an error"}`}.`;
    // Said here, not by a notice right after it. A quiet run's or an error's is said by the notice (tellTrouble).
    const failingTold = !!failing && ended.state === "failed" && (finished || !!capped) && !quiet && this.chats.exists(chatId);
    const note = [told, failingTold && `It couldn't do its job ${failing} times in a row: say so.`, late].filter(Boolean).join("\n");
    return {
      result,
      state: ended.state,
      finished,
      failingTold,
      found,
      // What it named as not reached on its list, for the next run: only a run that ended by itself says.
      // Only from its closing text (after its last tool call): a note it wrote while working isn't its report.
      ...(finished ? { notReached: (reply && runLines(closingText(reply)).notReached) || [] } : {}),
      // A watch's report that reaches the chat: its next runs are shown it as already reported.
      ...(watch && !quiet && finished && report ? { reported: report } : {}),
      untrusted: this.approvals.afterUntrusted(worker.id),
      accept: () => {
        remember?.();
        if (quiet || !this.chats.exists(chatId)) return;
        if (link && covered && finished)
          void link
            .posted(worker.id, report, covered.ids)
            .catch((err) => log.warn("couldn't note what the brief covered", { error: String(err) }));
        this.chats.queueReport(worker.id, chatId, asker, title, note, !!this.approvals.afterUntrusted(worker.id));
        return this.tell(chatId, asker);
      },
    };
  }

  /**
   * Replies in a conversation the chat follows: queued as watch reports are (after a running turn,
   * batched), always as others' content.
   */
  deliverFollow(chatId: string, asker: string, title: string, note: string): Promise<void> {
    if (!this.chats.exists(chatId)) return Promise.resolve();
    this.chats.queueReport(`follow:${chatId}`, chatId, asker, title, note, true);
    return this.tell(chatId, asker);
  }

  /** The database owns pending reports. Only the batching timer is local to this process. */
  private tells = new Map<string, Promise<void>>();

  async resumeReports() {
    await Promise.all(this.chats.pendingReports().map(({ chatId, asker }) => this.tell(chatId, asker)));
  }

  private tell(chatId: string, asker: string): Promise<void> {
    const key = `${chatId} ${asker}`;
    const pending = this.tells.get(key);
    if (pending) return pending;
    const done = Bun.sleep(this.env.resultWindowMs?.() ?? RESULT_WINDOW_MS)
      .then(async () => {
        this.tells.delete(key);
        if (this.shuttingDown || !this.chats.exists(chatId)) return;
        const batch = this.chats.takeReports(chatId, asker, this.gone(asker));
        if (!batch) return;
        if (batch.untrusted) this.approvals.readUntrusted(chatId);
        const wasOpen = [...this.open.keys()].some((k) => k.endsWith(` ${chatId}`));
        const since = Date.now();
        const reply = await new Promise<Message | undefined>((onReply) =>
          this.enqueue(chatId, {
            kind: "system",
            message: batch.message,
            asker,
            onReply,
            ...(batch.follows ? { held: true as const } : {}),
          }),
        );
        if (!reply || !this.chats.exists(chatId)) return;
        // A reply in a followed conversation that matters to no one: no notification.
        const nothing = reply.status !== "error" && NOTHING_TO_TELL.test(textOf(reply).trim());
        if (!nothing)
          this.events.publish({
            type: "alert",
            chatId,
            messageId: reply.id,
            title: batch.titles.length === 1 ? batch.titles[0]! : `${batch.titles.length} scheduled tasks`,
            body: reply.status === "error" ? `Couldn't finish: ${reply.error ?? "error"}` : textOf(reply).slice(0, 240),
          });
        // A follow-up can keep the session open. It must never delay or replace this alert.
        if (wasOpen) return;
        if (this.running.has(chatId)) await this.idle(chatId);
        if (!this.chats.exists(chatId) || this.running.has(chatId) || this.queues.get(chatId)?.length) return;
        if (!this.chats.unendedWorkers().some((w) => w.chatId === chatId && !w.question) && !this.chats.userWroteSince(chatId, since))
          this.env.runtime()?.closeChat?.(chatId);
      })
      .catch((err) => log.warn("scheduled results couldn't reach the chat's agent", { chatId, error: String(err) }));
    this.tells.set(key, done);
    return done;
  }

  /**
   * A reply the main agent started on its own (a worker's result): a turn of its own, if no other took it. `gone`:
   * its person was removed: it's stopped at its first sign, nothing shown.
   */
  private async runWake(chatId: string, signal: AbortSignal, stop: () => void, gone: boolean, results: BackgroundResult[]) {
    const runtime = this.env.runtime();
    const open = runtime && this.open.get(`${runtime.engine} ${chatId}`);
    if (!runtime || !open || !this.chats.exists(chatId)) return;
    const stable = this.env.stable?.(chatId) ?? false;
    const through = this.toldThrough(chatId, runtime.engine);
    const notesOf = () => results.flatMap((r) => this.resultNotes.get(`${chatId} ${r.taskId}`) ?? []);
    const notes = notesOf(); // the engine's `taken` drops them
    // Its reply appears only if there's one to take.
    let stream: ReplyStream | undefined;
    const out = () => {
      if (stream) return stream;
      const reply = this.chats.addMessage(chatId, "agent", [], "streaming");
      const first = this.firstWaiting(chatId) ?? this.waitedAtStop.get(chatId);
      if (first) {
        this.chats.setWaiting(reply.id, first);
        // It answers its results, whose notes may have come after that message: a restart doesn't resume them with it.
        for (const n of [...notes, ...notesOf()]) this.chats.markTaken(n.message.id);
      }
      return (stream = new ReplyStream(reply, this.chats, this.events, this.mcp));
    };
    const watched = this.watch(stop, undefined, stable);
    if (watched) {
      watched.session = this.chats.engineSession(chatId, runtime.engine);
      // Stopping it stops the chat's other workers too (not scheduled runs, on their own): not before a message waits.
      watched.hold = () =>
        !stream &&
        !this.queues.get(chatId)?.length &&
        this.chats.unendedWorkers().some((w) => w.chatId === chatId && !w.question && !w.scheduleId);
    }
    const shown: TurnSink = this.watchedSink(watched, chatId, {
      textDelta: (key, text) => out().text(key, text),
      toolStarted: (t) => out().toolStarted(t.toolCallId, t.rawName, t.input),
      toolFinished: (t) => out().toolFinished(t.toolCallId, t.ok, t.output),
      checkpoint: (summary) => this.chats.addCheckpoint(chatId, runtime.engine, summary, through),
      generation: (g) => this.env.usage?.generation(runtime.engine, g, chatId),
      compactsAt: (n) => this.env.usage?.compactsAt(chatId, n),
      session: (id) => this.chats.setEngineSession(chatId, runtime.engine, id),
      waiting: (on) => out().waiting(on),
    });
    const sink: TurnSink = gone ? { ...shown, textDelta: stop, toolStarted: stop, toolFinished: () => {}, waiting: () => {} } : shown;
    // It runs on the model of the chat's last turn, which is noted already (runsOn).
    this.waking.add(chatId);
    try {
      const o = this.limited(
        await runtime.runTurn(
          {
            chatId,
            prompt: "",
            images: [],
            systemPrompt: this.env.systemPrompt(chatId),
            ...(stable ? { stable, descriptions: this.mcp.stableDescriptions(), briefWorker: this.briefWorker(chatId) } : {}),
            model: this.env.model(),
            cwd: this.env.cwd,
            mcp: { url: this.env.mcpUrl, token: open.token, listed: this.mcp.listedNames(chatId, stable) },
            // The tools a turn of this chat has: the same ones switched off, and workers to start.
            hiddenTools: this.mcp.hiddenFor(chatId, stable),
            workersListed: !this.chats.parentOf(chatId),
            modelEndpoint: this.env.modelEndpoint(),
            sandboxProfile: this.env.sandboxProfile(),
            afterShell: this.afterShell(),
            guard: (g) =>
              gone ? Promise.resolve({ decision: "deny", reason: GONE_REASON }) : this.counted(watched, g, () => this.guard(g, out())),
            afterTool: this.afterTool(watched, chatId),
            signal,
            // One being stopped is no one's: results landing in it are answered apart (the engine stops it).
            ...(gone ? {} : { asker: this.chats.askerOf(chatId) }),
            sessionId: this.chats.engineSession(chatId, runtime.engine),
            live: { idleMs: this.env.keepOpenMs?.() ?? 0, closed: () => this.closed(runtime.engine, chatId, open.token), wake: true },
          },
          sink,
        ),
      );
      // A provider may refuse the follow-up before the first token, or never answer. Deliver only the
      // completed reports for this wake, never the hidden instructions or tool output.
      if (!stream?.hasReplyText() && !gone && !o.ok && (watched?.silent || (!o.cancelled && !signal.aborted))) {
        for (const { taskId } of results) {
          const id = this.chats.workerOfTask(chatId, taskId);
          if (!id || this.chats.worker(id).state !== "done" || this.chats.askerOf(id) !== this.chats.askerOf(chatId)) continue;
          const run = this.chats.workerRun(id);
          if (run?.status !== "complete" || run.error) continue;
          const report = textOf(run).trim();
          if (report) out().text(taskId, report);
        }
        out();
      }
      if (!stream) return;
      if (!this.unsent.has(chatId) && this.chats.engineSession(chatId, runtime.engine)) this.markSeen(chatId, runtime.engine);
      if (watched?.silent) this.endSilentSystemTurn(chatId, stream);
      else if (watched?.repeated) stream.finish("complete", REPEAT_NOTE);
      else if (o.ok) stream.finish("complete");
      else if (o.cancelled) stream.finish("complete", this.stopNotes.get(chatId) ?? STOPPED);
      else this.finishFailure(chatId, stream, o);
    } finally {
      this.waking.delete(chatId);
      this.unwatch(watched);
    }
  }

  /** A turn KrewBot started (no message of the user's) stopped for silence: the reply says so, and a stuck card offers Retry (cards.retry). */
  private endSilentSystemTurn(chatId: string, stream: ReplyStream) {
    stream.finish("error", SILENT_SYSTEM_NOTE);
    this.chats.addMessage(chatId, "system", [{ type: "card", card: "stuck", stuck: { on: WAITING_FOR_MODEL } }]);
  }

  // Messages already queued are in the transcript, but this turn has not seen them.
  // `told`: the last message when it was told of the chat's notices (none for a wake).
  private markSeen(chatId: string, engine: string, told?: string) {
    const queued = this.queues
      .get(chatId)
      ?.flatMap((item) => (item.kind === "wake" ? [] : [item.message.id]))
      .sort()[0];
    const through = this.chats.lastMessageId(chatId, queued);
    if (through) this.chats.setEngineSeenUpTo(chatId, engine, through, told);
  }

  private finishFailure(chatId: string, stream: ReplyStream, outcome: Extract<TurnOutcome, { ok: false }>) {
    stream.finish("error", outcome.error);
    if (outcome.code === "free_limit") {
      // No time: Zen's Retry-After isn't when they come back. The card says "maybe not until tomorrow" from the first
      // refusal (`overdue`, which apps from before this already show that way); earlier cards that still show a time
      // (from before this) get the same.
      const limit = { provider: "Free models", kind: "usage" as const, overdue: true };
      for (const { message, card } of this.chats.openCards("free_limit"))
        if (message.chatId === chatId && !card.limit?.overdue)
          this.chats.updateMessage({ ...message, parts: message.parts.map((p) => (p === card ? { ...card, limit } : p)) });
      this.chats.addMessage(chatId, "system", [{ type: "card", card: "free_limit", limit }]);
      this.env.freeLimit?.();
    } else if (outcome.code === "model_limit" && outcome.limit) {
      this.chats.addMessage(chatId, "system", [{ type: "card", card: "model_limit", limit: this.limitCard(outcome.limit) }]);
    }
  }

  private async runTurn(chatId: string, items: MessageItem[], signal: AbortSignal) {
    // A followed conversation's wake alone: its answer shows only if it isn't "Nothing to tell."
    const held = items.every((i) => i.kind === "system" && i.held);
    const first = items[0]!;
    const reply = held
      ? this.chats.addHeldReply(chatId)
      : first.kind === "system" && first.into
        ? this.chats.streamAgain(first.into)
        : this.chats.addMessage(chatId, "agent", [], "streaming");
    // KrewBot's hidden notes still queued behind it (another person's) would read as answered by it after a restart:
    // saved again after it.
    for (const i of this.queues.get(chatId) ?? []) {
      if (i.kind !== "system" || i.message.id >= reply.id || !this.chats.deleteHiddenMessage(i.message.id)) continue;
      i.message = this.chats.addHiddenMessage(chatId, i.message.author, i.message.parts, i.asker);
    }
    const runtime = this.env.runtime();
    if (!runtime) {
      reply.status = "error";
      reply.error = "No model is set up. Add a model token in Settings → Model.";
      this.chats.updateMessage(reply, { held });
      if (held) this.chats.reveal(reply);
      return reply;
    }

    const timeZone = turnTimeZone(items, this.env.timeZone?.());
    // The person's message starts the turn clean, knowing the sites it names; what it attaches is from outside.
    const requests = items.filter((i) => i.kind === "user");
    const said = requests.flatMap((i) => i.message.parts);
    if (said.length) {
      const text = said.map((p) => (p.type === "text" ? p.text : "")).join("\n");
      // Notes pasted from another AI are its words, not the person's: the sites they name aren't named by the person,
      // and the turn reads them as from outside. Found by their heading, or as the answer to the prompt for them
      // (reworded, translated, or with the heading taken out).
      const pasted = pastedNotesAt(text);
      const answersPrompt = pastedNotesAt(this.chats.agentTextSincePerson(chatId, requests[0]!.message.id)) >= 0;
      // The person's next few messages after notes (a yes to what was offered from them, a question first, "one sec",
      // or the notes' next part) are read as notes too: their schedules carry the notes' words.
      const left = this.afterNotes.get(chatId) ?? 0;
      const found = pasted >= 0 || answersPrompt;
      const notes = found || left > 0;
      const own = found && pasted < 0 ? "" : left > 0 ? "" : pasted < 0 ? text : text.slice(0, pasted);
      this.approvals.newTurn(chatId, namedSites(own), requests.at(-1)?.message.id);
      if (notes) this.approvals.readUntrusted(chatId);
      if (left > 0) this.approvals.followsNotes(chatId);
      if (found) this.afterNotes.set(chatId, NOTES_FOLLOW);
      else if (left > 1) this.afterNotes.set(chatId, left - 1);
      else this.afterNotes.delete(chatId);
    }
    // Attachments of messages that never reached the engine come with this turn too.
    const unsent = this.unsent.get(chatId) ?? [];
    if ([...unsent.flatMap((m) => m.parts), ...said].some((p) => p.type === "attachment")) this.approvals.readUntrusted(chatId);
    // A resumed result of a worker or a scheduled run, or one answered apart for its person, carries what it read from
    // outside (as it did live).
    if (items.some((i) => i.kind === "system" && (i.resumed || i.result) && RESULT_NOTE.test(textOf(i.message))))
      this.approvals.readUntrusted(chatId);
    const stable = this.env.stable?.(chatId) ?? false;
    let prompt: string, images: ImageInput[];
    try {
      ({ prompt, images } = this.buildPrompt(chatId, items, timeZone, stable));
    } catch (err) {
      // Reading or copying an attachment failed: the reply says so instead of streaming forever.
      log.warn("couldn't build the prompt", { chatId, error: String(err) });
      reply.status = "error";
      const full = (err as { code?: string }).code === "ENOSPC";
      // Hosted: the disk reserve goes, so the assistant can still save, and the person is told (core/disk-reserve.ts).
      if (full) this.env.diskFull?.();
      reply.error = full
        ? "Couldn't start: the storage is full. Free up some space, then send it again."
        : "Couldn't start: an attachment couldn't be read. Send it again, or attach it again.";
      this.chats.updateMessage(reply, { held });
      if (held) this.chats.reveal(reply);
      return reply;
    }
    const worker = !!this.chats.parentOf(chatId);
    const chat = this.chats.get(chatId);
    // The turn's Mac tools run on the Mac of the person it's for (one per turn): whoever wrote its messages, or whose
    // KrewBot's notes are; notes of no one's keep the chat's (security #15). friend_ask runs only in a turn the owner
    // started (friends.md); a process's token can't say so per turn.
    const asker = items.map(personOf).findLast((a) => a !== undefined);
    if (asker !== undefined) this.chats.setAsker(chatId, asker);
    // No one's (a note put back from a removed guest's batch): not as that guest, as the owner.
    else if (this.gone(this.chats.askerOf(chatId))) this.chats.setAsker(chatId, "");
    if (items.some((i) => i.kind === "user")) this.ownerTurns.set(chatId, asker ?? "");
    else this.ownerTurns.delete(chatId);
    // The go-aheads this turn's person now has start their minutes (approvals.ts GRANT_TTL_MS).
    this.approvals.pickedUp(chatId);
    // A process that outlives the turn keeps its token (its MCP header can't change): one per open process.
    const turnToken = runtime.live ? undefined : this.mcp.issueToken({ chatId, timeZone, ...(stable ? { stable } : {}) });
    const mcpFor = () => ({
      url: this.env.mcpUrl,
      token: turnToken ?? this.openToken(runtime.engine, chatId, timeZone, stable),
      listed: this.mcp.listedNames(chatId, stable),
    });
    const stream = new ReplyStream(reply, this.chats, this.events, this.mcp, held);
    // The gap since the chat's last model call, beside what this turn's calls read from the provider's cache: whether
    // the cache outlives the gaps people leave (logged per turn, and on its trace).
    const lastCall = this.env.usage?.context(chatId)?.updatedAt;
    const gapS = lastCall === undefined ? undefined : Math.round((Date.now() - lastCall) / 1000);
    const cache = { read: 0, write: 0, input: 0 };
    // Each model call runs under its own stop, so the silence rule can end one and try it again (SILENT_RETRIES);
    // Stop and the stuck rule end the turn as before.
    let attemptCtl = new AbortController();
    const onTurnStop = () => attemptCtl.abort();
    signal.addEventListener("abort", onTurnStop);
    const watched = this.watch(() => attemptCtl.abort(), undefined, stable);
    // A scheduled run's working time is capped; not while a step of it waits for the person's decision.
    if (watched && worker && this.chats.worker(chatId).scheduleId)
      watched.cap = {
        clock: new RunClock(Date.now(), this.env.stuck?.runCapMs ?? RUN_CAP_MS, this.env.stuck?.runCapGraceMs ?? RUN_CAP_GRACE_MS),
        paused: () => this.approvals.awaited(chatId),
      };
    const outputs = this.env.watchOutputs?.(chatId);
    const sink: TurnSink = this.watchedSink(watched, chatId, {
      textDelta: (key, text) => stream.text(key, text),
      toolStarted: (t) => {
        stream.toolStarted(t.toolCallId, t.rawName, t.input);
        outputs?.start(t);
      },
      toolFinished: (t) => {
        stream.toolFinished(t.toolCallId, t.ok, t.output);
        outputs?.finish(t);
      },
      checkpoint: (summary) => {
        this.chats.addCheckpoint(chatId, runtime.engine, summary, items.at(-1)!.message.id, told);
        this.mcp.compacted(chatId);
        this.env.usage?.compacted(chatId, runtime.engine);
        this.env.compacted?.(chatId);
      },
      generation: (g) => {
        const t = tokensOf(g);
        cache.read += t.cacheRead;
        cache.write += t.cacheWrite;
        cache.input += t.input;
        this.env.usage?.generation(runtime.engine, g, chatId);
      },
      compactsAt: (n) => this.env.usage?.compactsAt(chatId, n),
      session: (id) => {
        this.sessionChats.set(id, chatId);
        this.chats.setEngineSession(chatId, runtime.engine, id);
      },
      waiting: (on) => stream.waiting(on),
      engineModel: (model) => this.env.engineModel?.(runtime.engine, model),
    });
    const started = Date.now();
    let counted = false;
    let checkingInput = false;
    /** The chat's last message when this turn was told what it missed. */
    let told: string | undefined;
    /** The engine got its messages (not when it was stopped behind a reply of the engine's own). */
    let sent = false;
    /** After a stop for repeating: the model said in its own words where it got (turns/repeats.ts). */
    let lastWords = false;

    try {
      const base = {
        chatId,
        // The stable context: a worker's instructions are the chat's, its note opens its brief (its first message).
        prompt: stable && worker && !this.chats.engineSession(chatId, runtime.engine) ? this.briefWorker(chatId)(prompt) : prompt,
        images,
        // A scheduled task's own session is a worker: told so, and it can't start workers.
        systemPrompt: stable
          ? this.env.systemPrompt(chatId)
          : worker
            ? `${this.env.systemPrompt()}\n\n${WORKER_NOTE}`
            : this.env.systemPrompt(),
        ...(stable ? { stable, descriptions: this.mcp.stableDescriptions(), briefWorker: this.briefWorker(chatId) } : {}),
        // Said on a voice call: the voice calls' model when one is chosen (owner, 2026-12-02).
        model: (items.some((i) => i.kind === "user" && i.via === "call") && this.env.voiceModel?.()) || this.env.model(),
        cwd: this.env.cwd,
        hiddenTools: this.mcp.hiddenFor(chatId, stable),
        modelEndpoint: this.env.modelEndpoint(),
        sandboxProfile: this.env.sandboxProfile(),
        afterShell: this.afterShell(),
        asker: this.chats.askerOf(chatId),
        onProcess: (pid: number, exited: Promise<unknown>) => this.process(pid, exited, watched),
      };
      const firstId = items[0]!.message.id;
      // This turn already owns the chat. A summary here must stop BEFORE the incoming batch,
      // including when another message joins the queue while the model is summarizing.
      if (requests.length && !worker && this.env.promptFit && Buffer.byteLength(prompt) >= 8192) {
        checkingInput = true;
        const prior = this.chats.engineSession(chatId, runtime.engine);
        const used = this.env.usage?.context(chatId)?.tokens ?? 0;
        const plan = await this.env.promptFit(prior, prompt, used, signal);
        signal.throwIfAborted();
        if (plan === "split") throw new Error(SPLIT_MESSAGE);
        if (plan === "compact" && prior) {
          const through = this.chats.engineSeen(chatId, runtime.engine)?.upTo;
          if (
            this.env.runtime() !== runtime ||
            this.chats.engineSession(chatId, runtime.engine) !== prior ||
            !through ||
            through >= firstId ||
            this.chats.unendedWorkers().some((w) => w.chatId === chatId)
          )
            throw new Error(SPLIT_MESSAGE);
          if (!(await this.compactNow(chatId, signal, through))) throw new Error(SPLIT_MESSAGE);
          signal.throwIfAborted();
          // The old session may retain a long recent exchange alongside its summary.
          // Start from the committed checkpoint, then submit the new message exactly once.
          if (this.chats.engineSession(chatId, runtime.engine) !== prior) throw new Error(SPLIT_MESSAGE);
          runtime.closeChat?.(chatId);
          this.sessionChats.delete(prior);
          this.chats.clearEngineSession(chatId, runtime.engine);
        }
      }
      let sessionId = this.chats.engineSession(chatId, runtime.engine);
      /** The pictures of unsent messages the seed tells of: they go with it. */
      let missed: ImageInput[] = [];
      const seedNow = () => {
        told = this.chats.lastMessageId(chatId);
        missed = [];
        return buildSeed(this.chats, chatId, runtime.engine, firstId, timeZone, (m, p) =>
          unsent.some((u) => u.id === m.id) ? this.missedAttachment(p, missed) : undefined,
        );
      };
      const seed = seedNow();
      // When rotating sessions the checkpoint itself now takes room. Check the actual
      // seed too, before OpenCode can persist either the history or this new input.
      if (checkingInput && seed && this.env.promptFit) {
        const fit = await this.env.promptFit(undefined, seed + "\n\n" + prompt, 0, signal);
        signal.throwIfAborted();
        if (fit === "split") throw new Error(SPLIT_MESSAGE);
      }
      checkingInput = false;
      const asked = items.filter((i) => i.kind === "user");
      let outcome = await traced(
        this.env.telemetry,
        this.traceInfo("chat-turn", runtime.engine, {
          sessionId: chatId,
          // What the user wrote (several queued messages: all of them); a turn the system started says so.
          input: asked.length
            ? asked.map((i) => textOf(i.message)).join("\n\n")
            : `[system] ${items.map((i) => textOf(i.message)).join("\n")}`,
          tags: [chat.kind === "main" ? "main-chat" : "side-chat", ...(asked.length ? [] : ["system"])],
          ...(gapS !== undefined ? { metadata: { turnGapS: String(gapS) } } : {}),
        }),
        sink,
        async (traceSink) => {
          const live = (token: string) => ({
            idleMs: this.env.keepOpenMs?.() ?? 0,
            closed: () => this.closed(runtime.engine, chatId, token),
            ...(worker ? {} : { workers: this.workerHost(chatId, runtime.engine) }),
          });
          const attempt = async (
            sessionId: string | undefined,
            seed: string | undefined,
            prompt = base.prompt,
            images = [...missed, ...base.images],
          ) => {
            const mcp = mcpFor();
            const guard = (g: GuardRequest) => this.counted(watched, g, () => this.guard(g, stream));
            const afterTool = this.afterTool(watched, chatId);
            const req = { ...base, guard, afterTool, prompt, images, signal: attemptCtl.signal, mcp, sessionId, seed };
            this.env.runsOn?.(chatId, req.model);
            const o = await runtime.runTurn({ ...req, ...(runtime.live ? { live: live(mcp.token) } : {}) }, traceSink);
            if (o.ok || !o.unsent) sent = true;
            return o;
          };
          let o = await attempt(sessionId, seed);
          // The old process closed while answering a background notification. Get a fresh token for the unsent prompt.
          if (!o.ok && o.unsent && !attemptCtl.signal.aborted) o = await attempt(sessionId, seed);
          if (!o.ok && !o.cancelled && sessionId && SESSION_MISSING.test(o.error)) {
            log.warn("engine session missing; starting a new one", { chatId });
            this.chats.clearEngineSession(chatId, runtime.engine);
            // Nothing had taken the message, and the turn now starts without a session.
            sent = false;
            sessionId = undefined;
            o = await attempt(undefined, seedNow());
          }
          // Stopped for silence: the model call is tried again, the reply saying so (owner, 2026-12-04). A session
          // the engine already has continues where it was (its tool results kept); none yet, the turn starts over.
          const retries = this.env.stuck?.silentRetries ?? SILENT_RETRIES;
          for (let n = 1; watched?.silent && n <= retries && !signal.aborted; n++) {
            log.warn("retrying a silent model call", { chatId, n });
            watched.silent = false;
            watched.watch.sign(Date.now());
            attemptCtl = new AbortController();
            stream.retrying(retryLine(n, retries));
            const now = this.chats.engineSession(chatId, runtime.engine);
            if (!now) o = await attempt(undefined, seedNow());
            else o = sent ? await attempt(now, undefined, SILENT_CONTINUE, []) : await attempt(now, seed);
          }
          stream.retrying(undefined);
          // Stopped for repeating a failing call: the model's last words, no tools, in the session it was in.
          const now = this.chats.engineSession(chatId, runtime.engine);
          if (watched?.repeated && sent && now && !signal.aborted) {
            watched.wordsOnly = true;
            attemptCtl = new AbortController();
            const before = textOf(reply).length;
            await attempt(now, undefined, REPEAT_LAST_WORDS, []);
            lastWords = textOf(reply).length > before;
          }
          return o;
        },
        // The reply as streamed (ReplyStream builds it on `reply`; the copy on disk lags a little).
        (o) => ({ text: textOf(reply), ...(o.ok ? {} : { error: o.cancelled ? STOPPED : o.error }) }),
      );
      this.env.usage?.turn(runtime.engine, resultOf(outcome, !!(watched?.stuckOn || watched?.silent)), (Date.now() - started) / 1000);
      counted = true;
      log.info("turn cache", {
        chatId,
        provider: this.env.traceContext?.().provider,
        gapS,
        coldAfterS: (runtime.engine === "claude" ? CLAUDE_CACHE_IDLE_MS : CACHE_IDLE_MS) / 1000,
        cacheRead: cache.read,
        cacheWrite: cache.write,
        input: cache.input,
      });
      // Tools, memory and provider framing can change after the estimate. A definitive
      // refusal before any output must not pin the next message to a rejected prompt.
      if (
        !outcome.ok &&
        !outcome.cancelled &&
        !signal.aborted &&
        requests.length &&
        !worker &&
        !reply.parts.length &&
        this.env.promptRejected?.(outcome.error)
      ) {
        const current = this.chats.engineSession(chatId, runtime.engine);
        if (current && !this.chats.unendedWorkers().some((w) => w.chatId === chatId)) {
          runtime.closeChat?.(chatId);
          this.sessionChats.delete(current);
          this.chats.clearEngineSession(chatId, runtime.engine);
        }
        checkingInput = true;
        throw new Error(SPLIT_MESSAGE);
      }
      outcome = this.limited(outcome);
      for (const card of outputs?.cards() ?? []) this.chats.addMessage(chatId, "system", [card]);
      // Everything up to now was part of this turn (including messages its tools posted), but the notices since its seed.
      // Never sent: the next turn is told of it.
      if (sent) this.unsent.delete(chatId);
      else {
        this.unsent.set(chatId, [...unsent, ...items.map((i) => i.message)]);
        // Cut off by the server stopping: it runs after the restart.
        if (this.cutOff.has(chatId)) this.chats.setWaiting(reply.id, oldest(items.map((i) => i.message.id))!);
        // A new session that got nothing knows nothing of the chat: the next turn starts one that's told.
        const made = this.chats.engineSession(chatId, runtime.engine);
        if (!sessionId && made) {
          runtime.closeChat?.(chatId);
          this.sessionChats.delete(made);
          this.chats.clearEngineSession(chatId, runtime.engine);
        }
      }
      if (sent && this.chats.engineSession(chatId, runtime.engine)) this.markSeen(chatId, runtime.engine, told);
      if (watched?.silent) {
        // Stopped for silence: the reply says to send it again; the next queued message runs (drain). A turn KrewBot
        // started has no message to send again: a stuck card offers Retry.
        if (asked.length) stream.finish("error", SILENT_NOTE);
        else this.endSilentSystemTurn(chatId, stream);
      } else if (watched?.capped && !outcome.ok) {
        // A scheduled run stopped at its time cap: a failed run, its reply says so (runScheduled tells it).
        stream.finish("error", this.stoppedNote(watched));
      } else if (watched?.repeated) {
        // Stopped for repeating a failing call: a run of a worker or schedule failed; a chat's reply ends with the
        // model's own words, or the note. A new message starts afresh.
        if (worker) stream.finish("error", REPEAT_NOTE);
        else stream.finish("complete", lastWords ? undefined : REPEAT_NOTE);
      } else if (watched?.stuckOn) {
        // Stopped as stuck: the reply says so, and a card offers Retry (cards.retry).
        stream.finish("error", stuckNote(watched.stuckOn, this.stuckAfterMs));
        this.chats.addMessage(chatId, "system", [{ type: "card", card: "stuck", stuck: { on: watched.stuckOn } }]);
      } else if (outcome.ok) stream.finish("complete");
      else if (outcome.cancelled) {
        stream.finish("complete", this.stopNotes.get(chatId) ?? STOPPED);
        this.stoppedLast.set(chatId, this.stopNotes.get(chatId)?.replace(/^Stopped:\s*/, "") ?? "the user pressed Stop");
      } else this.finishFailure(chatId, stream, outcome);
    } catch (err) {
      if (!counted) this.env.usage?.turn(runtime.engine, "failed", (Date.now() - started) / 1000);
      if (checkingInput) {
        for (const item of requests)
          this.chats.updateMessage({ ...item.message, status: "error", error: signal.aborted ? STOPPED : "Not sent" });
      }
      if (checkingInput && signal.aborted) stream.finish("complete", this.stopNotes.get(chatId) ?? STOPPED);
      else stream.finish("error", err instanceof Error ? err.message : String(err));
    } finally {
      outputs?.close();
      signal.removeEventListener("abort", onTurnStop);
      this.ownerTurns.delete(chatId);
      this.unwatch(watched);
      if (turnToken) this.mcp.revokeToken(turnToken);
      // Only turns the user started count towards hiding revealed tools (a schedule's run doesn't).
      if (items.some((i) => i.kind === "user")) this.mcp.userTurnEnded(chatId);
    }
    // Shown unless it's "Nothing to tell.", or a stop with nothing said (a restart: its wake runs again).
    const answer = textOf(reply).trim();
    if (held && !NOTHING_TO_TELL.test(answer) && (answer || reply.status === "error")) this.chats.reveal(reply);
    try {
      await this.env.afterTurn(chat.title, chatId);
    } catch (err) {
      log.warn("after-turn hook failed", { error: String(err) });
    }
    return reply;
  }

  /** Settings → Model's name for the provider in use ("ChatGPT plan"). */
  private providerLabel(): string {
    const id = this.env.traceContext?.().provider;
    return (id && PROVIDERS[id as keyof typeof PROVIDERS]?.label) || "model provider";
  }

  /**
   * A provider's limit ends the turn in our words (who refused, why, when it lifts), never
   * the provider's own text; background passes are told to wait.
   */
  // `card`: a free_limit card follows the reply (a chat's turn or wake, finishFailure), so the text points to it.
  // `mark`: the background passes are told to wait (not for a friend session's refusal).
  private limited<T extends TurnOutcome>(o: T, card = true, mark = true): T {
    // The free models' quota: worded here, never with a time (Zen's Retry-After isn't when they come back).
    if (!o.ok && o.code === "free_limit") {
      // Nothing of KrewBot's own calls the free models again before Zen's time (titles, summaries, background passes:
      // the same wait as any provider's limit); each refused call can push that time back. The person's messages do.
      if (o.limit && mark) this.env.modelLimit?.(o.limit);
      return { ...o, error: freeLimitMessage(card) };
    }
    if (o.ok || o.code !== "model_limit" || !o.limit) return o;
    log.warn("the model provider refused for a limit", { limit: o.limit, error: o.error });
    if (mark) this.env.modelLimit?.(o.limit);
    return { ...o, error: limitMessage(this.providerLabel(), o.limit, this.now(), this.env.timeZone?.()) };
  }

  private limitCard(limit: ModelLimit) {
    return { provider: this.providerLabel(), kind: limit.kind, ...(limit.resetsAt ? { resetsAt: limit.resetsAt } : {}) };
  }

  /**
   * The permission check, then the vault: an allowed command gets its {{vault:…}} placeholders filled. A
   * secret going to a host other than its site (or, with no site, to a host it hasn't been used with) asks
   * first (decisions of 2026-11-15).
   */
  /**
   * The guard, for a watched run: a call it already made over and over to no effect isn't run again (turns/repeats.ts),
   * and after a stop for that, none is. A card's call is one to wait on, not a failure.
   */
  private async counted(w: Watched | undefined, g: GuardRequest, next: () => Promise<GuardDecision>): Promise<GuardDecision> {
    if (w?.wordsOnly) return { decision: "deny", reason: WORDS_ONLY };
    // A scheduled run whose working time is up starts no new step. Nothing else under way: it's stopped here, between
    // two; a step still running (calls can run side by side) is let finish, and the look stops it (lookAtWatched).
    if (w?.cap?.clock.over || w?.capped) {
      if (!w.capped && !w.watch.running(g.toolCallId).length) {
        w.capped = {};
        log.warn("stopping a scheduled run at its time cap", { during: 0 });
        w.stop();
      }
      return { decision: "deny", reason: cappedNote(this.env.stuck?.runCapMs ?? RUN_CAP_MS) };
    }
    const refusal = w && g.input !== undefined ? w.repeats.refusal(g.toolCallId, g.rawName, g.input) : undefined;
    if (refusal) return { decision: "deny", reason: refusal };
    if (w && g.input !== undefined) w.repeats.started(g.toolCallId, g.rawName, g.input);
    const d = await next();
    if (w && (d.decision === "queued" || (d.decision === "deny" && d.wait))) w.repeats.wait(g.toolCallId, "card");
    return d;
  }

  /** A watched run's after-call line: its call came back just as it did a moment ago (turns/repeats.ts). */
  private afterTool(w: Watched | undefined, chatId: string): AfterTool | undefined {
    if (!w) return undefined;
    return (t) => {
      const ours = bareTool(t.rawName) !== t.rawName || this.mcp.hasTool(t.rawName);
      const wait = ours ? this.mcp.waitOf(chatId, bareTool(t.rawName), t.input) : undefined;
      const line = w.repeats.worked(t.toolCallId, t.rawName, t.input, t.output, wait);
      if (w.repeats.stopped) this.stopRepeating(w, chatId);
      return line;
    };
  }

  private stopRepeating(w: Watched, chatId: string) {
    if (w.repeated) return;
    w.repeated = true;
    log.warn("stopping a task that repeats the same call", { chatId });
    w.stop();
  }

  private async guard(g: GuardRequest, stream?: ReplyStream): Promise<GuardDecision> {
    const d = await this.check(g, stream);
    // Keep outside-input tracking for app changes, independently of web query review.
    if (d.decision === "allow" && readsUntrusted(g.call)) this.approvals.readUntrusted(g.chatId);
    return d;
  }

  /** Apply the same query decision to each destination before consulting standing site grants. */
  private leakAsk(chatId: string, call: NeutralCall, verdict: Verdict): Verdict {
    if (verdict.tier !== "allow") return verdict;
    if (call.kind === "search") return privateSearch(call.query) ?? verdict;
    const alone = this.approvals.neverAsks(chatId);
    const urls =
      alone && call.kind === "fetch" && URL.canParse(call.url)
        ? [new URL(call.url)].filter((u) => !this.approvals.mayOpen(chatId, u))
        : dataLinks(call);
    if (!urls.length) return verdict;
    const requestId = this.approvals.requestId(chatId);
    const request = requestId ? textOf(this.chats.getMessage(requestId)) : "";
    const links: URL[] = [];
    for (const url of urls) {
      const sensitive = privateQuery(url);
      if (sensitive) return sensitive;
      if (!alone && publicSearchLink(url, request)) continue;
      if (!this.approvals.knownSite(chatId, url.hostname) && !this.approvals.seenLink(chatId, url)) links.push(url);
    }
    if (!links.length) return verdict;
    const asks = [...new Set(links.map((u) => u.hostname))].map((scope) => ({ kind: "upload" as const, scope }));
    // What's sent, as the person reads it: a query's values (`?d=Anna%20Smith` is “Anna Smith”), else the path.
    const data = links.map((u) => (u.search ? [...u.searchParams.values()].join(", ") : readable(u.pathname.slice(1)))).join(", ");
    const how = call.kind === "fetch" ? `in the link ${call.url}` : call.kind === "bash" ? `with the command ${call.command}` : "";
    return {
      tier: "ask",
      reason: `Needs the user's approval: sending data to ${asks.map((a) => a.scope).join(", ")}`,
      action: `Send “${truncate(data, 200)}” to ${asks.map((a) => a.scope).join(", ")} (${how})`,
      asks,
      ...(asks.length === 1 ? asks[0] : {}),
    };
  }

  private async check(g: GuardRequest, stream?: ReplyStream): Promise<GuardDecision> {
    // A worker over the limit is saved and waits its turn: the chat stays free, and it starts by itself.
    // shortcut: workers started in one reply before any has started are counted once they start.
    const { used, max } = this.chatSlots();
    if (g.call.kind === "worker" && used >= max) {
      const waiting = this.chats.createWorker(g.chatId, g.call.title, { waiting: true });
      this.approvals.inheritTurn(g.chatId, waiting.id);
      this.chats.addMessage(waiting.id, "system", [{ type: "text", text: g.call.brief }]); // its brief
      // The call did its job (the worker is saved): its row isn't a refusal.
      stream?.toolStatus(g.toolCallId, g.rawName, "done");
      return {
        decision: "deny",
        wait: true,
        reason: `All ${max} worker slots for chats are in use (one more is kept for scheduled tasks), so "${g.call.title}" is saved and waits its turn: it starts by itself when a slot frees, and you'll get its report like any worker's. Don't start it again. Carry on, and tell the user it's waiting its turn.`,
      };
    }
    if (g.call.kind === "worker") this.startingWorkers.push(Date.now());
    const verdict = this.leakAsk(g.chatId, g.call, evaluate(g.call, this.env.guardContext()));
    const vault = this.env.vault;
    if (g.call.kind !== "bash" || !vault || !Vault.uses(g.call.command) || verdict.tier === "deny") return this.decide(g, verdict, stream);
    const command = g.call.command;
    const problem = vault.problem(command);
    if (problem) {
      stream?.toolStatus(g.toolCallId, g.rawName, "denied");
      return { decision: "deny", reason: problem };
    }
    const sends = vault.sendsTo(command);
    // http:// or -k never goes silently (security audit 2026-12-03, #41): a card, with an Always for that one
    // site (scheme://host:port); none when it reaches several.
    const sites = unencrypted(command);
    const clear = sites.length ? [{ kind: "vault-unencrypted" as const, scope: sites.length === 1 ? sites[0]! : "" }] : [];
    const askedBefore =
      verdict.tier === "ask" ? (verdict.asks ?? (verdict.kind ? [{ kind: verdict.kind, scope: verdict.scope ?? "" }] : [])) : [];
    if (sends.ok) {
      const d = clear.length
        ? await this.decide(
            g,
            {
              ...verdict,
              tier: "ask",
              action: `Send ${describeSecrets(command)} without encryption to ${sites.join(", ")}: ${command}`,
              kind: clear[0]!.kind,
              scope: clear[0]!.scope,
              asks: [...askedBefore, ...clear],
            },
            stream,
          )
        : await this.decide(g, verdict, stream);
      return d.decision === "allow" ? this.fill(g, command, stream) : d;
    }
    // Asks first: the card names the secret and where it would go. Always covers those secrets to those hosts
    // next time, whatever the command (the owner, 2026-11-26: every card has an Always; the card shows the
    // command); one that names no host is "any command". The hosts of a plain curl are exact, of anything
    // else commandHosts' reading. An Always for the host given before 2026-11-26 (any secret) still counts.
    const hosts = sendHosts(command) ?? commandHosts(command);
    const names = [...new Set([...command.matchAll(PLACEHOLDER)].map((m) => m[1]!.toLowerCase()))].sort();
    const scope = `${names.join(", ")} → ${hosts?.length ? hosts.join(", ") : "any command"}`;
    const legacy = hosts?.length === 1 && this.approvals.isAlways([{ kind: "vault-other-host", scope: hosts[0]! }]);
    const asked: Verdict = {
      ...verdict,
      tier: "ask",
      action: `${sends.question}: ${command}`,
      kind: "vault-send",
      scope,
      asks: [...askedBefore, ...(legacy ? [] : [{ kind: "vault-send" as const, scope }]), ...clear],
    };
    if (!asked.asks!.length) {
      vault.remember(command);
      return this.fill(g, command, stream);
    }
    const d = await this.decide(g, asked, stream);
    if (d.decision !== "allow") return d;
    vault.remember(command);
    return this.fill(g, command, stream);
  }

  private async fill(g: GuardRequest, command: string, stream?: ReplyStream): Promise<GuardDecision> {
    try {
      const vault = await this.env.vault!.rewrite(command);
      // The values it used never reach a trace either (design §21).
      this.env.telemetry?.addSecrets(vault.mask);
      return { decision: "allow", vault };
    } catch (err) {
      stream?.toolStatus(g.toolCallId, g.rawName, "denied");
      return { decision: "deny", reason: err instanceof Error ? err.message : String(err) };
    }
  }

  private async decide(g: GuardRequest, verdict: Verdict, stream?: ReplyStream): Promise<GuardDecision> {
    if (verdict.tier === "allow") {
      // A command that runs ends a step: the next one KrewBot can't read goes back to the agent again.
      if (g.call.kind === "bash") this.sentBack.delete(g.chatId);
      return { decision: "allow" };
    }
    if (verdict.tier === "deny") {
      stream?.toolStatus(g.toolCallId, g.rawName, "denied");
      return { decision: "deny", reason: blockedMessage(verdict) };
    }
    if (this.approvals.neverAsks(g.chatId)) return { decision: "deny", reason: NOBODY_TO_ASK };
    const key = callKey(g.call);
    // The user set this kind and scope to Always (decision 3): it runs without a card.
    const asks = verdict.asks ?? (verdict.kind ? [{ kind: verdict.kind, scope: verdict.scope ?? "" }] : []);
    if (this.approvals.isAlways(asks)) return { decision: "allow" };
    if (this.approvals.consumeApproved(g.chatId, key)) return { decision: "allow" };
    // A scheduled run doesn't ask about a command it can't read (owner 2027-01-01): it goes back to the agent, not run.
    const unreadable = verdict.unreadableOnly && asks.length === 1 && asks[0]!.kind === "shell-code";
    const run = unreadable && g.call.kind === "bash" ? this.approvals.scheduledRun(g.chatId) : undefined;
    if (run !== undefined) {
      stream?.toolStatus(g.toolCallId, g.rawName, "denied");
      // Once a run has had its hints (a model alternating a harmless command with an unreadable one), only skips.
      const hints = this.hintsGiven.get(run) ?? 0;
      const again = this.sentBack.delete(g.chatId) || hints >= MAX_UNREADABLE_HINTS;
      if (!again) {
        this.sentBack.add(g.chatId);
        this.hintsGiven.set(run, hints + 1);
      }
      return { decision: "deny", reason: again ? UNREADABLE_SKIP : UNREADABLE_BACK };
    }
    const approval = this.approvals.queue(g.chatId, g.rawName, key, verdict.action, { kind: verdict.kind, scope: verdict.scope, asks });
    stream?.toolStatus(g.toolCallId, g.rawName, "awaiting_approval", approval.id);
    return {
      decision: "queued",
      approvalId: approval.id,
      reason: queuedText(approval.id),
    };
  }

  /** While sandboxed: a line to add to a shell command's output when the sandbox blocked it (decisions of 2026-11-15). */
  private afterShell(): ((output: string) => string | undefined) | undefined {
    const ctx = this.env.guardContext();
    if (!ctx.sandboxRoots) return undefined;
    const roots = ctx.sandboxRoots;
    const homes = [...new Set([ctx.policy.home, realPath(ctx.policy.home)])];
    return (output) => sandboxHint(output, homes, roots);
  }

  /** A turn's trace: its name, the tags and metadata every trace carries, and the turn's own. */
  private traceInfo(
    name: string,
    engine: string,
    turn: { sessionId?: string; input: unknown; tags: string[]; metadata?: Record<string, string> },
  ): TurnTraceInfo {
    const ctx = this.env.traceContext?.() ?? { version: "unknown" };
    return {
      name,
      ...(turn.sessionId ? { sessionId: turn.sessionId } : {}),
      input: turn.input,
      tags: [name, `engine:${engine}`, ...(ctx.provider ? [`provider:${ctx.provider}`] : []), ...turn.tags],
      metadata: { engine, version: ctx.version, ...(ctx.provider ? { provider: ctx.provider } : {}), ...turn.metadata },
    };
  }

  /** A worker's first message on the stable context: the note, the memory changes since its chat's snapshot, the brief. */
  private briefWorker(chatId: string) {
    return (brief: string) => workerBrief(brief, this.env.memoryChanges?.(chatId) ?? []);
  }

  private buildPrompt(chatId: string, items: MessageItem[], tz: string, stable = false): { prompt: string; images: ImageInput[] } {
    const chat = this.chats.get(chatId);
    const images: ImageInput[] = [];
    const context: string[] = [];
    context.push(`Current time: ${formatNow(tz, this.now())}`);
    if (items.some((i) => i.kind === "user" && i.via === "call")) context.push(VOICE_CALL_NOTE);
    if (chat.kind === "main") {
      const side = this.chats.list().filter((c) => c.kind === "side");
      if (side.length) {
        context.push(
          "Side chats:\n" +
            side
              .slice(0, 30)
              .map((c) => `- "${c.title}" (last activity ${withOffset(c.lastActivityAt, tz)})`)
              .join("\n"),
        );
      }
    }
    // Its running workers, with their cards, so "don't buy it" has a meaning.
    const running = this.chats.workers().filter((w) => w.chatId === chatId && w.state === "running");
    if (running.length) {
      const pending = this.approvals.list(true);
      context.push(
        "Your running workers (stop or correct one with its id):\n" +
          running
            .map((w) => {
              if (w.question)
                return `- ${w.id}: "${w.title}" is waiting for the user to answer the request in this chat. Do not start it again or claim it finished.`;
              const cards = pending.filter((a) => a.chatId === w.id).map((a) => `#${a.id} ${a.action}`);
              return `- ${w.id}: "${w.title}"${cards.length ? `, waiting for the user on ${cards.join("; ")}` : ""}`;
            })
            .join("\n"),
      );
    }
    // Claude Code tells the agent a tool call cut short by Stop was refused ("The user doesn't want to take this
    // action"), and the agent then told the user they had declined it.
    const stopped = this.stoppedLast.get(chatId);
    this.stoppedLast.delete(chatId);
    if (stopped)
      context.push(
        `Your previous reply was stopped (${stopped}). A tool call in it that was refused or interrupted was cut short by that stop: the user didn't decline it.`,
      );
    const notes = this.approvals.takeAgentNotes(chatId);
    if (notes.length) context.push("Approval updates:\n" + notes.map((n) => `- ${n}`).join("\n"));
    // The stable context: what others wrote goes before the person's words, KrewBot's own facts after them.
    const others: string[] = [];
    const asker = items.map(personOf).findLast((a) => a !== undefined);
    const messageNotes = items.flatMap((i) => (i.kind === "user" && i.notes ? [i.notes] : []));
    for (const extra of this.env.agentNotes?.(chatId, asker, messageNotes) ?? []) {
      if (extra.notes.length)
        (stable && extra.untrusted ? others : context).push(`${extra.heading}:\n` + extra.notes.map((n) => `- ${n}`).join("\n"));
    }

    const body: string[] = [];
    for (const item of items) {
      const lines: string[] = [];
      for (const p of item.message.parts) {
        if (p.type === "text") lines.push(p.text);
        else if (p.type === "attachment") lines.push(this.attachmentLine(p, images));
      }
      if (item.kind === "system" && item.note) lines.push(item.note);
      // Resumed after a restart from longer ago: it reads as old, not as said now ("tonight" was then).
      if (item.resumed && item.message.createdAt < this.now() - RESUME_WITHIN_MS)
        lines.unshift(`(sent ${formatNow(tz, item.message.createdAt)}, before a restart)`);
      body.push(item.kind === "system" ? `[KrewBot] ${lines.join("\n")}` : lines.join("\n"));
    }
    const note = `<context>\n${context.join("\n\n")}\n</context>`;
    if (stable) return { prompt: stableLayout(others, body.join("\n\n"), context, this.env.notesLast?.()), images };
    return { prompt: this.env.notesLast?.() ? `${body.join("\n\n")}\n\n${note}` : `${note}\n\n${body.join("\n\n")}`, images };
  }

  /** An unsent message's attachment; one that can't be read any more is only named, so the chat can go on. */
  private missedAttachment(p: AttachmentPart, images: ImageInput[]): string | undefined {
    try {
      return this.attachmentLine(p, images);
    } catch (err) {
      log.warn("an earlier attachment couldn't be read", { error: String(err) });
      return undefined;
    }
  }

  private attachmentLine(p: AttachmentPart, images: ImageInput[]): string {
    const a = this.attachments.get(p.attachmentId);
    if (this.attachments.isModelImage(a)) {
      images.push({ mime: a.mime, base64: this.attachments.readBase64(a.id) });
      return `[Attached image: ${a.name}]`;
    }
    // A photo the model isn't shown: told so, so it says so rather than pretend it saw it.
    if (this.attachments.isUnshownPhoto(a))
      return `[Attached photo: ${a.name}, saved at ${this.attachments.copyToWorkspace(a)}. ${UNSHOWN_PHOTO}]`;
    return `[Attached file: ${a.name}, saved at ${this.attachments.copyToWorkspace(a)}]`;
  }
}

/** What the model reads with a photo it isn't shown (too big, or a format it can't be shown). */
export const UNSHOWN_PHOTO =
  "It was saved, but you haven't seen it: it's too big or in a format you can't be shown. Don't describe it; tell the person plainly that you couldn't see this photo and ask them to send it again as a JPEG or a screenshot.";

/** Ids sort by when they were made. */
const oldest = (ids: string[]): string | undefined => ids.reduce<string | undefined>((a, b) => (a && a < b ? a : b), undefined);

/** A link's path as the person would read it: `John%20Smith` is “John Smith”. */
function readable(s: string): string {
  try {
    return decodeURIComponent(s.replace(/\+/g, " "));
  } catch {
    return s;
  }
}

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The retry line's key among a reply's text parts (never an engine's block key). */
const RETRY_KEY = "\u0000retry";

/** Accumulates one streaming agent reply into message parts and publishes it. */
export class ReplyStream {
  private textParts = new Map<string, number>();
  private toolParts = new Map<string, number>();
  private pendingStatus = new Map<string, { status: ToolPart["status"]; approvalId?: number }>();
  /** Calls still open when the reply ended: shown as not finished until a result comes after all. */
  private cutOff = new Set<string>();
  private lastPersist = 0;
  private persistTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly message: Message,
    private readonly chats: ChatStore,
    private readonly events: EventHub,
    /** Our endpoint's tools: their titles (the names shown on tool rows) and whether they change something. */
    private readonly tools: Pick<McpEndpoint, "title" | "changes">,
    /** Held back (a followed conversation's wake): stored as it goes, published only if revealed at the end. */
    private readonly held = false,
  ) {}

  hasReplyText() {
    return textOf(this.message).trim().length > 0;
  }

  text(key: string, text: string) {
    if (key !== RETRY_KEY && this.textParts.has(RETRY_KEY)) this.retrying(undefined);
    let index = this.textParts.get(key);
    if (index === undefined) {
      index = this.message.parts.push({ type: "text", text: "", startedAt: Date.now() }) - 1;
      this.textParts.set(key, index);
      this.persist(true);
    }
    const part = this.message.parts[index] as { text: string };
    const offset = part.text.length;
    part.text += text;
    if (!this.held)
      this.events.publish({ type: "part.delta", chatId: this.message.chatId, messageId: this.message.id, partIndex: index, offset, text });
    this.persist(false);
  }

  /**
   * While the turn waits for other chats before the engine restarts (decisions of 2026-11-15): a line in the
   * reply, taken out again when the wait ends, so it's never stored as the agent's words. Nothing else is in the
   * reply yet: the engine hasn't started.
   */
  waiting(on: boolean) {
    const index = this.textParts.get("waiting");
    if (on && index === undefined) this.text("waiting", "Waiting for another chat to finish, so your new settings apply…");
    if (!on && index !== undefined) {
      this.message.parts.splice(index, 1);
      this.textParts.delete("waiting");
      this.persist(true);
    }
  }

  /**
   * While a silent model call is tried again (stuck.ts SILENT_RETRIES): a line at the end of the reply, taken out
   * once the model sends anything (or the turn ends), so it's never stored as the agent's words. `undefined` takes
   * it out.
   */
  retrying(line: string | undefined) {
    const index = this.textParts.get(RETRY_KEY);
    if (index !== undefined) {
      this.message.parts.splice(index, 1);
      this.textParts.delete(RETRY_KEY);
      if (line === undefined) this.persist(true);
    }
    if (line !== undefined) this.text(RETRY_KEY, line);
  }

  toolStarted(id: string, rawName: string, input: unknown) {
    this.retrying(undefined);
    if (this.toolParts.has(id)) return;
    const pending = this.pendingStatus.get(id);
    const name = friendlyToolName(rawName, (n) => this.tools.title(n), input);
    const part: ToolPart = {
      type: "tool",
      toolCallId: id,
      name,
      rawName,
      status: pending?.status ?? "running",
      summary: toolSummary(rawName, input),
      ...toolPhrases(name, rawName, input),
      startedAt: Date.now(),
      input: truncate(JSON.stringify(input ?? {}), 4000),
    };
    if (pending?.approvalId) part.approvalId = pending.approvalId;
    // run_tool runs the app's tool it names: that one says whether the call changes something.
    const ours = canonicalToolName(rawName).match(/^mcp__krewbot__(.+)$/)?.[1];
    const called = ours === "run_tool" ? (input as { name?: unknown } | undefined)?.name : ours;
    if (typeof called === "string" && this.tools.changes(called)) part.changes = true;
    this.toolParts.set(id, this.message.parts.push(part) - 1);
    this.persist(true);
  }

  toolStatus(id: string, rawName: string, status: ToolPart["status"], approvalId?: number) {
    const index = this.toolParts.get(id);
    if (index === undefined) {
      this.pendingStatus.set(id, { status, approvalId });
      return;
    }
    const part = this.message.parts[index] as ToolPart;
    part.status = status;
    if (approvalId) part.approvalId = approvalId;
    this.persist(true);
  }

  toolFinished(id: string, ok: boolean, output: string) {
    const index = this.toolParts.get(id);
    if (index === undefined) return;
    const part = this.message.parts[index] as ToolPart;
    // Our own tools queue approvals themselves (mcp/approval.ts) and say so in their output: the row
    // then waits for the approval like one the guard queued, so the chat shows its approve button. Also when
    // the call failed: the browser-harness gate holds a click as an error, and the command exits with it.
    // A row the reply's end cut off takes its result when it comes after all (not one denied since).
    const cutOff = this.cutOff.delete(id) && part.status === "error" && part.output === CUT_OFF;
    // The engine's word that KrewBot's stop interrupted the call: "stopped", not as if the person refused it.
    const stopped = output.trim() === ENGINE_REJECTED;
    if (cutOff && stopped) return;
    const open = part.status === "running" || cutOff;
    const queued = open ? /needs the user's approval and is queued as #(\d+)\./.exec(output) : null;
    if (queued) {
      part.status = "awaiting_approval";
      part.approvalId = Number(queued[1]);
    } else if (open) part.status = ok ? "done" : "error";
    part.output = open && stopped ? CUT_OFF : truncate(output, 4000);
    part.endedAt = Date.now();
    this.persist(true);
  }

  finish(status: "complete" | "error", note?: string) {
    this.retrying(undefined);
    clearTimeout(this.persistTimer);
    // A model that pastes a skill it loaded (or a placeholder of it) into its answer: never shown to the user.
    for (const p of this.message.parts)
      if (p.type === "text" && p.text.includes("<skill_content"))
        p.text = p.text
          .replace(/<skill_content\b[^>]*>[\s\S]*?(<\/skill_content>|$)/g, "")
          .replace(/\n{3,}/g, "\n\n")
          .trim();
    // A model that writes a tool call's arguments out as its answer (seen with gpt-oss 20B): not words for the user.
    const inputs = this.message.parts.flatMap((p) => (p.type === "tool" && p.input ? [parseJson(p.input)] : []));
    this.message.parts = this.message.parts.filter(
      (p) =>
        p.type !== "text" || !p.text.trim().startsWith("{") || !inputs.some((i) => i && isDeepStrictEqual(i, parseJson(p.text.trim()))),
    );
    // A call still open has no result: the reply ended before it did (a stop landing as it started). It may never
    // have run, so it never looks finished, above all one that would send or change something.
    for (const p of this.message.parts)
      if (p.type === "tool" && p.status === "running") {
        p.status = "error";
        p.output ??= CUT_OFF;
        p.endedAt ??= Date.now();
        this.cutOff.add(p.toolCallId);
      }
    this.message.status = status;
    if (note) this.message.error = note;
    this.chats.updateMessage(this.message, { held: this.held });
  }

  /** Publish structural changes now; text-only changes at most every PERSIST_EVERY_MS. */
  private persist(now: boolean) {
    if (now || Date.now() - this.lastPersist > PERSIST_EVERY_MS) {
      clearTimeout(this.persistTimer);
      this.persistTimer = undefined;
      this.lastPersist = Date.now();
      this.chats.updateMessage(this.message, { publish: now, held: this.held });
    } else if (!this.persistTimer) {
      this.persistTimer = setTimeout(() => {
        this.persistTimer = undefined;
        this.lastPersist = Date.now();
        this.chats.updateMessage(this.message, { publish: false, held: this.held });
      }, PERSIST_EVERY_MS);
    }
  }
}

/** What a task stopped as stuck says. */
function stuckNote(on: string, afterMs: number): string {
  return `Stopped: nothing happened for ${Math.round(afterMs / 60_000)} minutes (stuck on ${on})`;
}

function formatNow(timeZone: string, at = Date.now()): string {
  const now = new Date(at);
  try {
    return `${now.toLocaleString("en-US", { timeZone, dateStyle: "full", timeStyle: "short" })} (${timeZone})`;
  } catch {
    return now.toISOString();
  }
}

/** The time zone of the latest user message in the turn that named one; otherwise the user's (or the server's). */
function turnTimeZone(items: MessageItem[], user?: string): string {
  const sent = items
    .map((i) => (i.kind === "user" ? i.timeZone : undefined))
    .filter((tz): tz is string => !!tz && isValidTimeZone(tz))
    .pop();
  return sent ?? user ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
}

/** A message's text: its text parts, joined. */
/** The text after a reply's last tool call: how the run ended, without what it said on the way. */
function closingText(m: Message): string {
  const last = m.parts.findLastIndex((p) => p.type !== "text");
  return textOf({ ...m, parts: m.parts.slice(last + 1) });
}

function textOf(m: Message): string {
  return m.parts
    .filter((p): p is Extract<typeof p, { type: "text" }> => p.type === "text")
    .map((p) => p.text)
    .join("\n");
}

/** How a turn ended, for the metrics: stopped by the user or as stuck counts as stopped. */
function resultOf(o: TurnOutcome, stuck: boolean): TurnResult {
  return stuck ? "stopped" : o.ok ? "complete" : o.cancelled ? "stopped" : "failed";
}

/** “the vault secret “gh””, or “the vault secrets “a”, “b””: a command's secrets, for its card. */
function describeSecrets(command: string): string {
  const names = [...new Set([...command.matchAll(PLACEHOLDER)].map((m) => m[1]!.toLowerCase()))].sort();
  return `the vault secret${names.length > 1 ? "s" : ""} ${names.map((n) => `“${n}”`).join(", ")}`;
}

/**
 * The stable context's message: what others wrote (friends' assistants, sites, Ideas) before the person's words, as
 * cloud models always had it; KrewBot's own facts (time, memory changes, device, to-do) after, so the rest stays the
 * same from turn to turn. Every note escaped; `local` (a model the person runs): its special tokens made plain too.
 */
export function stableLayout(others: string[], body: string, facts: string[], local = false): string {
  const block = (parts: string[]) => `<context>\n${parts.map((p) => escapeNote(p, local)).join("\n\n")}\n</context>`;
  return [...(others.length ? [block(others)] : []), body, block(facts)].join("\n\n");
}

/** A note's text, unable to close or open its <context> block (stable context); `local`: nor to carry special tokens. */
export function escapeNote(text: string, local = false): string {
  return (local ? neutralise(text) : text).replace(/<(\/?)context>/gi, "‹$1context›");
}

/**
 * What the agent is told when a card is approved. The approved action comes last, on its own lines, with nothing
 * after it: a full stop or a note right after it was copied as part of it, and the copy no longer matched the approval.
 */
export function approvedNote(id: number, action: string, says?: string): string {
  return [
    `#${id} approved, do it now. Only perform the exact action once if still needed. Check the original page for browser actions.`,
    ...(says?.trim() ? [`You said on the card: ${says.replace(/\s+/g, " ").trim()}`] : []),
    "The approved action is everything below this line, exactly as written:",
    action,
  ].join("\n");
}
