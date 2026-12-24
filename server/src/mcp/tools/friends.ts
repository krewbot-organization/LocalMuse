import { z } from "zod";
import type { Feed } from "../../feed/feed.ts";
import type { Friends } from "../../friends/friends.ts";
import { defineTool } from "../endpoint.ts";
import { listedId } from "../listed-id.ts";

/**
 * Talking to friends' assistants (docs/localmuse/friends.md), from the owner's chats: friend_ask only in a
 * turn the owner started (never from a background pass or a system note); friend_suggest only from the
 * check-in, for friends set to "also on its own", and only as a Feed suggestion the owner taps.
 */
export function friendTools(friends: Friends, feed: Feed) {
  const find = (name: string) => {
    try {
      const found = friends.find(name);
      if (found) return found;
      // Say who there is, so the next call can use the right name without a friend_list first.
      const names = friends
        .list()
        .filter((f) => f.status === "friends")
        .map((f) => f.name);
      return `Error: no friend called "${name}". ${names.length ? `The user's friends: ${names.join(", ")}.` : "The user has no friends set up yet: they add one in Friends."}`;
    } catch (err) {
      return `Error: ${err instanceof Error ? err.message : String(err)}`;
    }
  };
  return [
    defineTool({
      name: "friend_list",
      title: "List friends",
      description: "List the user's friends: other people's assistants you can ask things (friend_ask).",
      input: {},
      readOnly: true,
      handler: () => {
        const all = friends.list();
        if (!all.length) return { text: "No friends yet. The user adds one in Friends: make an invite link for them, or open theirs." };
        return {
          text: all
            .map(
              (f) =>
                `- ${f.name} [${f.id}]${f.theirName !== f.name ? ` (calls themselves ${f.theirName})` : ""}: ${f.status === "friends" ? (f.sharing.mode ?? "on-request") : "invite not finished yet"}`,
            )
            .join("\n"),
        };
      },
    }),
    defineTool({
      name: "friend_ask",
      title: "Ask a friend's assistant",
      description: [
        "Find something out from a friend (another person's AI assistant): their availability, a preference, a plan.",
        "A side chat starts: it talks with their assistant using only your request and what the user shares with that friend, then posts the result in this chat.",
        "Put in the request only what the user wants that friend to know. Use it only when the user asks.",
      ].join(" "),
      input: {
        friend: listedId().min(1).max(80).describe("The friend's name or id, as friend_list shows it"),
        request: z.string().min(1).max(4000).describe("What to find out, e.g. 'Is Marco free Thursday evening for dinner?'"),
      },
      handler: (ctx, { friend, request }) => {
        if (!ctx.ownerTurn) return { text: "Error: friends are asked only when the user asks, in a chat.", isError: true };
        const f = find(friend);
        if (typeof f === "string") return { text: f, isError: true };
        try {
          const c = friends.ask(f, request, ctx.chatId);
          return {
            text: `Asking ${f.label}'s assistant now (${c.id}). The answer will be posted in this chat when it comes; you don't need to wait for it. Tell the user you've asked ${f.label}'s assistant (don't call it a side chat).`,
          };
        } catch (err) {
          return { text: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
        }
      },
    }),
    defineTool({
      name: "friend_suggest",
      title: "Suggest asking a friend",
      description:
        "Check-in only: suggest in the Feed that the user ask a friend something (for friends set to 'also on its own'). Nothing is sent: the user taps it, can edit the message, and sends it.",
      input: {
        friend: listedId().min(1).max(80),
        title: z.string().min(1).max(80).describe("e.g. 'Ask Marco about Thursday?'"),
        message: z.string().min(1).max(300).describe("What would be asked"),
      },
      handler: (ctx, { friend, title, message }) => {
        if (!/^check-in /.test(ctx.turnId)) return { text: "Error: only the check-in suggests asking friends.", isError: true };
        const f = find(friend);
        if (typeof f === "string") return { text: f, isError: true };
        if (friends.toFriend(f).sharing.mode !== "also-proactive")
          return { text: `Error: ${f.label} is set to "only when you ask": don't suggest it.`, isError: true };
        const q = new URLSearchParams({ f: f.id, m: message });
        const r = feed.post(
          { title, body: message },
          {
            sourceType: "friend",
            sourceRef: `friend:${f.id}:${Bun.hash(message).toString(36)}`,
            sourceUrl: `krewbot://friend-ask?${q}`,
            sourceLabel: f.label,
          },
          ctx.turnId,
        );
        if (typeof r === "string") return { text: r, isError: true };
        return { text: `Suggested in the Feed: "${title}".` };
      },
    }),
  ];
}
