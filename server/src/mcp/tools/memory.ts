import { z } from "zod";
import type { Approvals } from "../../approvals/approvals.ts";
import type { ChatStore } from "../../chats/chat-store.ts";
import type { Fact, Facts } from "../../memory/facts.ts";
import { untilDay } from "../../memory/pass.ts";
import { MEMORY, NOW, SOUL, USER, subjectMatcher, type Wiki } from "../../memory/wiki.ts";
import { withOffset } from "../../schedules/recurrence.ts";
import { withApproval } from "../approval.ts";
import { defineTool } from "../endpoint.ts";
import { widen } from "../../search/search-words.ts";

/** Memory's tools (design §7): search over facts, and forget. */
/** `forgotten`: after a forget, the after-chat pass skips what it hasn't read yet (it could hold the words again). */
export function memoryTools(
  facts: Facts,
  wiki: Wiki,
  chats: ChatStore,
  approvals: Approvals,
  forgotten: (matches: (s: string) => boolean) => void,
) {
  return [
    defineTool({
      name: "memory_search",
      core: true,
      title: "Search memory",
      description:
        "Full-text search over the facts memory keeps, after the index and the pages didn't have it. Each hit shows its page, whether it's still true (active) or was superseded or expired, when, the message it came from (read_chat) and what it replaced. Bullets from before facts were kept aren't here: grep the memory folder.",
      input: {
        query: z.string().min(1).describe("Words to search for (each must appear; a OR b for either)"),
        limit: z.number().int().min(1).max(50).optional(),
      },
      readOnly: true,
      place: () => "memory_search",
      handler: (ctx, { query, limit }) => {
        const hits = facts.search(query, limit ?? 15);
        if (!hits.length) return { text: `No facts match.${widen(query) || " Try other words."} Or the memory folder.`, empty: true };
        return { text: hits.map((f) => describeFact(f, facts, ctx.timeZone)).join("\n") };
      },
    }),
    defineTool({
      name: "memory_forget",
      core: true,
      title: "Forget something",
      description:
        "Forget a subject for good, when the user asks you to (matched as whole words, any case): every memory line and fact that mentions it, its pages, the old versions in the memory's history, and the matching chat messages from search (the chats stay readable). Always needs the user's approval: the first call shows them the plan on a card; after approval, call again with the same subject.",
      input: { subject: z.string().trim().min(3).max(200).describe("The words to forget, as they're written (a name, a place, a topic)") },
      handler: async (ctx, { subject }) => {
        const matches = subjectMatcher(subject);
        if (!matches)
          return { text: `“${subject}” names one of the memory's own files: ask what to forget more precisely.`, isError: true };
        const whole = wiki.pagesAbout(matches);
        const lines = [SOUL, USER, MEMORY, NOW, ...wiki.pagePaths()].flatMap((p) =>
          wiki
            .read(p)
            .split("\n")
            .filter((l) => l.trim() && (whole.includes(p) || matches(l)))
            .map((l) => `${p}: ${l.trim()}`),
        );
        const messages = chats.indexedMatching(matches).length;
        const nFacts = facts.matching(matches, whole);
        if (!lines.length && !nFacts && !messages)
          return {
            text: `Nothing in memory or chat search mentions “${subject}”. Its history may still: say so if the user wants it gone anyway.`,
          };
        const shown = lines.slice(0, 5).map((l) => `• ${l.length > 120 ? `${l.slice(0, 119)}…` : l}`);
        const action = [
          `Forget “${subject}”: ${count(lines.length, "memory line")}, ${count(nFacts, "fact")}, and ${count(messages, "chat message")} from search (the chats stay readable). Old versions in the memory's history are rewritten too. It can't be undone.`,
          ...shown,
          ...(lines.length > shown.length ? [`…and ${lines.length - shown.length} more`] : []),
          `Out of KrewBot's reach: the chats themselves, backups (Time Machine, your server's backups), and anything already sent (mail, telemetry if you turned it on).`,
        ].join("\n");
        return withApproval(
          approvals,
          ctx,
          "memory_forget",
          { subject },
          action,
          async () => {
            const gone = facts.forget(matches, wiki.pagesAbout(matches));
            const clean = await wiki.forget(matches);
            const unindexed = chats.unindex(matches);
            forgotten(matches);
            return {
              text: clean
                ? `Forgotten: ${count(gone, "fact")}, the memory lines and their history, and ${count(unindexed, "chat message")} from search. Confirm it in a few words without naming what was forgotten: a reply that names it puts it back in chat search.`
                : `Removed from the pages and facts, but the memory's history still holds “${subject}” somewhere: tell the user it isn't fully gone.`,
              ...(clean ? {} : { isError: true }),
            };
          },
          { askOnly: true },
        );
      },
    }),
  ];
}

function describeFact(f: Fact, facts: Facts, tz: string): string {
  const day = withOffset(f.at, tz).slice(0, 10);
  const parts = [`- [${f.status}] ${f.text}`, `${f.page}, ${day}`];
  if (f.message_id) parts.push(`from message ${f.message_id}`);
  if (f.valid_until) parts.push(`until ${untilDay(f.valid_until, tz)}`);
  const old = f.replaces ? facts.get(f.replaces) : undefined;
  if (old) parts.push(`replaced “${old.text}”`);
  const next = f.status === "superseded" ? facts.replacedBy(f.id) : undefined;
  if (next) parts.push(`replaced by “${next.text}”`);
  return parts.join(" · ");
}

const count = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;
