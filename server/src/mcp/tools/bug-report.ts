import { z } from "zod";
import type { BugReports } from "../../telemetry/bug-reports.ts";
import { defineTool } from "../endpoint.ts";

/** Bug reports for the agent (design §21): ask whether it may offer one, then open the card after the user's yes. */
export function bugReportTools(reports: BugReports) {
  return [
    defineTool({
      name: "bug_report",
      title: "Bug report",
      description:
        "Bug reports to the KrewBot team, for when KrewBot itself went wrong: one of its tools or features kept failing after you tried other ways, and that stopped the user's task. " +
        "Not for websites, the network, other services' errors, an expired sign-in, the user's own mistake, or something that worked on a retry; and only in a conversation with the user, never in a scheduled task. " +
        "may_ask: before offering, with a short name for the problem; the answer says whether you may ask (offers are rare: one per problem a day, none within an hour of the last). " +
        "If you may, ask once in one short sentence and stop; never ask in any other case. " +
        "open: only after the user clearly said yes to your question (its problem is the one you asked about), or when the user asks for a bug report themselves (then set userAsked; no may_ask needed). It shows the user a card with your summary and what's sent; they press Send. " +
        "Never send personal content in the summary beyond what's needed to understand the problem.",
      input: {
        action: z.enum(["may_ask", "open"]),
        problem: z
          .string()
          .min(1)
          .max(80)
          .describe('A short name for the problem, the same each time for the same issue ("chrome-connect-failed")'),
        summary: z
          .string()
          .min(1)
          .max(2000)
          .optional()
          .describe("open: what went wrong and what the user was trying to do, in a few plain sentences"),
        userAsked: z.boolean().optional().describe("open: the user asked for a bug report themselves"),
      },
      handler: async (ctx, { action, problem, summary, userAsked }) => {
        if (action === "may_ask") {
          const r = reports.mayAsk(ctx.chatId, problem);
          return { text: r.text };
        }
        if (!summary) return { text: "open needs a summary of what went wrong.", isError: true };
        const r = reports.open(ctx.chatId, problem, summary, userAsked === true);
        if (typeof r === "string") return { text: r, isError: true };
        return { text: "The card is open: the user sees what's sent and presses Send or Not now. Don't mention it again unless they ask." };
      },
    }),
  ];
}
