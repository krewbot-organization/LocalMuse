import { z } from "zod";
import type { MailAppSource } from "../../connectors/connectors.ts";
import type { AppMail } from "../../connectors/mail-apps.ts";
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
/** mail_search's answer when no IMAP account is connected but a mail app is (mail-calendar.ts noAccounts). */
const IMAP_ONLY = /^These mail tools cover IMAP accounts only, and none is connected\./;

/** A mail an app found, on one short line; its id to read it with the app's own tool. */
const appLine = (m: AppMail, timeZone: string) => {
  const cut = (t: string, n: number) => {
    const one = t.replace(/\s+/g, " ").trim();
    return one.length > n ? `${one.slice(0, n - 1)}…` : one;
  };
  return `- ${localTime(m.date, timeZone)} from ${cut(m.from, 80)} “${cut(m.subject, 120)}”${m.snippet ? ` — ${cut(m.snippet, 120)}` : ""}${m.id ? ` (id ${cut(m.id, 80)})` : ""}`;
};

/** An app's ISO time in the person's zone, as "2026-12-11 04:00" (the app's own text when it isn't a time). */
function localTime(iso: string, timeZone: string): string {
  const t = Date.parse(iso);
  if (!iso || Number.isNaN(t)) return iso || "no date";
  try {
    const p = Object.fromEntries(
      new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        hourCycle: "h23",
      })
        .formatToParts(t)
        .map((x) => [x.type, x.value]),
    );
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  } catch {
    return iso.slice(0, 16);
  }
}

/**
 * `mailApps`: each account of the connected mail apps (Gmail, Outlook; decided 2026-12-25), searched as a source of its
 * own with the query, and on a miss its newest inbox mail; one that can't be read without asking is named with why.
 */
export function searchEverywhereTools(
  own: OwnTools,
  timeoutMs = SOURCE_TIMEOUT_MS,
  mailApps?: (ctx: McpCallContext) => MailAppSource[] | Promise<MailAppSource[]>,
) {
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

  /** One app account: its search, within the time each source has; on a miss its newest inbox mail. */
  const searchApp = async (a: MailAppSource, query: string, timeZone: string) => {
    if (a.why || !a.search) return { label: a.label, why: a.why ?? "can't be searched here", first: { kind: "off" } as Outcome };
    // The search and the newest share the source's time.
    const until = Date.now() + timeoutMs;
    const read = async (run: () => Promise<AppMail[] | undefined>): Promise<Outcome> => {
      const r = await withTimeout(
        run().catch((e: unknown) => (e instanceof Error ? e : new Error(String(e)))),
        Math.max(0, until - Date.now()),
      );
      if (r === "timeout") return { kind: "failed", why: `no answer within ${timeoutMs / 1000} s` };
      if (r instanceof Error) return { kind: "failed", why: firstLines(r.message, 1) || "it failed" };
      if (!r) return { kind: "failed", why: "its answer couldn't be read" };
      if (!r.length) return { kind: "none" };
      return {
        kind: "found",
        text: r
          .slice(0, PER_SOURCE)
          .map((m) => appLine(m, timeZone))
          .join("\n"),
      };
    };
    const first = await read(() => a.search!(query, PER_SOURCE));
    const recent = first.kind === "none" && a.newest ? await read(() => a.newest!(RECENT_DAYS, PER_SOURCE)) : undefined;
    return { label: a.label, why: undefined, first, recent };
  };

  return [
    defineTool({
      name: "search_everywhere",
      core: true,
      // Not untrusted itself: each source it read marks the chat as its own tool does (runOwn).
      title: "Search everywhere",
      description: `One search over everything the person connected: mail (Gmail and Outlook too), Messages, Contacts, Notes, calendars (${PAST_DAYS} days back to a year ahead), memory and past chats, at once. Use it before saying something isn't there, and before assuming a date, amount or plan. Words as for mail_search (each must appear; a OR b); the Mac's apps get its key word (Contacts the person's name). When no mail or text matches, the newest ones come instead, which may say it in other words. Each hit names its source; read more with that source's own tool. It names every source it couldn't search and why: search those another way or ask.`,
      input: { query: z.string().min(1).max(200) },
      readOnly: true,
      handler: async (ctx, { query }) => {
        const started = Date.now();
        // Not in a run that may call none of the apps (only), nor in a background pass, which holds its app reads to a count.
        const apps = ctx.only || ctx.krewbotTools ? [] : ((await mailApps?.(ctx)) ?? []);
        const appOutcomes = Promise.all(apps.map((a) => searchApp(a, query, ctx.timeZone)));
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
          // No IMAP account, only apps: mail_search's pointer to the apps' own tools, when they were just searched here.
          if (apps.length && s.tool === "mail_search" && first.kind === "found" && IMAP_ONLY.test(first.text)) continue;
          if (first.kind === "found") found.push(`## ${s.label}\n${first.text}`);
          else if (first.kind === "none") {
            none.push(s.label);
            if (recent?.kind === "found") found.push(`## ${s.label}: nothing matched; ${s.recent!.label}\n${recent.text}`);
          } else if (first.kind === "failed") unsearched.push(`${s.label} (${first.why})`);
          else off.push(s.label);
        }
        for (const { label, why, first, recent } of await appOutcomes) {
          if (why) unsearched.push(`${label} (${why})`);
          else if (first.kind === "found") found.push(`## ${label}\n${first.text}`);
          else if (first.kind === "none") {
            none.push(label);
            if (recent?.kind === "found")
              found.push(`## ${label}: nothing matched; the newest inbox mail of the last ${RECENT_DAYS} days\n${recent.text}`);
            else if (recent?.kind === "failed") unsearched.push(`${label}'s newest inbox mail (${recent.why})`);
          } else if (first.kind === "failed") unsearched.push(`${label} (${first.why})`);
        }
        // Mail and calendars connected as apps (Gmail, Google Calendar, Outlook): searched with their own tools. The mail
        // apps searched above leave only their calendars.
        const named = new Set<string>();
        for (const tool of apps.length ? ["calendar_list"] : ["mail_search", "calendar_list"])
          for (const p of (await own.placeOf(ctx, tool))?.split(", ") ?? [])
            if (p.endsWith("(find_tools)")) named.add(p.replace(/ \(find_tools\)$/, ""));
        if (named.size)
          unsearched.push(
            apps.length
              ? `the calendars in ${[...named].join(", ")} (connected apps: search them with their own tools, find_tools)`
              : `${[...named].join(", ")} (connected apps: search them with their own tools, find_tools)`,
          );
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
