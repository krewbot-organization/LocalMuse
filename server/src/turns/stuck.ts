// Stuck tasks on a hosted assistant (hosted awake limits, decided 2026-11-13). A running task holds the machine
// awake, so one that hangs would keep it up forever. Working tasks are never stopped: a task is stuck only when,
// for 30 minutes together,
//   - the model has sent nothing (no text, no tool call, no other event from the engine),
//   - no tool call has started or finished and the running tools have printed nothing (the engines report
//     tool output with the call's end; OpenCode also streams it, which counts as an engine event), and
//   - the task's processes have used almost no CPU.
// The processes are the engine's own tree (its process and every descendant), read from /proc on Linux. CPU
// that ended processes used is in their parent's cutime/cstime, so the tree's total only grows. Elsewhere
// (macOS) there's no reading, and a task is then never called stuck: only hosted machines (Linux) use this.
// Network isn't read per process (Linux keeps no per-process byte counts readable across users); a task moving
// data uses some CPU too.
import { readdirSync, readFileSync } from "node:fs";
import { systemBin } from "../core/system-bin.ts";

/** How long a task must show no sign of life to be stopped. */
export const STUCK_AFTER_MS = 30 * 60_000;
/** How often the running tasks are looked at. */
export const STUCK_CHECK_MS = 60_000;
/**
 * The silence rule (decided 2026-11-28, on every machine and engine): a model call with no tool running and nothing
 * from the engine for this long is stopped. Both engines stream every token, so only a hung or very slow model call
 * or engine is this quiet; a free model's call once hung a chat for 30 minutes. 90 seconds, not 30 (owner,
 * 2026-12-04): a free model with a long research turn's context (16 pages and an image) took longer than 30 to
 * start its answer.
 */
export const SILENT_AFTER_MS = 90_000;
/**
 * A chat turn's model call stopped for silence is tried again this many times (owner, 2026-12-04), the reply
 * saying so (`retryLine`), before the turn ends with SILENT_NOTE.
 */
export const SILENT_RETRIES = 2;
/** The line a reply shows while its model call is tried again; gone once the model answers. */
export const retryLine = (n: number, of: number) => `The model's response is taking longer than expected. Trying again (${n} of ${of})…`;
/** What the engine is told on a retry that continues its session: its last answer never came. */
export const SILENT_CONTINUE =
  "Your last answer didn't arrive: the model call timed out. Continue where you left off, without repeating the tool calls already done.";
/** How often the running tasks are looked at for silence. */
export const SILENT_CHECK_MS = 5_000;
/** What a turn stopped for silence says. */
export const SILENT_NOTE = "This stopped responding, so I ended it. Send your message again to retry.";
/** What a turn KrewBot started (an approval's go-ahead, a worker's report) says when stopped for silence; a stuck card offers Retry. */
export const SILENT_SYSTEM_NOTE = "This stopped responding before it finished, so I ended it. Press Retry to have it try again.";
/** What a task stopped for silence was waiting on (the stuck card's "Stuck on"). */
export const WAITING_FOR_MODEL = "waiting for the model to answer";
/**
 * A scheduled run's working time is capped (owner, 2027-01-01): at two hours it's stopped. Time it waits for the
 * person's decision (a checkout waiting on its card) and time the machine was asleep or the server suspended don't
 * count. Only scheduled runs: not chats, not workers someone started.
 */
export const RUN_CAP_MS = 2 * 3_600_000;
/**
 * At the cap a step under way (a payment, a message being sent) is let finish, this long at most; past it the run is
 * stopped anyway and its report says that step's outcome is unknown.
 */
export const RUN_CAP_GRACE_MS = 10 * 60_000;
/**
 * Longer than this between two looks (every few seconds): the machine slept or the process was suspended, and only
 * this much counts. Not nothing: a timer slowed down (App Nap) still counts its looks.
 */
export const RUN_CAP_GAP_MS = 10_000;
/** A capped run's error starts so (runScheduled tells it apart), and its Schedules row so. */
export const CAPPED = "Stopped after";
export const CAPPED_RESULT = "failed: stopped after";
/** Its Schedules row: "failed: stopped after 2 hours of work" (and that a step's outcome is unknown). */
export const cappedResult = (afterMs: number, step?: string) =>
  `${CAPPED_RESULT} ${hours(afterMs)} of work${step ? "; a step's outcome is unknown" : ""}`;
export const cappedNote = (afterMs: number, step?: string) =>
  `${CAPPED} ${hours(afterMs)} of work, before it finished.${step ? ` It was stopped during a step (${step}), so whether that step went through is unknown.` : ""}`;
const hours = (ms: number) =>
  ms >= 3_600_000 && ms % 3_600_000 === 0
    ? `${ms / 3_600_000} hour${ms === 3_600_000 ? "" : "s"}`
    : ms >= 60_000
      ? `${Math.round(ms / 60_000)} minutes`
      : `${Math.round(ms / 1000)} seconds`;

/** A scheduled run's working time: the time between looks, not while paused, not across a gap (sleep). */
export class RunClock {
  private used = 0;
  private last: number;
  private overAt?: number;

  constructor(
    now: number,
    private readonly capMs = RUN_CAP_MS,
    private readonly graceMs = RUN_CAP_GRACE_MS,
  ) {
    this.last = now;
  }

  /** Its working time is up: no new step starts. */
  get over(): boolean {
    return this.used >= this.capMs;
  }

