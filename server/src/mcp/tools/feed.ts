import { z } from "zod";
import type { CalendarNews } from "../../checkin/calendar-news.ts";
import type { Feed } from "../../feed/feed.ts";
import type { FeedSources } from "../../feed/sources.ts";
import type { FeedPost } from "../../protocol/models.ts";
import { defineTool } from "../endpoint.ts";
import { listedId } from "../listed-id.ts";

/** The Feed for the agent (design §11, feed-design.md §3): post, list and take down posts. */
export function feedTools(feed: Feed, sources: FeedSources, calendarNews?: Pick<CalendarNews, "refusal" | "gone">) {
  return [
    defineTool({
      name: "feed_post",
      title: "Post to the Feed",
      description:
        'Post something the user would be glad to know, with nothing to do about it (if something goes wrong without action, use track instead). One post per source: posting again for the same source_ref updates that post. Synthesize, don\'t mirror: "Dentist moved to Thu 15:00 (was Wed)", not "New email from Dr. X". Plain text only; the server adds the link and sender (or site) from the source.',
      input: {
        title: z.string().min(1).max(80),
        body: z.string().min(1).max(300).describe("1–2 lines, plain text, no links"),
        sourceRef: z
          .string()
          .min(1)
          .max(500)
          .describe(
            "app:<url> with an item's own link (its url / html_url / webLink field, or display_url for Gmail and Google Calendar) from an app read in this run, gmail:<threadId>, cal:<eventId>, or web:<url> for a page from your own web search results",
          ),
        affects: z
          .string()
          .max(500)
          .optional()
          .describe(
            "In a check-in, for an event that didn't change: the other thing it gets in the way of or changes, as a source_ref or a To-do item's id. The post says how",
          ),
        replaces: listedId().min(1).optional().describe("Id of an existing post this one updates (the same story in a new thread)"),
      },
      handler: async (ctx, { sourceRef, affects, ...input }) => {
        if (ctx.turnId.startsWith("news ") && !sourceRef.trim().startsWith("web:"))
          return { text: "News comes from web:<url>, a page from your own web search results.", isError: true };
        const looked = await sources.check(sourceRef.trim(), ctx.turnId);
        const source = typeof looked === "string" ? (calendarNews?.gone(ctx.turnId, sourceRef.trim()) ?? looked) : looked;
        if (typeof source === "string") return { text: source, isError: true };
        const known = await calendarNews?.refusal(ctx.turnId, source, affects?.trim() || undefined);
        if (known) return { text: known, isError: true };
        const r = feed.post(input, source, ctx.turnId);
        if (typeof r === "string") return { text: r, isError: true };
        return { text: `${r.updated ? "Updated" : "Posted"} ${describe(r.post)}` };
      },
    }),
    defineTool({
      name: "feed_list",
      title: "List the Feed",
      description: "Recent Feed posts with their ids, status and the user's feedback (for updates and to avoid repeats).",
      input: { limit: z.number().int().min(1).max(100).optional() },
      readOnly: true,
      handler: (_ctx, { limit }) => {
        const posts = feed.recent(limit ?? 30);
        return { text: posts.length ? posts.map((p) => `- ${describe(p)}`).join("\n") : "The Feed is empty." };
      },
    }),
    defineTool({
      name: "feed_remove",
      title: "Remove a Feed post",
      description:
        "Take down a post that turned out wrong or no longer applies (e.g. the event was cancelled). Prefer updating it when there's news.",
      input: { id: listedId().min(1), reason: z.string().min(1).max(200) },
      handler: (_ctx, { id }) => ({ text: `Removed ${describe(feed.remove(id))}` }),
    }),
  ];
}

export function describe(p: FeedPost): string {
  const state =
    p.status === "active"
      ? ""
      : p.status === "tracked"
        ? " (moved to To-do)"
        : p.feedback
          ? " (hidden: the user wants less like this)"
          : " (hidden)";
  return `"${p.title}" [${p.id}] ${p.sourceRef}${state}: ${p.body}`;
}
