// A run that makes the same call again and again (owner, 2026-12-23): local models were seen repeating one call
// hundreds of times in a turn, holding the Mac (or a paid model) for hours. Counted per run (a chat turn, a worker's,
// a scheduled run's, a background pass), on every engine. Waiting means that time passes:
//   - The same call (tool and arguments) failing: from HINT_AFTER failures it isn't run again, its result saying
//     why; STOP_SAME failures of one call, or STOP_IN_ROW failed calls of any kind in a row, stop the run.
//   - The same call coming back with the same result within SAME_WITHIN_MS of the last: from the SAME_HINT_FROMth
//     look its result gets a line saying nothing has changed; STOP_QUICK such repeats stop the run. Looks further apart never
//     count, so watching a page keeps working; a changed result starts again.
//   - KrewBot's own "wait" answers (ToolResult.wait), never told by their words: a card waiting on the user never
//     counts; one that names a time isn't run again before it (its result says to leave it for now), each such
//     call counting towards STOP_QUICK; "in a moment" runs, counted only when it comes back the same within
//     SAME_WITHIN_MS.
// A new message starts a new run, so the count starts afresh.

import { createHash } from "node:crypto";
import { runToolCall } from "../mcp/run-tool-call.ts";
import { WORKER_ARG } from "../mcp/worker-arg.ts";

/** Failures of one call before it's refused with the reason. */
export const HINT_AFTER = 3;
/** Failures of one call that stop the run. */
export const STOP_SAME = 8;
/** Failed calls of any kind in a row that stop the run. */
export const STOP_IN_ROW = 20;
/** The same result this soon after the last identical one is a repeat; further apart it's watching. */
export const SAME_WITHIN_MS = 30_000;
/** Quick repeats from which the result says nothing has changed. */
export const SAME_HINT_FROM = 5;
/**
 * The same, for a look that names tools not on the model's list as the way on (wayOut): a model that can't call a name
 * that isn't listed makes the look again instead, so the way out is named sooner.
 */
export const WAY_OUT_HINT_FROM = 3;
/** Quick repeats (and calls made before a named wait was over) that stop the run. */
export const STOP_QUICK = 20;

/** What a chat turn stopped for repeating says when the model gave no last words of its own. */
export const REPEAT_NOTE = "I kept getting the same answer, so I stopped. Send a message to carry on, or tell me another way to do it.";
/** A scheduled run's result (its Schedules row) when it was stopped for repeating. */
export const REPEAT_RESULT = "failed: stopped, it kept repeating the same step";
/** Why a call made while the model is giving its last words isn't run. */
export const WORDS_ONLY = "No tools now: answer in words.";
/** The model's last request after a stop: words only, no tools. */
export const REPEAT_LAST_WORDS =
  "You were stopped: you kept making the same calls without getting anywhere. Don't call any tool now. In a few sentences, tell the user what is done and where you got stuck.";

/**
 * A result to wait on, not the model's failure: `card`, a card the user hasn't answered (never counted); a number,
 * the time its answer names (ms); `moment`, "again in a moment" with no time.
 */
export type Wait = "card" | "moment" | number;

/**
 * A call's identity: its tool and its arguments, keys in any order, without the worker's tag an engine adds. Hashed:
 * a command with vault values filled in (the after-call hook's) is never kept as text.
 */
export function callIdentity(tool: string, input: unknown): string {
  const { [WORKER_ARG]: _, ...args } =
    input && typeof input === "object" && !Array.isArray(input) ? (input as Record<string, unknown>) : { input };
  return createHash("sha256")
    .update(`${tool} ${stable(args)}`)
    .digest("base64");
}

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v) ?? "null";
}

const seconds = (ms: number) => `${Math.max(1, Math.round(ms / 1000))} s`;
const cut = (s: string) => (s.length > 400 ? `${s.slice(0, 399)}…` : s);

interface Seen {
  /** Failures since it last worked. */
  failed: number;
  lastFailure?: string;
  /** Its last answer that wasn't a failure, and when. */
  result?: string;
  at?: number;
  /** Quick repeats of that answer, and calls made before a named wait was over. */
  quick: number;
  /** A named wait: since when, and how long it said. */
  waitFrom?: number;
  waitFor?: number;
}

export class Repeats {
  private readonly ids = new Map<string, string>();
  private readonly waits = new Map<string, Wait>();
  private readonly refused = new Map<string, "failed" | "early">();
  private readonly seen = new Map<string, Seen>();
  private inRow = 0;
  /** Set once the run went over a limit. */
  stopped = false;

