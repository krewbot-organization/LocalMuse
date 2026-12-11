import { z } from "zod";
import { type IdeaForPass, type Ideas, LIMITS, MAX_ADDED_PER_PASS, MAX_LIVE_PERSONAL, PART_KINDS, PART_LIMITS } from "../../ideas/ideas.ts";
import { localToInstant } from "../../schedules/recurrence.ts";
import { defineTool } from "../endpoint.ts";

/** The ideas pass's own tools (ideas.md): no other session lists or calls them. */
export const IDEA_TOOLS = ["idea_add", "idea_retire", "idea_list"] as const;

/**
 * Ideas for the daily ideas pass (docs/localmuse/ideas.md, alpha). Offered only in that pass (passOnly) and only
 * while the alpha is on (`on`).
 */
export function ideaTools(ideas: Ideas, on: () => boolean) {
  return [
    defineTool({
      name: "idea_add",
      title: "Propose an idea",
      description: [
        "Add a personal idea to the user's Ideas page: something you offer to build or do for them, grounded in something you read (a To-do item, a Feed post, a Space, a memory line).",
        `At most ${MAX_ADDED_PER_PASS} per pass and ${MAX_LIVE_PERSONAL} live at once (retire one that no longer fits first).`,
        "Title and summary are what the user sees, in their language and in the first person (“I can…”, “Give me X, I'll…”). Instructions are for you when they tap Let's do it: write them part by part, naming each part, so a part they untick can be left out; never shown to the user.",
      ].join(" "),
      input: {
        emoji: z.string().min(1).max(16).describe("One emoji"),
        title: z.string().min(1).max(LIMITS.title).describe("First person, e.g. “I can add kickoff times to your Serie A Space”"),
        summary: z.string().min(1).max(LIMITS.summary).describe("One line under the title"),
        howItWorks: z.string().min(1).max(LIMITS.howItWorks).describe("What you'll do, in a few plain sentences"),
        parts: z
          .array(
            z.object({
              kind: z.enum(PART_KINDS),
              title: z.string().min(1).max(PART_LIMITS.title),
              detail: z.string().min(1).max(PART_LIMITS.detail).describe("One line about it"),
            }),
          )
          .min(PART_LIMITS.min)
          .max(PART_LIMITS.max)
          .describe("What it makes or does: a space, schedule, todo, email (a draft), memory note or one-off task"),
        instructions: z.string().min(1).max(LIMITS.instructions).describe("What you do on Let's do it, part by part, self-contained"),
        basis: z
          .string()
          .min(1)
          .max(LIMITS.basis)
          .describe("What it's grounded in (a To-do item, Feed post, Space or memory line); never shown"),
        expiresOn: z
          .string()
          .regex(/^\d{4}-\d{2}-\d{2}$/)
          .optional()
          .describe("YYYY-MM-DD: the last day it's useful (an idea about Thursday's flight: that Thursday); it retires after it"),
      },
      passOnly: true,
      available: on,
      alpha: on,
      handler: (ctx, { expiresOn, ...input }) => {
        const expiresAt = expiresOn ? localToInstant(`${expiresOn}T23:59`, ctx.timeZone) + 60_000 : undefined;
        const r = ideas.add({ ...input, ...(expiresAt !== undefined ? { expiresAt } : {}) }, ctx.turnId);
        if (typeof r === "string") return { text: r, isError: true };
        return { text: `Added ${describe(r)}` };
      },
    }),
    defineTool({
      name: "idea_retire",
      title: "Retire an idea",
      description: "Take a personal idea off the user's Ideas page because it no longer fits (done another way, past, no longer relevant).",
      input: { id: z.string().min(1).max(64) },
      passOnly: true,
      available: on,
      alpha: on,
      handler: (_ctx, { id }) => {
        const r = ideas.retire(id);
        if (typeof r === "string") return { text: r, isError: true };
        return { text: `Retired ${describe(r)}` };
      },
    }),
    defineTool({
      name: "idea_list",
      title: "List ideas",
      description:
        "The live personal ideas, the last ones started, dismissed or retired with the user's feedback, and the catalog ideas the user acted on.",
      input: {},
      readOnly: true,
      passOnly: true,
      available: on,
      alpha: on,
      handler: () => ({ text: ideasText(ideas) }),
    }),
  ];
}

/** What the pass knows of the ideas so far (its prompt and idea_list). */
export function ideasText(ideas: Ideas): string {
  const live = ideas.live();
  const past = ideas.past(30);
  const catalog = ideas.catalogActed();
  return [
    live.length ? `Live ideas (newest first):\n${live.map((i) => `- ${describe(i)}`).join("\n")}` : "No live ideas.",
    past.length ? `Past ideas (most recent first):\n${past.map((i) => `- ${describe(i)}`).join("\n")}` : "No past ideas yet.",
    catalog.length
      ? `Catalog ideas the user acted on:\n${catalog.map((i) => `- ${i.id} “${i.title}”: ${stateOf(i)}`).join("\n")}`
      : "The user hasn't acted on any catalog idea.",
  ].join("\n\n");
}

function stateOf(i: IdeaForPass): string {
  const fb =
    i.feedback === "more"
      ? "the user wants more like this"
      : i.feedback
        ? `not interested: ${i.feedback.replace("_", " ")}`
        : i.state === "dismissed"
          ? "not interested"
          : "";
  return [i.state === "dismissed" ? "" : i.state, fb, i.feedbackText ? `“${i.feedbackText}”` : ""].filter(Boolean).join(", ");
}

function describe(i: IdeaForPass): string {
  const when = new Date(i.createdAt ?? 0).toISOString().slice(0, 10);
  return `${i.id} ${i.emoji} “${i.title}” (${stateOf(i) || i.state}, made ${when}${i.expiresAt ? `, expires ${new Date(i.expiresAt).toISOString().slice(0, 10)}` : ""})${i.basis ? ` — basis: ${i.basis}` : ""}`;
}
