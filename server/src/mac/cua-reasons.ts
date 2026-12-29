/** Why a desktop task waits: one true sentence the assistant can pass on to the person. */
export type Wait =
  | { why: "choose" }
  | { why: "focus"; mac: string }
  /** Queued behind another task. Without `ahead` it is another assistant's, or one this server can't name. */
  | { why: "behind"; mac: string; ahead?: string; mine?: boolean; click?: boolean }
  | { why: "paused"; mac: string }
  | { why: "locked"; mac: string }
  | { why: "offline"; mac: string }
  /** Nothing else is on the Mac, yet it isn't ready for this task: a lock not reported yet, a task that just ended. */
  | { why: "soon"; mac: string }
  | { why: "setup"; mac: string; failed?: boolean };

const allow = '"Allow this task to take focus"';

export function sayWhy(w: Wait): string {
  const text = sentence(w);
  return text[0]!.toUpperCase() + text.slice(1);
}

function sentence(w: Wait): string {
  switch (w.why) {
    case "choose":
      return "Choose which Mac to use in the desktop card, and I'll continue.";
    case "focus":
      return `You're using ${w.mac} right now. Click ${allow} on the desktop card, and I'll continue.`;
    case "soon":
      return `${w.mac} isn't ready for this task yet. I'll continue when it is.`;
    case "behind":
      if (w.ahead && w.click)
        return `Another task ("${w.ahead.replaceAll('"', "'")}") is ahead of this one on ${w.mac} and waits for you to click ${allow} on the desktop card. This one starts after it.`;
      if (w.ahead) return `Another task ("${w.ahead.replaceAll('"', "'")}") is using ${w.mac} right now. This one starts when it's done.`;
      return `${w.mine === false ? "Another assistant" : "Another task"} is using ${w.mac} right now. This one starts when it's done.`;
    case "paused":
      return `The desktop queue on ${w.mac} is paused. Click "Resume queue" on the desktop card, and I'll continue.`;
    case "locked":
      return `${w.mac} is locked. Unlock it, and I'll continue.`;
    case "offline":
      return `I can't reach ${w.mac} right now. I'll continue when it's back.`;
    case "setup":
      return w.failed
        ? `Desktop setup failed on ${w.mac}. Retry it in Alpha features on that Mac, and I'll continue.`
        : `Desktop control is still being set up on ${w.mac}. I'll continue when it's ready.`;
  }
}

/** The tool result for a waiting task: the sentence for the person, then what the model does. */
export function waitText(w: Wait): string {
  return `Waiting. Tell the owner: ${sayWhy(w)} End this turn; you'll be notified when the task can continue. Do not retry.`;
}
