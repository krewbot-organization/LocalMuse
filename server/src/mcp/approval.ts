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
 * yet (`needs`, the mac_access card, shown first: decision D8), it stays approved, so once the permission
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
  if (!what.askOnly && what.kind && approvals.isAlways([{ kind: what.kind, scope: what.scope ?? "" }])) return act();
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
    }
  }
  // Workers D24: the chat's agent finishing an ended worker's approved checkout pays on that approval (same site).
  if (what.kind === "purchase" && approvals.takeCheckout(ctx.chatId, (args as { url?: string }).url)) return act();
  const a = approvals.queue(ctx.chatId, tool, key, action, what);
  return {
    text: `This needs the user's approval and is queued as #${a.id}. Don't wait and don't retry: carry on with the rest of the work, and list #${a.id} as pending at the end of your reply, with what it does (never tell the user to ignore or decline it: one you no longer need simply isn't used). When it's approved you'll be told to do it; then call this tool again with exactly the same arguments.`,
  };
}
