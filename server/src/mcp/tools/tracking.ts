import { z } from "zod";
import type { TrackingItem } from "../../protocol/models.ts";
import type { Tracking } from "../../tracking/tracking.ts";
import { defineTool } from "../endpoint.ts";

/** Tracking for the agent (design §11): open loops that need action from the user or the agent. */
export function trackingTools(tracking: Tracking, onTracked?: (item: TrackingItem) => void) {
  return [
    defineTool({
      name: "track",
      title: "Add to Tracking",
      description:
        "Add an open loop to the user's Tracking list: something that goes wrong if not acted on, something they asked to be reminded about, or an action you propose to do for them. Keep the list short and curated. If an open item already has this source_ref, it is updated instead. Mark urgent only when it needs attention today; urgent items alert the user.",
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
        sourceUrl: z.string().url().optional(),
        sourceLabel: z.string().max(100).optional().describe("Sender, calendar or site"),
        wikiPage: z.string().max(200).optional().describe("A related memory page, e.g. projects/house.md"),
      },
      handler: (ctx, args) => {
        const { item, created } = tracking.track(ctx.chatId, args);
        onTracked?.(item);
        return { text: `${created ? "Tracking" : "Updated"} ${describe(item)}` };
      },
    }),
    defineTool({
      name: "list_tracking",
      title: "List Tracking",
      description: "List the open Tracking items with their ids.",
      input: {},
      readOnly: true,
      handler: () => {
        const items = tracking.openItems();
        return { text: items.length ? items.map((i) => `- ${describe(i)}`).join("\n") : "Tracking is empty." };
      },
    }),
    defineTool({
      name: "update_tracking",
      title: "Update Tracking",
      description:
        "Update a Tracking item's title, status line, due date or urgency, or close it: state 'done' when it's resolved, 'dismissed' when it no longer matters.",
      input: {
        id: z.string().min(1),
        title: z.string().min(1).max(120).optional(),
        status: z.string().min(1).max(200).optional(),
        urgent: z.boolean().optional(),
        dueDate: z.string().nullable().optional().describe("YYYY-MM-DD, or null to clear"),
        state: z.enum(["open", "done", "dismissed"]).optional(),
      },
      handler: (_ctx, { id, ...change }) => ({ text: `Updated ${describe(tracking.update(id, change))}` }),
    }),
  ];
}

function describe(i: TrackingItem): string {
  const bits = [
    i.state !== "open" ? i.state : "",
    i.urgent ? "urgent" : "",
    i.dueDate ? `due ${i.dueDate}` : "",
    i.snoozedUntil ? `snoozed until ${new Date(i.snoozedUntil).toISOString().slice(0, 10)}` : "",
  ];
  const meta = bits.filter(Boolean).join(", ");
  return `"${i.title}" [${i.id}]: ${i.status}${meta ? ` (${meta})` : ""}${i.sourceRef ? ` source ${i.sourceRef}` : ""}`;
}
