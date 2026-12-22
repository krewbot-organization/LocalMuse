// What a repeating task's run is told of the runs before it: each run is a chat of its own, so without this one couldn't
// know that the one before had already booked, and asked for the same booking again.

/** How many earlier runs a brief shows, and how many of the actions approved in each. */
export const EARLIER_RUNS = 5;
export const EARLIER_APPROVED = 3;
const ACTION_CHARS = 160;
/** All of it together: the oldest runs are left out first. */
const TOTAL_CHARS = 1_500;

export interface EarlierRun {
  startedAt: number;
  /** Its Result line. */
  result: string;
  /** What the user approved in it, as its card said. `ran`: the agent then ran it. */
  approved: Array<{ action: string; ran: boolean }>;
}

/** `runs`: newest first. "" with none. */
export function earlierRunsText(runs: EarlierRun[], timeZone: string): string {
  const time = (ms: number) => new Date(ms).toLocaleString("en-US", { timeZone, dateStyle: "medium", timeStyle: "short" });
  const kept: string[] = [];
  let length = 0;
  for (const run of runs.slice(0, EARLIER_RUNS)) {
    const actions = run.approved.slice(0, EARLIER_APPROVED).map((a) => {
      const line = a.action.replace(/\s+/g, " ").trim();
      return `  The user approved${a.ran ? ", and it then ran" : " (not run yet)"}: ${line.length > ACTION_CHARS ? `${line.slice(0, ACTION_CHARS - 1)}…` : line}`;
    });
    const text = [`- ${time(run.startedAt)}: ${run.result}`, ...actions].join("\n");
    length += text.length;
    if (kept.length && length > TOTAL_CHARS) break;
    kept.unshift(text);
  }
  return kept.length ? `\n\nEarlier runs of this task (don't do again what they did):\n${kept.join("\n")}` : "";
}
