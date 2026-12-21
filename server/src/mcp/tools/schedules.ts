import { z } from "zod";
import type { Schedule, ScheduleWhen } from "../../protocol/models.ts";
import type { Schedules } from "../../schedules/schedules.ts";
import { withOffset } from "../../schedules/recurrence.ts";
import { defineTool, type ToolResult } from "../endpoint.ts";

const timing = {
  at: z.string().optional().describe("One time: local date-time in the user's time zone, like 2026-11-08T09:30"),
  cron: z
    .string()
    .optional()
    .describe('Recurring: 5-field cron "minute hour day month weekday" in the user\'s time zone, e.g. "0 9 * * 1-5"'),
  skip: z
    .array(z.string().max(21))
    .max(100)
    .optional()
    .describe(
      "Recurring only: local dates it doesn't run on, each a day (2026-12-24) or an inclusive range (2026-12-21/2027-01-03). Replaces the current list; [] clears it",
    ),
};

const watchInputs = {
  watch: z
    .boolean()
    .optional()
    .describe(
      'Tasks: true when the user asked to hear only if or when something happens ("tell me only if …"). Its runs, the first too, stay quiet when nothing matches; it ends once it reports. Mail: hourly',
    ),
  ongoing: z.boolean().optional().describe('Watches: keep after a report ("tell me whenever …")'),
  exact: z.boolean().optional().describe("Tasks: true only if the user set this exact cadence"),
};

/** Schedules and reminders for the agent (design §12): created by asking; the agent confirms in one line. */
export function scheduleTools(schedules: Schedules) {
  // A task the agent made or changed shows whole in this chat, with Delete (#21): `announce`.
  return [
    defineTool({
      name: "create_schedule",
      title: "Create a reminder or scheduled task",
      description:
        "Create a reminder (a notification on the user's devices, also posted in this chat; you don't run) or a scheduled task (at that time its prompt runs as a worker of its own, which doesn't see this chat; its result comes to you here, and the user is alerted). Give exactly one of `at` or `cron`. Times are in the user's time zone. Confirm to the user in one line.",
      input: {
        kind: z.enum(["reminder", "task"]),
        title: z.string().min(1).max(200).describe("Short name shown in notifications and on the Schedules screen"),
        prompt: z
          .string()
          .max(10_000)
          .optional()
          .describe("For tasks: a self-contained brief of what to do when it runs (the run doesn't see this chat)"),
        ...timing,
        ...watchInputs,
      },
      handler: (ctx, args) => {
        const when = pickWhen(args, ctx.timeZone);
        if ("error" in when) return when.error;
        const often = args.kind === "task" && !args.exact && schedules.tooFrequent(when.when, ctx.timeZone);
        if (often) return { text: often, isError: true };
        const s = schedules.create({
          kind: args.kind,
          title: args.title,
          prompt: args.prompt,
          chatId: ctx.chatId,
          timeZone: ctx.timeZone,
          when: when.when,
          watch: args.watch,
          ongoing: args.ongoing,
        });
        schedules.announce(s.id, "created", ctx.chatId);
        return { text: `Created ${describe(s, schedules)}` };
      },
    }),
    defineTool({
      name: "list_schedules",
      title: "List schedules",
      description: "List every reminder and scheduled task with its id, timing and next run.",
      input: {},
      readOnly: true,
      handler: () => {
        const all = schedules.list();
        return { text: all.length ? all.map((s) => `- ${describe(s, schedules)}`).join("\n") : "No schedules." };
      },
    }),
    defineTool({
      name: "update_schedule",
      title: "Change a schedule",
      description:
        "Change a reminder or scheduled task: its title, prompt, timing (`at` or `cron`), the dates a recurring one skips (`skip`, alone keeps its timing) whether it's a watch (`watch`) or pause it. New timing uses the user's current time zone.",
      input: {
        id: z.string().min(1),
        title: z.string().min(1).max(200).optional(),
        prompt: z.string().max(10_000).optional(),
        paused: z.boolean().optional(),
        ...timing,
        ...watchInputs,
      },
      handler: (ctx, args) => {
        let when: ScheduleWhen | undefined;
        let timeZone: string | undefined;
        if (args.at || args.cron) {
          // New recurring timing keeps the skip dates unless they're given too.
          const kept = schedules.get(args.id).when;
          const picked = pickWhen({ ...args, skip: args.skip ?? (args.cron && "cron" in kept ? kept.skip : undefined) }, ctx.timeZone);
          if ("error" in picked) return picked.error;
          when = picked.when;
          timeZone = ctx.timeZone;
        } else if (args.skip) {
          // Only the skip dates change: the timing and its time zone stay.
          const current = schedules.get(args.id).when;
          if (!("cron" in current)) return { text: "Skip dates are for recurring schedules (`cron`).", isError: true };
          when = { cron: current.cron, ...(args.skip.length ? { skip: args.skip } : {}) };
        }
        // New timing is checked; a schedule's timing kept as it is runs on.
        const often = args.cron && !args.exact && schedules.get(args.id).kind === "task" && schedules.tooFrequent(when!, ctx.timeZone);
        if (often) return { text: often, isError: true };
        const s = schedules.update(args.id, {
          title: args.title,
          prompt: args.prompt,
          paused: args.paused,
          watch: args.watch,
          ongoing: args.ongoing,
          ...(when ? { when } : {}),
          ...(timeZone ? { timeZone } : {}),
        });
        // Pausing only makes it do less; anything else is shown.
        if (
          args.title !== undefined ||
          args.prompt !== undefined ||
          when ||
          args.paused === false ||
          args.watch !== undefined ||
          args.ongoing !== undefined
        )
          schedules.announce(s.id, "changed", ctx.chatId);
        return { text: `Updated ${describe(s, schedules)}` };
      },
    }),
    defineTool({
      name: "delete_schedule",
      title: "Delete a schedule",
      description: "Delete a reminder or scheduled task by id.",
      input: { id: z.string().min(1) },
      handler: (_ctx, { id }) => {
        const s = schedules.get(id);
        schedules.delete(id);
        return { text: `Deleted ${s.kind} "${s.title}".` };
      },
    }),
  ];
}

