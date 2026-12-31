import { z } from "zod";
import type { Schedule, ScheduleWhen } from "../../protocol/models.ts";
import type { Schedules } from "../../schedules/schedules.ts";
import { endInstant, withOffset } from "../../schedules/recurrence.ts";
import { defineTool, type ToolResult } from "../endpoint.ts";
import { listedId } from "../listed-id.ts";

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
      'Tasks: true when the user asked to hear only if or when something happens ("tell me only if …", "keep it up to date"). Its runs, the first too, stay quiet when nothing matches; it keeps running after a report, until stopped or past its `until`. Give it a `cron` often enough that the news is still useful (something due today: every hour or two; mail: hourly), every day, not office hours only, unless the user said so. Put in its prompt the user\'s own words for what is worth telling (like "only what I have to act on")',
    ),
  endsWhenFound: z
    .boolean()
    .optional()
    .describe(
      'Watches: true only for a one-time "tell me when X" (X answers, it ships, the site is back): the watch ends once it reports it. Not when more can follow (news, a price, every reply), nor for "keep an eye on it until …", which watches until then. Waiting on several replies: it reports once all have answered, whatever they said',
    ),
  until: z
    .string()
    .max(40)
    .optional()
    .describe(
      "Repeating watches: when it ends by itself, if the user gave an end: a local date (that whole day counts) or date-time in the user's time zone",
    ),
  exact: z.boolean().optional().describe("Tasks: true only if the user set this exact cadence"),
};

/** Whole create_schedule calls, one per kind, for its refusals. */
const WHOLE_CALLS =
  'For example, a task: {"kind":"task","title":"Weekly summary","prompt":"Sum up this week\'s unanswered mail and list what needs a reply.","cron":"0 9 * * 1"}; a watch: the same with "watch":true (and "until" if the user gave an end); a reminder: {"kind":"reminder","title":"Take the bins out","cron":"0 19 * * 2"}, or once with "at":"<local date-time>" in place of "cron".';

