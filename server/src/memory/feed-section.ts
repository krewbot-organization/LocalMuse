// The Feed section of MEMORY.md (decided 2026-11-30): a heading that names the Feed or interests ("## Feed",
// "## Feed interests", "## My interests") and the lines under it, sub-headings included, up to the next heading of
// the same or a higher level. The daily news searches for these lines; no lines, no news. One reader for the news
// pass and for the memory passes that must keep them.

const HEADING = /^\s*(#+)\s*(?:my\s+|the\s+)?(?:feed|interests?)\b/i;

/** The Feed sections' lines (trimmed, blank lines left out), the heading itself not counted. Empty when there is none. */
export function feedLines(memoryMd: string): string[] {
  const lines = memoryMd.split("\n");
  const found: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const h = HEADING.exec(lines[i]!);
    if (!h) continue;
    const level = h[1]!.length;
    for (i++; i < lines.length; i++) {
      const l = lines[i]!.trim();
      const sub = /^(#+)\s/.exec(l);
      if (sub && sub[1]!.length <= level) {
        i--;
        break;
      }
      if (l) found.push(l);
    }
  }
  return found;
}

/** The Feed's interests for the news pass: its lines without bullets, placeholders like "(none yet)" left out. */
export function feedInterests(memoryMd: string): string[] {
  return feedLines(memoryMd)
    .map((l) => l.replace(/^[-*]\s*/, "").replace(/^#+\s*/, "").trim())
    .filter((s) => s && !/^\(.*\)$/.test(s));
}

/** Every line of the Feed sections before is still in a Feed section after (moved within it or reordered is fine). */
export function keepsFeed(before: string, after: string): boolean {
  const kept = new Set(feedLines(after));
  return feedLines(before).every((l) => kept.has(l));
}