  /** Counts the time since the last look; whether to stop now (`running`: the steps under way). */
  look(now: number, paused: boolean, running: number): boolean {
    const d = now - this.last;
    this.last = now;
    if (!paused && d > 0) this.used += Math.min(d, RUN_CAP_GAP_MS);
    if (!this.over) return false;
    this.overAt ??= this.used;
    return running === 0 || this.used - this.overAt >= this.graceMs;
  }
}

/** "Almost no CPU": less than this share of one CPU between two looks. */
export const IDLE_CPU_SHARE = 0.01;

/** Reads the CPU seconds a set of process trees has used so far; undefined when it can't be read here. */
export type CpuReader = (roots: number[]) => number | undefined;

let clockTicks: number | undefined;
function ticksPerSecond(): number {
  if (clockTicks === undefined) {
    try {
      const r = Bun.spawnSync([systemBin("getconf"), "CLK_TCK"], { stdout: "pipe", stderr: "ignore" });
      const n = Number(r.stdout.toString().trim());
      clockTicks = Number.isInteger(n) && n > 0 ? n : 100;
    } catch {
      clockTicks = 100;
    }
  }
  return clockTicks;
}

/** One /proc/<pid>/stat: its parent and the CPU it and its reaped children used, in ticks. */
function readStat(pid: string): { ppid: number; ticks: number } | undefined {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, "utf8");
    // The command name is in parentheses and may hold spaces: the fields start after the last ")".
    const f = text.slice(text.lastIndexOf(")") + 2).split(" ");
    // After the name: state(0) ppid(1) … utime(11) stime(12) cutime(13) cstime(14).
    return { ppid: Number(f[1]), ticks: Number(f[11]) + Number(f[12]) + Number(f[13]) + Number(f[14]) };
  } catch {
    return undefined; // gone meanwhile
  }
}

/** The CPU seconds of the trees under `roots`, from /proc (Linux); undefined elsewhere or with no live root. */
export const procCpuSeconds: CpuReader = (roots) => {
  if (process.platform !== "linux" || !roots.length) return undefined;
  let pids: string[];
  try {
    pids = readdirSync("/proc").filter((p) => /^\d+$/.test(p));
  } catch {
    return undefined;
  }
  const stats = new Map<number, { ppid: number; ticks: number }>();
  for (const p of pids) {
    const s = readStat(p);
    if (s) stats.set(Number(p), s);
  }
  const children = new Map<number, number[]>();
  for (const [pid, s] of stats) children.set(s.ppid, [...(children.get(s.ppid) ?? []), pid]);
  let ticks = 0;
  let found = false;
  const seen = new Set<number>();
  const queue = roots.filter((r) => stats.has(r));
  while (queue.length) {
    const pid = queue.pop()!;
    if (seen.has(pid)) continue;
    seen.add(pid);
    found = true;
    ticks += stats.get(pid)!.ticks;
    queue.push(...(children.get(pid) ?? []));
  }
  return found ? ticks / ticksPerSecond() : undefined;
};

/** One running task's signs of life. */
export class TaskWatch {
  private lastSignAt: number;
  private pids = new Set<number>();
  private cpu?: { seconds: number; at: number };
  /** Tool calls running now, by id: what they are, for "stuck on …". */
  private tools = new Map<string, string>();
  /** The engine is waiting for another chat (TurnSink.waiting): not silence. */
  waiting = false;
  /** The engine said it works without sending anything until then (TurnSink.quiet). */
  quietUntil?: number;

  constructor(now: number) {
    this.lastSignAt = now;
  }

  /** The engine sent something, or a tool call started or finished. */
  sign(now: number): void {
    this.lastSignAt = now;
  }

  toolStarted(id: string, what: string, now: number): void {
    this.tools.set(id, what);
    this.sign(now);
  }

  toolFinished(id: string, now: number): void {
    this.tools.delete(id);
    this.sign(now);
  }

  /** How long it has been silent: nothing from the engine, no tool running, not waiting; 0 otherwise. */
  silentFor(now: number): number {
    if (this.tools.size || this.waiting || (this.quietUntil ?? 0) > now) return 0;
    return now - Math.max(this.lastSignAt, this.quietUntil ?? 0);
  }

  process(pid: number): void {
    this.pids.add(pid);
  }

  /** The tool calls running now, as "what" they are (but `except`'s). */
  running(except?: string): string[] {
    return [...this.tools].filter(([id]) => id !== except).map(([, what]) => what);
  }

  /**
   * Looks at the task now: its processes' CPU since the last look counts as a sign of life when it's more than
   * almost nothing. Returns what it's stuck on once there has been no sign for `afterMs`; undefined otherwise,
   * and always when the CPU can't be read (never stopped on a guess).
   */
  check(now: number, readCpu: CpuReader, afterMs = STUCK_AFTER_MS): string | undefined {
    const seconds = readCpu([...this.pids]);
    if (seconds === undefined) return undefined;
    if (this.cpu && seconds - this.cpu.seconds > ((now - this.cpu.at) / 1000) * IDLE_CPU_SHARE) this.sign(now);
    this.cpu = { seconds, at: now };
    if (now - this.lastSignAt < afterMs) return undefined;
    const running = [...this.tools.values()];
    return running.length ? running.join("; ") : WAITING_FOR_MODEL;
  }
}