/** Schedules and reminders for the agent (design §12): created by asking; the agent confirms in one line. */
/** `untrusted`: whether the chat read something from outside since the person last wrote (Approvals.afterUntrusted). */
export function scheduleTools(schedules: Schedules, untrusted: (chatId: string) => boolean = () => false) {
  // A task the agent made or changed shows whole in this chat, with Delete (#21): `announce`.
  return [
    defineTool({
      name: "create_schedule",
      title: "Create a reminder or scheduled task",
      description:
        "Create a reminder (a notification on the user's devices, also posted in this chat; you don't run) or a scheduled task (at that time its prompt runs as a worker of its own, which doesn't see this chat; its result comes to you here, and the user is alerted), or a watch that tracks something for the user (a price, a parcel, a reply) and tells them when it happens. \"Tell me when X answers\" always makes one: never say you can only check when asked. Give exactly one of `at` or `cron`, and for a task its `prompt`. Times are in the user's time zone. Confirm to the user in one line.",
      input: {
        kind: z.enum(["reminder", "task"]),
        title: z.string().min(1).max(200).describe("Short name shown in notifications and on the Schedules screen"),
        prompt: z
          .string()
          .max(10_000)
          .optional()
          .describe("Tasks need it: a self-contained brief of what to do when it runs (the run doesn't see this chat)"),
        ...timing,
        ...watchInputs,
        brief: z.boolean().optional().describe("Their morning brief (replaces the one they had)"),
      },
      handler: (ctx, args) => {
        // The schema can't say "prompt for tasks" (no provider takes a choice of shapes at the top): the refusal shows
        // a whole call, so the next one has everything.
        if (args.kind === "task" && !args.prompt?.trim()) {
          // With its timing right, its own call as a reminder is whole: a model that keeps leaving the prompt out often
          // meant one, and the person gets it.
          const own = !args.at !== !args.cron && {
            kind: "reminder",
            title: args.title,
            ...(args.at ? { at: args.at } : { cron: args.cron }),
          };
          const remind = own ? `If nothing is to be done but remind them, this call as a reminder: ${JSON.stringify(own)}. ` : "";
          return {
            text: `A task needs \`prompt\`, what to do when it runs${own ? "" : ", and exactly one of `at` or `cron`"}. ${remind}${WHOLE_CALLS}`,
            isError: true,
          };
        }
        const when = pickWhen(args, ctx.timeZone);
        if ("error" in when) return { ...when.error, text: `${when.error.text} ${WHOLE_CALLS}` };
        const often = args.kind === "task" && !args.exact && schedules.tooFrequent(when.when, ctx.timeZone);
        if (often) return { text: often, isError: true };
        const end = pickEnd(args.until, ctx.timeZone);
        if ("error" in end) return end.error;
        const s = schedules.create({
          kind: args.kind,
          title: args.title,
          prompt: args.prompt,
          chatId: ctx.chatId,
          timeZone: ctx.timeZone,
          when: when.when,
          watch: args.watch ?? args.endsWhenFound,
          endsWhenFound: args.endsWhenFound,
          endsAt: end.endsAt ?? undefined,
          untrusted: untrusted(ctx.chatId),
          brief: args.brief,
        });
        schedules.announce(s.id, "created", ctx.chatId);
        // A quiet watch with no end can run for weeks unheard of: the user hears how often, and how to stop it.
        const ongoing = schedules.isWatch(s.id) && !schedules.watchEnds(s.id) && end.endsAt == null && "cron" in when.when;
        const tell = ongoing
          ? "\nTell the user in your reply how often it checks, and that it keeps going until they say stop (or remove it in Schedules)."
          : "";
        const gone = schedules.replacedBrief(s.id);
        const replaced = gone ? `\nIt replaced their earlier brief "${gone}": tell them.` : "";
        return { text: `Created ${describe(s, schedules, ctx.chatId)}${tell}${replaced}` };
      },
    }),
    defineTool({
      name: "list_schedules",
      title: "List schedules",
      description: "List every reminder and scheduled task with its id, timing and next run.",
      input: {},
      readOnly: true,
      handler: (ctx) => {
        const all = schedules.list();
        return { text: all.length ? all.map((s) => `- ${describe(s, schedules, ctx.chatId)}`).join("\n") : "No schedules." };
      },
    }),
    defineTool({
      name: "update_schedule",
      title: "Change a schedule",
      description:
        "Change a reminder or scheduled task: its title, prompt, timing (`at` or `cron`), the dates a recurring one skips (`skip`, alone keeps its timing) whether it's a watch (`watch`) or pause it. New timing uses the user's current time zone.",
      input: {
        id: listedId().min(1),
        title: z.string().min(1).max(200).optional(),
        prompt: z.string().max(10_000).optional(),
        paused: z.boolean().optional(),
        ...timing,
        ...watchInputs,
        until: watchInputs.until.describe(`${watchInputs.until.description}; "" for no end`),
      },
      handler: (ctx, args) => {
        if (args.prompt !== undefined && !args.prompt.trim() && schedules.get(args.id).kind === "task")
          return {
            text: "A task keeps a prompt: give the new one in full, or leave `prompt` out to keep it as it is.",
            isError: true,
          };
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
        const end = pickEnd(args.until, ctx.timeZone);
        if ("error" in end) return end.error;
        const s = schedules.update(
          args.id,
          {
            title: args.title,
            prompt: args.prompt,
            paused: args.paused,
            watch: args.watch ?? (args.endsWhenFound || undefined),
            endsWhenFound: args.endsWhenFound,
            endsAt: end.endsAt,
            ...(when ? { when } : {}),
            ...(timeZone ? { timeZone } : {}),
            untrusted: untrusted(ctx.chatId),
          },
          ctx.chatId,
        );
        // Pausing only makes it do less; anything else is shown.
        if (
          args.title !== undefined ||
          args.prompt !== undefined ||
          when ||
          args.paused === false ||
          args.watch !== undefined ||
          args.endsWhenFound !== undefined ||
          args.until !== undefined
        )
          schedules.announce(s.id, "changed", ctx.chatId);
        return { text: `Updated ${describe(s, schedules, ctx.chatId)}` };
      },
    }),
    defineTool({
      name: "delete_schedule",
      title: "Delete a schedule",
      description: "Delete a reminder or scheduled task by id.",
      input: { id: listedId().min(1) },
      handler: (ctx, { id }) => {
        const s = schedules.get(id);
        // A repeating task's own run doesn't end it on its own reading: the chat decides. A watch
        // that ends once found ends by itself after a "Found: yes" report.
        if (schedules.isOwnRun(id, ctx.chatId) && "cron" in s.when)
          return {
            text: schedules.watchEnds(id)
              ? `Not deleted: this is "${s.title}"'s own run, and the watch ends by itself once this run reports "Found: yes". Finish with Found: yes and what you found (or Found: no if it hasn't happened yet).`
              : `Not deleted: this is "${s.title}"'s own run, and a run doesn't end its own repeating task. If it should end, say so and why in your report, with "Tell the user: yes": the chat decides.`,
          };
        schedules.delete(id, ctx.chatId);
        return { text: `Deleted ${s.kind} "${s.title}".` };
      },
    }),
  ];
}

