// The Feed section of MEMORY.md (decided 2026-11-30): the first heading that names the Feed or interests ("## Feed",
// "## Feed interests", "## My interests") and the lines under it, up to the next heading. The daily news searches for
// these lines; no lines, no news. One reader for the news pass and for the memory passes that must keep them.
import { logger } from "../core/log.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";

/** A heading that starts the Feed section. */
export const FEED_HEADING = /^\s*#+\s*(?:my\s+|the\s+)?(?:feed|interests?)\b/i;

/** The Feed section's line numbers (0-based) in the page's lines: the heading's, then its lines' up to the next heading. */
export function feedRange(lines: string[]): { heading: number; end: number } | undefined {
  const heading = lines.findIndex((l) => FEED_HEADING.test(l));
  if (heading < 0) return undefined;
  let end = heading + 1;
  while (end < lines.length && !/^\s*#/.test(lines[end]!)) end++;
  return { heading, end };
}

/** The Feed section's lines (trimmed, blank lines left out), the heading itself not counted. Empty when there is none. */
export function feedLines(memoryMd: string): string[] {
  const lines = memoryMd.split("\n");
  const r = feedRange(lines);
  return r
    ? lines
        .slice(r.heading + 1, r.end)
        .map((l) => l.trim())
        .filter(Boolean)
    : [];
}

/** The Feed's interests for the news pass: its lines without bullets, placeholders like "(none yet)" left out. */
export function feedInterests(memoryMd: string): string[] {
  return feedLines(memoryMd)
    .map((l) => l.replace(/^[-*]\s*/, "").trim())
    .filter((s) => s && !/^\(.*\)$/.test(s));
}

/**
 * What the person wrote there, as it stands, for the news run: nested lines keep their place ("- Skip:" over what to
 * skip), smaller headings inside a section stay, and every section that names the Feed or interests counts.
 */
export function feedText(memoryMd: string): string {
  const out: string[] = [];
  let level = 0;
  for (const line of memoryMd.split("\n")) {
    const at = /^\s*(#+)(?:\s|$)/.exec(line)?.[1]!.length ?? 0;
    if (FEED_HEADING.test(line) && (!level || at <= level)) level = at || 1;
    else {
      if (at && at <= level) level = 0;
      if (level && line.trim()) out.push(line.trimEnd());
    }
  }
  return out.join("\n");
}

/** One thing the person wrote there. */
export interface FeedEntry {
  /** Its line in the page (0-based). */
  line: number;
  /** The line without its bullet. */
  bare: string;
  /** With what it stands under: "crypto" under "- Skip:" is "Skip: crypto". */
  text: string;
  /** Something to look for, not how to write or what to skip. */
  interest: boolean;
}

const HOW = /^(?:tone|style|skip|avoid|language)\b[^:]{0,20}:/i;

/** The same lines as feedText, one by one: what they are, and where they stand. Labels and "(none yet)" aren't entries. */
export function feedEntries(memoryMd: string): FeedEntry[] {
  const out: FeedEntry[] = [];
  let level = 0;
  let under: Array<{ indent: number; label: string }> = [];
  memoryMd.split("\n").forEach((line, i) => {
    const heading = /^\s*(#+)(?:\s+(.*))?$/.exec(line);
    const at = heading ? heading[1]!.length : 0;
    if (FEED_HEADING.test(line) && (!level || at <= level)) {
      level = at || 1;
      under = [];
      return;
    }
    if (at && at <= level) level = 0;
    if (!level || !line.trim()) return;
    if (heading) {
      const label = (heading[2] ?? "").trim();
      under = HOW.test(`${label}:`) ? [{ indent: -1, label }] : [];
      return;
    }
    const indent = line.length - line.trimStart().length;
    const bare = line
      .trim()
      .replace(/^[-*]\s*/, "")
      .trim();
    under = under.filter((u) => u.indent < indent);
    if (!bare || /^\(.*\)$/.test(bare)) return;
    if (bare.endsWith(":")) return void under.push({ indent, label: bare.slice(0, -1) });
    const text = [...under.map((u) => u.label), bare].join(": ");
    out.push({ line: i, bare, text, interest: !HOW.test(text) });
  });
  return out;
}

/** Every line of the Feed section before is still in the Feed section after (reordered is fine). */
export function keepsFeed(before: string, after: string): boolean {
  const kept = new Set(feedLines(after));
  return feedLines(before).every((l) => kept.has(l));
}

/** The pages an early setup wrote the Feed's instructions to: nothing reads them (the Feed reads MEMORY.md only). */
export const OLD_FEED_PAGES = ["feed.md", "pages/feed.md"] as const;
/** The old page's template lines, as it came: not the person's. */
const TEMPLATE = new Set([
  "interests: (add a few)",
  "tone: clear and direct, quick to skim, no clickbait",
  "skip: newsletters, promotions",
]);

/**
 * The person's own entries on an old feed.md: its lines without headings, blanks, a page's summary line, the template
 * and "(…)" placeholders. None at all unless one is an interest: a Tone or Skip line alone starts no news.
 */
export function oldFeedEntries(page: string, path = "feed.md"): string[] {
  const lines = page.split("\n");
  // A page under pages/ starts with its summary ("Feed: … Also: …"), not an entry.
  const first = path.startsWith("pages/") ? lines.findIndex((l) => l.trim() && !/^\s*#/.test(l)) : -1;
  const entries = lines
    .filter((_, i) => i !== first)
    .map((l) => l.replace(/^\s*[-*]\s*/, "").trim())
    .filter((l) => l && !l.startsWith("#") && !TEMPLATE.has(l.toLowerCase().replace(/\s+/g, " ")))
    .map((l) => l.replace(/^interests?:\s*/i, "").trim())
    .filter((l) => l && !/^[^:]{1,30}:\s*\(.*\)$/.test(l) && !/^\(.*\)$/.test(l) && !/^[^:]{1,30}:\s*$/.test(l));
  return entries.some((e) => !/^(tone|skip|style)\s*:/i.test(e)) ? entries : [];
}

/** MEMORY.md with entries added to its Feed section (a "## Feed" heading at the end when there's none); those already there aren't added again. */
export function withFeedEntries(memoryMd: string, entries: string[]): string {
  const have = new Set(feedLines(memoryMd).map((l) => l.replace(/^[-*]\s*/, "")));
  const add = entries.filter((e) => !have.has(e)).map((e) => `- ${e}`);
  if (!add.length) return memoryMd;
  const lines = memoryMd.replace(/\n+$/, "").split("\n");
  const r = feedRange(lines);
  if (!r) return [...lines, "", "## Feed", ...add].join("\n").replace(/^\n+/, "") + "\n";
  let end = r.end;
  while (end > r.heading + 1 && !lines[end - 1]!.trim()) end--;
  return [...lines.slice(0, end), ...add, ...lines.slice(end)].join("\n") + "\n";
}

/** Set once the old feed.md pages were looked at (kv). */
export const OLD_FEED_MOVED = "memory.feedPageMoved";

interface FeedWiki {
  read(name: string): string;
  update(
    change: (read: (name: string) => string) => Record<string, string | null> | undefined,
    message: string,
  ): Promise<string | undefined>;
}

/**
 * Once: the person's entries on an old feed.md (nothing reads it) go into MEMORY.md's Feed section, where the news
 * pass looks. The blank template stays out, and the page itself stays where it is.
 */
export async function moveOldFeedPage(db: Db, wiki: FeedWiki): Promise<number> {
  if (kvGet(db, OLD_FEED_MOVED)) return 0;
  let moved = 0;
  await wiki.update((read) => {
    const entries = OLD_FEED_PAGES.flatMap((p) => oldFeedEntries(read(p), p));
    const memory = read("MEMORY.md");
    const next = withFeedEntries(memory, [...new Set(entries)]);
    moved = feedLines(next).length - feedLines(memory).length;
    return next === memory ? undefined : { "MEMORY.md": next };
  }, "Feed interests from feed.md");
  kvSet(db, OLD_FEED_MOVED, "1");
  if (moved) logger("memory").info("old feed page: entries moved to the Feed section", { entries: moved });
  return moved;
}