function pickWhen(args: { at?: string; cron?: string; skip?: string[] }, tz: string): { when: ScheduleWhen } | { error: ToolResult } {
  if (!!args.at === !!args.cron) return { error: { text: "Give exactly one of `at` (one time) or `cron` (recurring).", isError: true } };
  if (args.at && args.skip?.length) return { error: { text: "Skip dates are for recurring schedules (`cron`).", isError: true } };
  // A time copied from another tool has its offset: kept as the local time it is.
  const at = args.at && /T.*(Z|[+-]\d{2}:\d{2})$/.test(args.at) ? withOffset(args.at, tz).slice(0, 16) : args.at;
  return { when: at ? { at } : { cron: args.cron!, ...(args.skip?.length ? { skip: args.skip } : {}) } };
}

function describe(s: Schedule, schedules: Schedules): string {
  const watch = schedules.isWatch(s.id)
    ? `, watch: tells only when something matches${schedules.watchEnds(s.id) ? ", ends after its report" : ", ongoing"}`
    : "";
  const timing =
    "at" in s.when ? `once at ${s.when.at}` : `cron "${s.when.cron}"${s.when.skip?.length ? `, skips ${s.when.skip.join(", ")}` : ""}`;
  const next = s.paused
    ? "paused"
    : s.nextRunAt
      ? `next ${localString(s.nextRunAt, s.timeZone)}`
      : s.kind === "task"
        ? "queued or running"
        : "done";
  // A quiet run tells the chat's agent nothing: this is where it sees how the task went. The result is
  // the last finished run's; lastRunAt moves when a run starts, so they're named apart.
  const last = s.lastRunAt ? `, last run started ${localString(s.lastRunAt, s.timeZone)}` : "";
  const result = s.lastResult ? `, last result: ${s.lastResult}` : "";
  return `${s.kind} "${s.title}" [${s.id}]: ${timing} (${s.timeZone}), ${next}${watch}${last}${result}`;
}

function localString(ms: number, timeZone: string): string {
  return new Date(ms).toLocaleString("en-US", { timeZone, dateStyle: "medium", timeStyle: "short" });
}
