import { normalizeUrl, type SearchResult } from "./web-search.ts";

const DAY = 86_400_000;

export interface FoundPage {
  url: string;
  title: string;
  query: string;
}

interface TurnSearches {
  at: number;
  searches: number;
  /** Set for passes with a search budget (the news pass). */
  limit?: number;
  pages: Map<string, FoundPage>;
}

/**
 * What each turn or pass found with web search, kept in memory for a day. A Feed post about a web page
 * must cite a URL its own pass found (feed-design.md §5); the news pass has a budget of searches.
 */
export class SearchLog {
  private turns = new Map<string, TurnSearches>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Caps the searches one pass may make. */
  setLimit(turnId: string, limit: number): void {
    this.entry(turnId).limit = limit;
  }

  /** Counts a search; returns a refusal when the pass's budget is spent. */
  begin(turnId: string): string | undefined {
    const e = this.entry(turnId);
    if (e.limit !== undefined && e.searches >= e.limit)
      return `That's all the searches for this run (${e.limit}). Post what you found, or nothing.`;
    e.searches++;
    return undefined;
  }

  record(turnId: string, query: string, results: SearchResult[]): void {
    const e = this.entry(turnId);
    for (const r of results) {
      const key = normalizeUrl(r.url);
      if (key && !e.pages.has(key)) e.pages.set(key, { url: r.url, title: r.title, query });
    }
  }

  /** The page this turn found under that normalized key, if any. */
  found(turnId: string, key: string): FoundPage | undefined {
    return this.turns.get(turnId)?.pages.get(key);
  }

  /** Index public result URLs and article names from this turn, never the search query or arbitrary tool output. */
  publicTerms(turnId: string): Set<string> {
    const terms = new Set<string>();
    for (const page of this.turns.get(turnId)?.pages.values() ?? []) {
      const url = new URL(page.url); // record() accepts only normalized HTTP(S) pages
      const host = url.hostname.replace(/^www\./, "");
      terms.add(host);
      terms.add(host.split(".")[0]!);
      // A word in a result title supports article lookup only. Never infer a domain from it.
      for (const word of page.title.match(/[\p{L}\p{N}]+/gu) ?? []) {
        if (/^\p{L}{2,60}$/u.test(word)) terms.add("article:" + word.toLowerCase());
      }
      const article = url.pathname.replace(/\/+$/, "").split("/").pop();
      if (article && /^[\p{L}][\p{L}_,.'-]{0,99}(?:[_-]\d{1,3})?$/u.test(article)) terms.add(article.toLowerCase().replace(/[_-]/g, " "));
    }
    return terms;
  }

  private entry(turnId: string): TurnSearches {
    const now = this.now();
    for (const [id, e] of this.turns) if (e.at < now - DAY) this.turns.delete(id);
    let e = this.turns.get(turnId);
    if (!e) this.turns.set(turnId, (e = { at: now, searches: 0, pages: new Map() }));
    return e;
  }
}
