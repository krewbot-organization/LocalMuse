import type { Approvals, Asks } from "../approvals/approvals.ts";
import type { McpCallContext, ToolResult } from "./endpoint.ts";

/** Approved calls running now: a second call with the same key is turned away instead of running twice. */
const running = new Set<string>();

/**
 * For our own tools that need the user's approval (permissions layer A, design §9): runs `act` if this
 * exact call was approved, or if the user set its kind and scope to Always; otherwise queues it,
 * non-blocking, and tells the agent to carry on. The key is the tool and `args`, so anything that should
 * invalidate an approval (e.g. a content hash) goes in `args`. `what` names the kind and scope (kinds.ts).
 *
 * An approval is used up only once the action ran: when `act` stops because macOS hasn't granted something
 * yet (`needs`, the mac_access card, shown first), it stays approved, so once the permission
 * is on the agent's retry runs it without asking again.
 */
export async function withApproval(
  approvals: Approvals,
  ctx: McpCallContext,
  tool: string,
  args: unknown,
  action: string,
  act: () => Promise<ToolResult>,
  what: Asks = {},
): Promise<ToolResult> {
  const key = JSON.stringify({ kind: "krewbot", tool, args });
  const base =
    !what.askOnly && (what.sensitive?.allowed || (what.kind && approvals.isAlways([{ kind: what.kind, scope: what.scope ?? "" }])));
  // A form of the user's details, all saved to go to any site.
  const details = !what.askOnly && what.kind === "browser-act" && what.details && approvals.detailsSaved(what.details);
  const sensitive = what.sensitive?.what.length ? what.sensitive : undefined;
  if (sensitive) {
    // A sensitive detail going out (sensitive-send): asks until it has an Always for this destination, whatever else is Always.
    const asks = sensitive.what.map((w) => ({ kind: "sensitive-send", scope: `${w} → ${sensitive.to}` }));
    if ((base || details) && approvals.isAlways(asks)) return act();
    action = `${action}\nIt includes your ${sensitive.what.join(" and ")}.`;
    const own = what.kind && !base && !details ? [{ kind: what.kind, scope: what.scope ?? "" }] : [];
    what = { ...what, details: undefined, asks: [...own, ...asks.filter((x) => !approvals.isAlways([x]))] };
  } else if (base || details) return act();
  const runKey = `${ctx.chatId} ${key}`;
  if (running.has(runKey)) return { text: "This approved action is running already: don't call it again.", isError: true };
  if (approvals.hasApproved(ctx.chatId, key)) {
    running.add(runKey);
    let result: ToolResult | undefined;
    try {
      result = await act();
      return result;
    } finally {
      running.delete(runKey);
      if (!result?.needs) approvals.consumeApproved(ctx.chatId, key);
      else approvals.hold(ctx.chatId, key);
    }
  }
  return { text: queuedText(approvals.queue(ctx.chatId, tool, key, action, what).id) };
}

/** What the agent is told when a call is queued for the user's approval: by our own tools and by the engine's hook. */
export function queuedText(id: number): string {
  return `This needs the user's approval and is queued as #${id}. Don't wait and don't retry: carry on with the rest of the work, and list #${id} as pending at the end of your reply, with what it does. Never tell the user to ignore or decline it: an approval you no longer need simply isn't used. When it's approved you'll be told to do it; then call this tool again with exactly the same arguments.`;
}
