import { z } from "zod";
import type { TrackingItem } from "../../protocol/models.ts";
import type { Tracking } from "../../tracking/tracking.ts";
import { withOffset } from "../../schedules/recurrence.ts";
import { defineTool } from "../endpoint.ts";
import { listedId } from "../listed-id.ts";

/** Tracking for the agent (design §11): open loops that need action from the user or the agent. */
export function trackingTools(
  tracking: Tracking,
  onTracked?: (item: TrackingItem) => void,
  /** The link as this turn read it (an app item's own link, or one of its web search results); undefined otherwise. */
  readLink: (turnId: string, url: string) => string | undefined = () => undefined,
  /** This turn has read something a stranger wrote (a mail, a page). */
  readOutside: (chatId: string) => boolean = () => true,
) {
  return [
    defineTool({
      name: "track",
      title: "Add to To-do",
      findAs: "todo to-do",
      description:
        "Add an open loop to the user's To-do list in KrewBot (not Apple Reminders; to watch for something, use create_schedule with watch): something that goes wrong if not acted on, something they asked to be reminded about or to add to a list no Apple app has, or an action you propose to do for them. Keep the list short and curated. If an open item already has this source_ref, it is updated instead. Mark urgent only when it needs attention today; urgent items alert the user.",
      input: {
        title: z.string().min(1).max(120),
        status: z.string().min(1).max(200).describe("One line: where it stands / what's needed"),
        urgent: z.boolean().optional(),
        dueDate: z.string().optional().describe("YYYY-MM-DD in the user's time zone"),
        sourceRef: z
          .string()
          .max(500)
          .optional()
          .describe("app:<url> (an app item's own link), gmail:<threadId>, cal:<eventId> or web:<url>"),
        sourceUrl: z
          .string()
          .url()
          .optional()
          .describe("An item's own link from an app read in this run, or a page from your own web search results"),
        sourceLabel: z.string().max(100).optional().describe("Sender, calendar or site"),
        wikiPage: z.string().max(200).optional().describe("A related memory page, e.g. projects/house.md"),
      },
      handler: (ctx, args) => {
        // The To-do's "From …" button opens this link: only one this turn read, so text it read (an email) can't
        // make it point anywhere else, and only http(s) (#36).
        if (args.sourceUrl !== undefined) {
          const url = readLink(ctx.turnId, args.sourceUrl);
          if (!url || !/^https?:\/\//i.test(url))
            return {
              text: "sourceUrl must be an item's own link from an app read in this run, or a page from your own web search results; leave it out otherwise.",
              isError: true,
            };
          args = { ...args, sourceUrl: url };
        }
        const { item, created } = tracking.track(ctx.chatId, args, { turnId: ctx.turnId, owner: ctx.ownerTurn });
        onTracked?.(item);
        return {
          text: `${created ? "Added to To-do:" : "Updated"} ${describe(item, tracking.shownId(item.id, ctx.turnId), ctx.timeZone)}`,
        };
      },
    }),
    defineTool({
      name: "list_tracking",
      title: "List To-do",
      findAs: "list todo to-do",
      description: "List the open To-do items with their ids.",
      input: {},
      readOnly: true,
      handler: (ctx) => {
        const items = tracking.openItems();
        return {
          text: items.length
            ? items.map((i) => `- ${describe(i, tracking.shownId(i.id, ctx.turnId), ctx.timeZone)}`).join("\n")
            : "The To-do list is empty.",
        };
      },
    }),
    defineTool({
      name: "update_tracking",
      title: "Update To-do",
      findAs: "update todo to-do",
      description:
        "Update a To-do item's title, status line, due date or urgency, or close it: state 'done' when it's resolved, 'dismissed' when it no longer matters.",
      input: {
        id: listedId().min(1),
        title: z.string().min(1).max(120).optional(),
        status: z.string().min(1).max(200).optional(),
        urgent: z.boolean().optional(),
        dueDate: z.string().nullable().optional().describe("YYYY-MM-DD, or null to clear"),
        state: z.enum(["open", "done", "dismissed"]).optional(),
      },
      handler: (ctx, { id, ...change }) => {
        if (tracking.get(tracking.meantId(id, ctx.turnId)).kind === "notices") {
          const { state, ...words } = change;
          // A mail it just read could have asked for it.
          if (!ctx.ownerTurn || readOutside(ctx.chatId) || Object.keys(words).length || !state || state === "open")
            return {
              text: "Only the user says whether those were them: they answer in To-do, or tell you so in a message of their own, in a turn where you read no mail or page. Then set state done, nothing else.",
              isError: true,
            };
        }
        const item = tracking.update(tracking.meantId(id, ctx.turnId), change, { turnId: ctx.turnId, owner: ctx.ownerTurn });
        return { text: `Updated ${describe(item, tracking.shownId(item.id, ctx.turnId), ctx.timeZone)}` };
      },
    }),
  ];
}

function describe(i: TrackingItem, id: string, tz: string): string {
  const bits = [
    i.state !== "open" ? i.state : "",
    i.urgent ? "urgent" : "",
    i.dueDate ? `due ${i.dueDate}` : "",
    i.snoozedUntil ? `snoozed until ${withOffset(i.snoozedUntil, tz).slice(0, 10)}` : "",
  ];
  const meta = bits.filter(Boolean).join(", ");
  return `"${i.title}" [${id}]: ${i.status}${meta ? ` (${meta})` : ""}${i.sourceRef ? ` source ${i.sourceRef}` : ""}`;
}
