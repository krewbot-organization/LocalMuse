import { z } from "zod";
import { defineTool } from "../endpoint.ts";

/** A look's own tool (proactive/look.ts): no other session lists or calls it. */
export function unaskedTools(send: (passId: string, m: { source: string; text: string; prepared?: string }) => Promise<string | true>) {
  return [
    defineTool({
      name: "message_person",
      title: "Message the person",
      description:
        "Send the person one short message in their main chat about one thing you found and prepared. At most one in this run; KrewBot adds the line saying where it comes from, and refuses one about something they were told before.",
      input: {
        source: z
          .string()
          .min(1)
          .max(500)
          .describe(
            "What it's about, one of: gmail:<threadId>, cal:<eventId>, app:<the item's own link read in this run>, todo:<id>, chat:<messageId>, memory:<id>, idea:<id>",
          ),
        text: z
          .string()
          .min(1)
          .max(700)
          .describe("The message: what you noticed, what you've already done, and the one step you offer. In their language, no greeting"),
        prepared: z
          .string()
          .max(6000)
          .optional()
          .describe("What you worked out (options, links, prices, a draft's text), kept for you for when they answer; they don't see it"),
      },
      passOnly: true,
      handler: async (ctx, args) => {
        const r = await send(ctx.turnId, args);
        return r === true ? { text: "Sent. Finish now." } : { text: r, isError: true };
      },
    }),
  ];
}
