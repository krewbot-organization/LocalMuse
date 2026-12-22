import { z } from "zod";
import type { ChatStore } from "../../chats/chat-store.ts";
import type { Follows } from "../../follows/follows.ts";
import { endInstant } from "../../schedules/recurrence.ts";
import { defineTool, type McpCallContext, type SentHook } from "../endpoint.ts";

/** The chat a call acts for: a worker's is its parent's, with the schedule it runs for. */
export function owner(chats: ChatStore, ctx: McpCallContext) {
  const parent = chats.parentOf(ctx.chatId);
  const scheduleId = parent ? chats.worker(ctx.chatId).scheduleId : undefined;
  return { chatId: parent ?? ctx.chatId, asker: chats.askerOf(ctx.chatId), ...(scheduleId ? { scheduleId } : {}) };
}

/** Every mail or text sent for the person opens a follow (workers D63). */
export function followSent(follows: Follows, chats: ChatStore): SentHook {
  return async (ctx, sent) => {
    const o = owner(chats, ctx);
    if (sent.kind === "mail") await follows.openMail({ ...o, ...sent });
    else await follows.openText({ ...o, to: sent.to, chat: sent.chat, about: sent.about, expects: sent.expects });
  };
}

/** follow_up (workers D63): a plan that waits on people, and ending a follow once the plan is settled. */
export function followUpTools(follows: Follows, chats: ChatStore) {
  return [
    defineTool({
      name: "follow_up",
      title: "Follow replies",
      description:
        "Replies to a mail or text you send for the person come back to this chat by themselves. Use this when a plan waits on people you didn't just write to (start: their email addresses or phone numbers, what it's about, until when), to see what this chat follows (list), or to end one once the plan is settled or the person says stop (stop, with its id).",
      input: {
        action: z.enum(["start", "list", "stop"]),
        people: z.array(z.string().min(3).max(200)).max(10).optional().describe("start: email addresses or phone numbers"),
        about: z.string().max(300).optional().describe("start: the plan, in a few words"),
        until: z.string().max(40).optional().describe("start: a local date or date-time it ends at, if there's one"),
        id: z.string().max(64).optional().describe("stop: the follow's id (none: every one of this chat)"),
      },
      handler: async (ctx, { action, people, about, until, id }) => {
        const o = owner(chats, ctx);
        if (action === "list") {
          const open = follows.list(o.chatId);
          if (!open.length) return { text: "This chat follows nothing." };
          return {
            text: open
              .map((f) => `- ${f.id}: “${f.about}”, ${f.kind === "mail" ? "mail" : "texts"} with ${f.people.join(", ") || f.thread}`)
              .join("\n"),
          };
        }
        if (action === "stop") {
          const n = follows.close(o.chatId, id);
          return {
            text: n ? `Stopped following ${n === 1 ? "it" : `${n} conversations`}.` : "Nothing to stop.",
            ...(n ? {} : { isError: true }),
          };
        }
        if (!people?.length || !about) return { text: "To start, give `people` and `about`.", isError: true };
        let untilAt: number | undefined;
        if (until) {
          try {
            untilAt = endInstant(until, ctx.timeZone);
          } catch {
            untilAt = undefined;
          }
          if (untilAt === undefined || untilAt <= Date.now()) return { text: `“${until}” isn't a time ahead.`, isError: true };
        }
        const made = await follows.openPeople({ ...o, people, about, untilAt });
        return {
          text: `Following ${made.map((f) => f.people.join(", ") || f.target).join(", ")} for “${about}” (${made.map((f) => f.id).join(", ")}).`,
        };
      },
    }),
  ];
}
