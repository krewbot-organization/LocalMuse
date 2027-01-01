import type { Approvals, Asks } from "../approvals/approvals.ts";
import { NOBODY_TO_ASK } from "../approvals/nobody.ts";
import { ANY_SITE, FORM_ON } from "../permissions/any-site.ts";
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
  if (approvals.neverAsks(ctx.chatId)) return { text: NOBODY_TO_ASK, isError: true };
  // A scan never ticks an opt-in (owner 2026-12-21): no card, the run unticks it or skips that entry.
  if (what.optIns?.length && approvals.scheduled(ctx.chatId))
    return {
      text: `Not sent, and no card: a scheduled run never opts the person in (${what.optIns.map((o) => `“${o.slice(0, 80)}”`).join(", ")}). Untick ${what.optIns.length > 1 ? "them" : "it"} and submit again. If it can't go through without it, leave this one out, go on with the rest of the task, and say why in your report.`,
      isError: true,
    };
  const key = JSON.stringify({ kind: "krewbot", tool, args });
  const base =
    !what.askOnly && (what.sensitive?.allowed || (what.kind && approvals.isAlways([{ kind: what.kind, scope: what.scope ?? "" }])));
  // A form of the user's details, all saved to go to any site.
  const details = !what.askOnly && what.kind === "browser-act" && what.details && approvals.detailsSaved(what.details);
  const sensitive = what.sensitive?.what.length ? what.sensitive : undefined;
  if (sensitive) {
    // A sensitive detail going out (sensitive-send): asks until it has an Always for this destination, whatever else is Always.
    const asks = sensitive.what.map((w) => ({ kind: "sensitive-send", scope: `${w} → ${sensitive.to}` }));
    // On a form the date of birth's Always covers every site (owner 2026-12-21: "Always share this information as an
    // action in the card to enable dob sharing always"); an Always for this one site, given before, still holds.
    const form = what.kind === "browser-act";
    const covered = (x: { kind: string; scope: string }) =>
      approvals.isAlways([x]) ||
      (form &&
        x.scope.startsWith("date of birth → ") &&
        approvals.isAlways([{ ...x, scope: `date of birth → ${FORM_ON}${sensitive.to}` }]));
    if ((base || details) && asks.every(covered)) return act();
    action = `${action}\nIt includes your ${sensitive.what.join(" and ")}.`;
    // A form whose other values are the person's details offers those apart ("Always send these details"), so the
    // card's Always is the date of birth's alone.
    const offers = form && !!what.details?.length && sensitive.what.every((w) => w === "date of birth");
    const own = what.kind && !base && !details && !offers ? [{ kind: what.kind, scope: what.scope ?? "" }] : [];
    const wide = (x: { kind: string; scope: string }) =>
      form && x.scope.startsWith("date of birth → ") ? { ...x, scope: `date of birth${ANY_SITE}` } : x;
    what = {
      ...what,
      details: offers ? what.details : undefined,
      asks: [...own, ...asks.filter((x) => !covered(x)).map(wide)],
    };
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
  return { text: queuedText(approvals.queue(ctx.chatId, tool, key, action, what).id), wait: "card" };
}

/** What the agent is told when a call is queued for the user's approval: by our own tools and by the engine's hook. */
export function queuedText(id: number): string {
  return `This needs the user's approval and is queued as #${id}. Don't wait and don't retry: carry on with the rest of the work, and list #${id} as pending at the end of your reply, with what it does. Never tell the user to ignore or decline it: an approval you no longer need simply isn't used. When it's approved you'll be told to do it; then call this tool again with exactly the same arguments.`;
}
