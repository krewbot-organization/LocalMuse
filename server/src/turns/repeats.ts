// A run that makes the same call again and again (owner, 2026-12-23): local models were seen repeating one failing
// call hundreds of times in a turn, each answer a correct error, holding the Mac (or a paid model) for hours.
// Counted per run (a chat turn, a worker's, a scheduled run's, a background pass), on every engine:
//   - the same call (tool and arguments) that failed, or came back with exactly the result it had before, is "bad";
//   - from HINT_AFTER bad results of one call, that call isn't run again: its result says why, with the last answer;
//   - STOP_SAME bad results of one call, or STOP_IN_ROW failed results of any calls in a row, stop the run.
// Waiting isn't counted: a result KrewBot itself marks as "wait" (make the same call in a moment, a card the user
// hasn't answered, a connection coming back) neither counts nor resets, and a call that brings something new resets
// its own count. A new message starts a new run, so the count starts afresh.

/** Bad results of one call before it's refused with the reason. */
export const HINT_AFTER = 3;
/** Bad results of one call that stop the run. */
export const STOP_SAME = 8;
/** Failed calls of any kind in a row that stop the run. */
export const STOP_IN_ROW = 20;

/** What a chat turn stopped for repeating says when the model gave no last words of its own. */
export const REPEAT_NOTE = "I kept getting the same error, so I stopped. Send a message to carry on, or tell me another way to do it.";
/** A scheduled run's result (its Schedules row) when it was stopped for repeating. */
export const REPEAT_RESULT = "failed: stopped, it kept repeating a failing step";
/** The model's last request after a stop: words only, no tools. */
export const REPEAT_LAST_WORDS =
  "You were stopped: you kept making calls that failed the same way. Don't call any tool now. In a few sentences, tell the user what is done and where you got stuck.";

/** A call's identity: its tool and its arguments, keys in any order. */
export function callIdentity(tool: string, input: unknown): string {
  return `${tool} ${stable(input)}`;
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

interface Seen {
  bad: number;
  failed: boolean;
  last?: string;
}

export class Repeats {
  private readonly ids = new Map<string, string>();
  private readonly waits = new Set<string>();
  private readonly refused = new Set<string>();
  private readonly seen = new Map<string, Seen>();
  private inRow = 0;
  /** Set once the run went over a limit. */
  stopped = false;

  /** A call is about to run (or started): its identity, kept by its id. */
  started(id: string, tool: string, input: unknown) {
    if (!this.ids.has(id)) this.ids.set(id, callIdentity(tool, input));
  }

  /** The call's result will be one to wait on, not the model's failure (a card, "again in a moment"). */
  wait(id: string) {
    this.waits.add(id);
  }

  /** Why this call (by its id) isn't run again, or undefined to run it. */
  refusal(id: string, tool: string, input: unknown): string | undefined {
    const s = this.seen.get(callIdentity(tool, input));
    if (!s || s.bad < HINT_AFTER) return undefined;
    this.ids.set(id, callIdentity(tool, input));
    this.refused.add(id);
    const what = s.failed ? "it failed" : "it came back with the same result";
    const last = s.last ? `\nIts last answer: ${s.last.length > 400 ? `${s.last.slice(0, 399)}…` : s.last}` : "";
    return `Not run: you've made this exact call ${s.bad} times and ${what} each time, so it would again.${last}\nChange the arguments, try another way, or tell the user what's stopping you.`;
  }

  /** A call ended; true when the run should stop now. `wait`: KrewBot marked its result as one to wait on. */
  finished(id: string, ok: boolean, output: string, wait = false): boolean {
    const key = this.ids.get(id);
    this.ids.delete(id);
    if (wait || this.waits.delete(id) || key === undefined) return this.stopped;
    const s = this.seen.get(key);
    // Refused for repeating: one more of the same, its last answer kept.
    if (this.refused.delete(id) && s) {
      s.bad++;
      if (++this.inRow >= STOP_IN_ROW || s.bad >= STOP_SAME) this.stopped = true;
      return this.stopped;
    }
    const same = ok && s !== undefined && !s.failed && s.last === output;
    if (!ok || same) {
      const bad = (s && s.failed === !ok ? s.bad : 0) + 1;
      this.seen.set(key, { bad, failed: !ok, last: output });
      if (!ok) this.inRow++;
      if (bad >= STOP_SAME || this.inRow >= STOP_IN_ROW) this.stopped = true;
    } else {
      this.seen.set(key, { bad: 0, failed: false, last: output });
      this.inRow = 0;
    }
    return this.stopped;
  }
}