  /**
   * `wayOut`: for a tool, the unlisted tools its listed description names as the way on (none on a cloud list, nor for a
   * look meant to be repeated).
   */
  constructor(
    private readonly now: () => number = Date.now,
    private readonly wayOut: (tool: string) => string[] = () => [],
  ) {}

  /** A call is about to run (or started): its identity, kept by its id. */
  started(id: string, tool: string, input: unknown) {
    if (!this.ids.has(id)) this.ids.set(id, callIdentity(tool, input));
  }

  /** The call's result is one to wait on (a card), told before it ends. */
  wait(id: string, w: Wait) {
    this.waits.set(id, w);
  }

  /** Why this call (by its id) isn't run, or undefined to run it. */
  refusal(id: string, tool: string, input: unknown): string | undefined {
    const key = callIdentity(tool, input);
    const s = this.seen.get(key);
    if (!s) return undefined;
    let why: string | undefined;
    if (s.failed >= HINT_AFTER) {
      this.refused.set(id, "failed");
      why = `Not run: you've made this exact call ${s.failed} times and it failed each time, so it would again.${s.lastFailure ? `\nIts last answer: ${cut(s.lastFailure)}` : ""}\nChange the arguments, try another way, or tell the user what's stopping you.`;
    } else if (s.waitFrom !== undefined && s.waitFor !== undefined && this.now() < s.waitFrom + s.waitFor) {
      this.refused.set(id, "early");
      why = `Not run yet: its last answer said to try again in about ${seconds(s.waitFor)}, and it's been ${seconds(this.now() - s.waitFrom)}. Leave it for now: carry on with the rest, or tell the user it isn't available right now.`;
    }
    if (why) this.ids.set(id, key);
    return why;
  }

  /**
   * A call that worked, as the engine's after-call hook gives it (one form per engine): the same answer as a moment
   * ago counts, and from SAME_HINT_FROM the line to add saying nothing has changed; undefined when there's none.
   */
  worked(id: string, tool: string, input: unknown, output: string, wait?: Wait): string | undefined {
    // Waits are counted as they end (finished).
    if (wait !== undefined || this.waits.has(id)) return undefined;
    const key = callIdentity(tool, input);
    const s = this.seen.get(key) ?? { failed: 0, quick: 0 };
    this.seen.set(key, s);
    const now = this.now();
    const since = s.at === undefined ? Infinity : now - s.at;
    // Further apart, or changed: watching, not repeating; the count starts again.
    if (s.result === output && since < SAME_WITHIN_MS) s.quick++;
    else s.quick = 0;
    s.result = output;
    s.at = now;
    s.waitFrom = undefined;
    if (s.quick >= STOP_QUICK) this.stopped = true;
    const out = this.wayOut(tool);
    if (s.quick < (out.length ? WAY_OUT_HINT_FROM : SAME_HINT_FROM) - 1 || since >= SAME_WITHIN_MS) return undefined;
    const same = `This came back exactly as it did ${seconds(since)} ago: nothing has changed.`;
    if (!out.length) return `${same} Do something else, or tell the user.`;
    return `${same} To act on what it shows, call the tool for that, which isn't in your list: ${out.map(runToolCall).join(", ")}. Or tell the user.`;
  }

  /** A call ended; true when the run should stop now. `wait`: KrewBot marked its result as one to wait on. */
  finished(id: string, ok: boolean, output: string, wait?: Wait): boolean {
    const key = this.ids.get(id);
    this.ids.delete(id);
    const w = wait ?? this.waits.get(id);
    this.waits.delete(id);
    const refused = this.refused.get(id);
    this.refused.delete(id);
    if (key === undefined || w === "card") return this.stopped;
    const s = this.seen.get(key) ?? { failed: 0, quick: 0 };
    this.seen.set(key, s);
    const now = this.now();
    if (refused === "failed") {
      s.failed++;
      this.inRow++;
    } else if (refused === "early") s.quick++;
    else if (typeof w === "number") {
      // A named wait: not counted, and the call isn't run again before it's over.
      s.waitFor = w;
      s.waitFrom = now;
    } else if (ok) {
      // Its answer was counted as it came (worked).
      s.failed = 0;
      this.inRow = 0;
    } else if (w === "moment") {
      // "Again in a moment": counted only when it comes back the same this soon.
      if (s.result === output && s.at !== undefined && now - s.at < SAME_WITHIN_MS) s.quick++;
      else s.quick = 0;
      s.result = output;
      s.at = now;
    } else {
      s.failed++;
      s.lastFailure = output;
      s.waitFrom = undefined;
      this.inRow++;
    }
    if (s.failed >= STOP_SAME || this.inRow >= STOP_IN_ROW || s.quick >= STOP_QUICK) this.stopped = true;
    return this.stopped;
  }
}