/** A time copied from another tool has its offset: the local time it is. */
function localOf(time: string, tz: string): string {
  return /T.*(Z|[+-]\d{2}:\d{2})$/.test(time) ? withOffset(time, tz).slice(0, 16) : time;
}

function pickWhen(args: { at?: string; cron?: string; skip?: string[] }, tz: string): { when: ScheduleWhen } | { error: ToolResult } {
  if (!!args.at === !!args.cron) return { error: { text: "Give exactly one of `at` (one time) or `cron` (recurring).", isError: true } };
  if (args.at && args.skip?.length) return { error: { text: "Skip dates are for recurring schedules (`cron`).", isError: true } };
  const at = args.at && localOf(args.at, tz);
  return { when: at ? { at } : { cron: args.cron!, ...(args.skip?.length ? { skip: args.skip } : {}) } };
}

/** `until` as its last instant; "" clears it (null), nothing given leaves it (undefined). */
function pickEnd(until: string | undefined, timeZone: string): { endsAt?: number | null } | { error: ToolResult } {
  if (until === undefined) return {};
  if (!until.trim()) return { endsAt: null };
  try {
    return { endsAt: endInstant(localOf(until.trim(), timeZone), timeZone) };
  } catch {
    return { error: { text: "`until` is a local date like 2026-11-08 or a date-time like 2026-11-08T09:30.", isError: true } };
  }
}

function describe(s: Schedule, schedules: Schedules, chatId: string): string {
  const end = schedules.endsAt(s.id);
  const watch = schedules.isWatch(s.id)
    ? `, watch: tells only when something matches${schedules.watchEnds(s.id) ? ", ends after its report" : end ? "" : ", ongoing"}${end ? `, ends by itself after ${localString(end, s.timeZone)}` : ""}`
    : "";
  const timing =
    "at" in s.when ? `once at ${s.when.at}` : `cron "${s.when.cron}"${s.when.skip?.length ? `, skips ${s.when.skip.join(", ")}` : ""}`;
  const next = s.paused
    ? "paused"
    : s.nextRunAt
      ? end && s.nextRunAt > end
        ? "no more runs before its end"
        : `next ${localString(s.nextRunAt, s.timeZone)}`
      : s.kind === "task"
        ? "queued or running"
        : "done";
  // A quiet run tells the chat's agent nothing: this is where it sees how the task went. The result is
  // the last finished run's; lastRunAt moves when a run starts, so they're named apart.
  const last = s.lastRunAt ? `, last run started ${localString(s.lastRunAt, s.timeZone)}` : "";
  const result = s.lastResult ? `, last result: ${s.lastResult}${s.failures ? ` (${s.failures} failed in a row)` : ""}` : "";
  const brief = schedules.isBriefIn(s.id, chatId) ? ", the user's morning brief" : "";
  return `${s.kind} "${s.title}" [${s.id}]: ${timing} (${s.timeZone}), ${next}${brief}${watch}${last}${result}`;
}

function localString(ms: number, timeZone: string): string {
  return new Date(ms).toLocaleString("en-US", { timeZone, dateStyle: "medium", timeStyle: "short" });
}
