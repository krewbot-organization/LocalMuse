import { z } from "zod";
import { keyWord } from "../../search/search-words.ts";
import { defineTool, type McpCallContext, type ToolResult } from "../endpoint.ts";

/** What search_everywhere needs of the endpoint: our own tools, run as this call could run them, asking nothing. */
export interface OwnTools {
  runOwn(ctx: McpCallContext, name: string, args: Record<string, unknown>): Promise<ToolResult | undefined>;
  placeOf(ctx: McpCallContext, name: string): Promise<string | undefined>;
}

/** A source that hasn't answered in this long is named as not searched; the others' results come back. */
export const SOURCE_TIMEOUT_MS = 8_000;
/** Each source's hits: the first few, the rest found by asking that source with its own tool. */
const PER_SOURCE = 5;
/** When nothing in mail or Messages matches: the newest of this many days, which may say it in other words. */
const RECENT_DAYS = 14;
const RECENT = 10;
/** The calendar searched: this long back and ahead of today. */
const PAST_DAYS = 90;
const AHEAD_DAYS = 365;

interface Source {
  label: string;
  tool: string;
  args: (q: string, ctx: McpCallContext) => Record<string, unknown>;
  /** When it found nothing: the newest items instead (mail, Messages), so a different wording isn't missed. */
  recent?: { args: Record<string, unknown>; label: string };
}

/** Words that say which detail of a person is wanted, or ask for it, not who: Contacts looks up the name. */
const DETAIL = new Set(
  (
    "phone phones number numbers mobile cell address addresses email emails mail birthday contact contacts card details " +
    "work home new old current latest whats what where who whose when how does did is are the a an my his her their for " +
    "of to at call text reach find give get tell me please live lives can could would do you have need want show send " +
    "look know i i'm im"
  ).split(" "),
);

/**
 * What Contacts is searched for: the name in the query. Its capitalized words (a full name stays whole, as Contacts
 * matches it), else its key word; detail and question words out, a possessive's 's and punctuation off.
 */
