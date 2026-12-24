import { z } from "zod";
import type { ChatStore } from "../../chats/chat-store.ts";
import type { Message } from "../../protocol/models.ts";
import { widen } from "../../search/search-words.ts";
import { withOffset } from "../../schedules/recurrence.ts";
import { defineTool } from "../endpoint.ts";
import { listedId } from "../listed-id.ts";

/** Chat search for the agent (design §5): always allowed, in every chat. */
export function chatSearchTools(chats: ChatStore) {
  return [
    defineTool({
      name: "search_chats",
      core: true,
      title: "Search chats",
      description:
        "Full-text search over every past chat (main and side chats). Returns matching messages with their message id; use read_chat to see the conversation around a match.",
      input: {
        query: z.string().min(1).describe("Words to search for (each must appear; a OR b for either)"),
        limit: z.number().int().min(1).max(50).optional(),
      },
      readOnly: true,
      place: () => "search_chats",
      handler: (ctx, { query, limit }) => {
        const hits = chats.search(query, limit ?? 15);
        if (!hits.length) return { text: `No matches.${widen(query)}`, empty: true };
        return {
          text: hits.map((h) => `- [${h.messageId}] ${withOffset(h.createdAt, ctx.timeZone)} in "${h.chatTitle}": ${h.snippet}`).join("\n"),
        };
      },
    }),
    defineTool({
      name: "read_chat",
      core: true,
      title: "Read chat around a message",
      description: "Read the messages around a message id returned by search_chats.",
      input: {
        messageId: listedId().min(1),
        before: z.number().int().min(0).max(30).optional(),
        after: z.number().int().min(0).max(30).optional(),
      },
      readOnly: true,
      handler: (ctx, { messageId, before, after }) => {
        const { chat, messages } = chats.around(messageId, before ?? 5, after ?? 5);
        return { text: `Chat "${chat.title}":\n\n${messages.map((m) => formatMessage(m, ctx.timeZone)).join("\n\n")}` };
      },
    }),
  ];
}

function formatMessage(m: Message, tz: string): string {
  const body = m.parts
    .map((p) =>
      p.type === "text"
        ? p.text
        : p.type === "attachment"
          ? `[attachment: ${p.name}]`
          : p.type === "tool"
            ? `[${p.name}: ${p.summary}]`
            : "",
    )
    .filter(Boolean)
    .join("\n");
  return `[${m.id}] ${m.author} at ${withOffset(m.createdAt, tz)}:\n${body}`;
}
