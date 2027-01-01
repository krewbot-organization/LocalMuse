import { z } from "zod";
import type { CalendarNews } from "../../checkin/calendar-news.ts";
import type { Feed } from "../../feed/feed.ts";
import type { Interests } from "../../feed/interests.ts";
import { sharesWord } from "../../feed/topics.ts";
import type { FeedSources } from "../../feed/sources.ts";
import type { FeedPost } from "../../protocol/models.ts";
import { defineTool } from "../endpoint.ts";
import { listedId } from "../listed-id.ts";

/** The Feed for the agent (design §11, feed-design.md §3): post, list and take down posts. */
export function feedTools(
  feed: Feed,
  sources: FeedSources,
  interests: Interests,
  mayChange: (chatId: string, what: string) => boolean,
  calendarNews?: Pick<CalendarNews, "refusal" | "gone">,
) {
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
        const ownerOnly = ctx.turnId.startsWith("news ") && interests.ownerOnly(source.searchQuery);
        const r = feed.post({ ...input, ownerOnly }, source, ctx.turnId);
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
      handler: (ctx, { limit }) => {
        // Every chat can be read by everyone the assistant is shared with.
        const all = !!ctx.ownerTurn && !interests.shared();
        const posts = feed.recent(limit ?? 30, all);
        const more = all ? 0 : feed.recent(limit ?? 30, true).filter((p) => p.ownerOnly).length;
        return {
          text: [
            posts.length ? posts.map((p) => `- ${describe(p)}`).join("\n") : more ? "" : "The Feed is empty.",
            more ? `${more} more on topics of the owner's: only in the Feed of the owner's apps, not for a chat.` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        };
      },
    }),
    defineTool({
      name: "feed_remove",
      title: "Remove a Feed post",
      description:
        "Take down a post that turned out wrong or no longer applies (e.g. the event was cancelled). Prefer updating it when there's news.",
      input: { id: listedId().min(1), reason: z.string().min(1).max(200) },
      handler: (ctx, { id }) => {
        if (feed.find(id)?.ownerOnly && interests.shared() && !ctx.turnId.startsWith("news "))
          return { text: "Only the owner takes that one down, in the Feed.", isError: true };
        return { text: `Removed ${describe(feed.remove(id))}` };
      },
    }),
    defineTool({
      name: "feed_interests",
      alpha: () => interests.topics().on(),
      available: () => interests.topics().on(),
      title: "What the Feed looks for",
      description:
        "What the daily news searches for: the user's own lines (MEMORY.md, under Feed) and topics worked out from their chats. When the user asks for it, `add` puts one in and `remove` takes one off for good.",
      input: {
        add: z.string().min(1).max(200).optional().describe("A new one, in the user's words"),
        remove: z.string().min(1).max(200).optional().describe("The one to take off, as the list words it"),
      },
      handler: async (ctx, { add, remove }) => {
        if ((add || remove) && (!ctx.ownerTurn || [add, remove].some((x) => x && !mayChange(ctx.chatId, x))))
          return {
            text: "Only the owner changes this, in words of their own where the chat has read mail or pages: ask them to name what to add or take off.",
            isError: true,
          };
        if (add) await interests.add(add);
        if (remove) {
          const all = interests.list();
          const found = all.find((i) => i.text === remove) ?? all.filter((i) => sharesWord(i.text, remove));
          if (Array.isArray(found) && found.length !== 1)
            return {
              text: `${found.length ? "More than one fits" : "No interest like that"}. The list:\n${lines(interests)}`,
              isError: true,
            };
          await interests.remove((Array.isArray(found) ? found[0]! : found).id);
        }
        const out = interests.leftOut();
        const note = out.length
          ? `\nNot searched for, as they were written after reading a mail or page: ${out.join("; ")}. When the user asks for one, call this with add.`
          : "";
        return { text: `${add || remove ? "Done. Now:\n" : ""}${lines(interests)}${note}` };
      },
    }),
  ];
}

const lines = (interests: Interests) =>
  [
    ...interests.list(interests.shared()).map((i) => `- ${i.text}${i.own ? "" : " (worked out from chats)"}`),
    ...(interests.shared() && interests.list().some((i) => !i.own)
      ? ["Topics worked out from the owner's chats are shown in the Feed of the owner's apps, not in a chat."]
      : []),
  ].join("\n") || "Nothing yet.";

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
