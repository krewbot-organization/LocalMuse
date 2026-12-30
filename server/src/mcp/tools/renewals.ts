import { z } from "zod";
import type { RefusedMail } from "../../checkin/refused-mail.ts";
import type { NewRenewal } from "../../checkin/renewals.ts";
import { defineTool, type McpCallContext, type McpTool } from "../endpoint.ts";

/** The check-in's own tool (checkin/renewals.ts): no chat lists or calls it. */
export function renewalTools(
  note: (
    ctx: McpCallContext,
    r: Omit<NewRenewal, "kind"> & { kind?: NewRenewal["kind"] },
  ) => Promise<{ text: string } | { refused: string }>,
) {
  return [
    defineTool({
      name: "note_renewal",
      title: "Note a renewal",
      description:
        "Put a subscription's yearly renewal, a trial's end or a price increase that a mail announces into To-do. KrewBot checks that the same address sent a receipt before, and refuses it otherwise: fake renewal mails are common. Not for monthly renewals.",
      // Loose on purpose: a call that breaks a limit must still reach the server, which then keeps that mail out.
      input: {
        source: z.string().min(1).describe("The mail: gmail:<threadId>, or app:<its own link> for a mail app"),
        sender: z.string().describe("Its From address, only the address"),
        kind: z.string().describe("yearly: a yearly plan renews. trial: a trial ends. price: a price goes up"),
        service: z.string().describe("The service's name as the mail writes it"),
        day: z.string().describe("YYYY-MM-DD: the day it renews, ends or changes"),
        price: z.string().describe('What it will cost, with the currency: "$119.00"'),
        oldPrice: z.string().optional().describe("For price: what it costs now"),
      },
      passOnly: true,
      handler: async (ctx, args) => {
        const kind = (["yearly", "trial", "price"] as const).find((k) => k === args.kind);
        const r = await note(ctx, { ...args, kind });
        return "refused" in r ? { text: r.refused, isError: true } : r;
      },
    }),
  ];
}

const WRITES = new Set(["track", "update_tracking", "feed_post", "friend_suggest"]);

/** The tools that write to To-do or the Feed, without what note_renewal refused in the same check-in (refused-mail.ts). */
export function withoutRefused(tools: McpTool[], refusedMail: Pick<RefusedMail, "call">): McpTool[] {
  return tools.map((t) =>
    !WRITES.has(t.name)
      ? t
      : {
          ...t,
          handler: async (ctx, args) => {
            const back = await refusedMail.call(ctx.turnId, t.name, args, () => t.handler(ctx, args));
            return "refused" in back ? { text: back.refused, isError: true } : back;
          },
        },
  );
}