export function contactWord(query: string): string {
  const words = query
    .split(/\s+/)
    .map((w) => w.replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu, "").replace(/['’]s$/i, ""))
    .filter((w) => w && !DETAIL.has(w.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "")));
  const names = words.filter((w) => /^\p{Lu}/u.test(w));
  // A sentence's first word is capitalized anyway: with a lowercase word after it ("Show me Ana's"), it isn't a name.
  const [first, next] = query.trim().split(/\s+/);
  if (names.length > 1 && first?.startsWith(names[0]!) && next && !/^\p{Lu}/u.test(next)) names.shift();
  if (names.length) return names.join(" ");
  return words.length ? keyWord(words.join(" ")) : keyWord(query);
}

const day = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const span = () => ({
  from: `${day(Date.now() - PAST_DAYS * 86_400_000)}T00:00`,
  to: `${day(Date.now() + AHEAD_DAYS * 86_400_000)}T23:59`,
});

/** In the order they're shown. Mac searches match their words as written: they get the query's key word. */
const SOURCES: Source[] = [
  {
    label: "Mail",
    tool: "mail_search",
    args: (q) => ({ query: q, max: PER_SOURCE }),
    recent: {
      args: { query: `in:inbox newer_than:${RECENT_DAYS}d`, max: RECENT },
      label: `the newest inbox mail of the last ${RECENT_DAYS} days`,
    },
  },
  {
    label: "Messages",
    tool: "mac_messages_search",
    args: (q) => ({ query: keyWord(q), limit: PER_SOURCE }),
    recent: { args: { limit: RECENT }, label: "the newest texts" },
  },
  // A detail kept when a newer one was added comes marked (old), so the current number is the one given.
  { label: "Contacts", tool: "mac_contacts_search", args: (q) => ({ query: contactWord(q) }) },
  { label: "Notes", tool: "mac_notes_search", args: (q) => ({ query: keyWord(q) }) },
  { label: "Calendar", tool: "calendar_list", args: (q) => ({ ...span(), query: keyWord(q) }) },
  { label: "Apple Calendar", tool: "mac_calendar_events", args: (q) => ({ ...span(), query: keyWord(q) }) },
  { label: "Memory", tool: "memory_search", args: (q) => ({ query: q, limit: PER_SOURCE }) },
  { label: "Past chats", tool: "search_chats", args: (q) => ({ query: q, limit: PER_SOURCE }) },
];

/** A source's answer that means it found nothing (its own words for it). */
const NONE =
  /^(No matching email|Nothing in the folders searched|No messages found|No contacts match|No notes match|Nothing found|No events|No facts match|No matches)\b/i;

type Outcome = { kind: "found"; text: string } | { kind: "none" } | { kind: "off" } | { kind: "failed"; why: string };

const withTimeout = <T>(p: Promise<T>, ms: number) =>
  Promise.race([p, new Promise<"timeout">((r) => setTimeout(() => r("timeout"), ms).unref?.())]);

/** The first lines of a source's answer, without the Mac's "(Ran on …)" or a search's hints. */
const firstLines = (text: string, n: number) =>
  text
    .split("\n")
    .filter((l) => l.trim() && !/^\(Ran on /.test(l))
    .slice(0, n)
    .join("\n");

/**
 * One search over the person's connected sources (decided 2026-12-22): mail, Messages, Contacts, Notes, calendars, memory and
 * past chats at once, each with its own tool's rules, asking nothing new. When mail or Messages has no match, their
 * newest items come instead. Every answer names its source, and the sources that couldn't be searched, and why.
 */
export function searchEverywhereTools(own: OwnTools, timeoutMs = SOURCE_TIMEOUT_MS) {
  const ask = async (ctx: McpCallContext, tool: string, args: Record<string, unknown>): Promise<Outcome> => {
    const r = await withTimeout(
      own.runOwn(ctx, tool, args).catch((e: unknown): ToolResult => ({ text: e instanceof Error ? e.message : String(e), isError: true })),
      timeoutMs,
    );
    if (r === "timeout") return { kind: "failed", why: `no answer within ${timeoutMs / 1000} s` };
    if (!r) return { kind: "off" };
    if (r.isError) return { kind: "failed", why: firstLines(r.text, 1).replace(/^Error: /, "") };
    if (r.empty || NONE.test(r.text.trim())) return { kind: "none" };
    return { kind: "found", text: firstLines(r.text, PER_SOURCE * 3) };
  };

  return [
    defineTool({
      name: "search_everywhere",
      core: true,
      // Not untrusted itself: each source it read marks the chat as its own tool does (runOwn).
      title: "Search everywhere",
      description: `One search over everything the person connected: mail, Messages, Contacts, Notes, calendars (${PAST_DAYS} days back to a year ahead), memory and past chats, at once. Use it before saying something isn't there, and before assuming a date, amount or plan. Words as for mail_search (each must appear; a OR b); the Mac's apps get its key word (Contacts the person's name). When no mail or text matches, the newest ones come instead, which may say it in other words. Each hit names its source; read more with that source's own tool. It names every source it couldn't search and why: search those another way or ask.`,
      input: { query: z.string().min(1).max(200) },
      readOnly: true,
      handler: async (ctx, { query }) => {
        const started = Date.now();
        const outcomes = await Promise.all(
          SOURCES.map(async (s) => {
            const first = await ask(ctx, s.tool, s.args(query, ctx));
            if (first.kind !== "none" || !s.recent) return { s, first };
            const recent = await ask(ctx, s.tool, s.recent.args);
            return { s, first, recent };
          }),
        );
        const found: string[] = [];
        const none: string[] = [];
        const unsearched: string[] = [];
        const off: string[] = [];
        for (const { s, first, recent } of outcomes) {
          if (first.kind === "found") found.push(`## ${s.label}\n${first.text}`);
          else if (first.kind === "none") {
            none.push(s.label);
            if (recent?.kind === "found") found.push(`## ${s.label}: nothing matched; ${s.recent!.label}\n${recent.text}`);
          } else if (first.kind === "failed") unsearched.push(`${s.label} (${first.why})`);
          else off.push(s.label);
        }
        // Mail and calendars connected as apps (Gmail, Google Calendar, Outlook): searched with their own tools.
        const apps = new Set<string>();
        for (const tool of ["mail_search", "calendar_list"])
          for (const p of (await own.placeOf(ctx, tool))?.split(", ") ?? [])
            if (p.endsWith("(find_tools)")) apps.add(p.replace(/ \(find_tools\)$/, ""));
        if (apps.size) unsearched.push(`${[...apps].join(", ")} (connected apps: search them with their own tools, find_tools)`);
        const lines = [
          ...found,
          ...(none.length ? [`Nothing matched in: ${none.join(", ")}.`] : []),
          ...(unsearched.length ? [`Not searched: ${unsearched.join("; ")}.`] : []),
          ...(off.length ? [`Not connected here: ${off.join(", ")}.`] : []),
          `(${((Date.now() - started) / 1000).toFixed(1)} s)`,
        ];
        // Never `empty`: its "could also be in" would name the places just searched (each is said above).
        return { text: lines.join("\n\n") };
      },
    }),
  ];
}
