// Web search on a search page in KrewBot's own browser: the fallback when the free search service (Exa) is used up
// and no Tavily key is set. One page per search, opened, read and closed, as a person would search (no card: it reads
// a public results page, nothing of the person's). DuckDuckGo's page without scripts: it works without signing in,
// rarely shows a challenge, and its terms (duckduckgo.com/terms, /acceptable-use) don't rule out a search a person's
// assistant runs for them; Google, Bing and Mojeek's terms forbid automated searches or scraping (checked 2026-12-22).
import type { SearchResult } from "./web-search.ts";

/** What the person and Settings call it. */
export const BROWSER_SEARCH = "DuckDuckGo, in KrewBot's browser";

/** `page`: the search page (tests point it at a stand-in). */
export function browserSearchUrl(query: string, page = "https://html.duckduckgo.com/html/"): string {
  return `${page}?q=${encodeURIComponent(query)}`;
}

/** The search page asked for a bot check: no browser searches for a while (web-search.ts BOT_CHECK_PAUSE_MS). */
export class BotCheck extends Error {}

/** What a results page gives back: its results, or that it asked for a challenge (a bot check) instead. */
export interface PageResults {
  challenge: boolean;
  results: Array<{ title: string; href: string; snippet: string }>;
}

/** Runs in the page (its isolated world): the results of DuckDuckGo's page without scripts. */
export function readResultsPage(): PageResults {
  const text = (el: Element | null | undefined) => (el?.textContent ?? "").replace(/\s+/g, " ").trim();
  const challenge = !!document.querySelector(".anomaly-modal, #challenge-form, form[action*='anomaly']");
  const results = [...document.querySelectorAll(".result")]
    .filter((r) => !r.classList.contains("result--ad"))
    .map((r) => {
      const a = r.querySelector("a.result__a") as HTMLAnchorElement | null;
      return { title: text(a), href: a?.href ?? "", snippet: text(r.querySelector(".result__snippet")) };
    })
    .filter((r) => r.href);
  return { challenge, results };
}

/** A result's real address: DuckDuckGo links through its own redirect (/l/?uddg=<the address>). */
export function resultUrl(href: string): string | undefined {
  let u: URL;
  try {
    u = new URL(href, "https://duckduckgo.com");
  } catch {
    return undefined;
  }
  const target = u.pathname === "/l/" && u.searchParams.has("uddg") ? u.searchParams.get("uddg") : u.href;
  if (!target) return undefined;
  try {
    const t = new URL(target);
    return t.protocol === "https:" || t.protocol === "http:" ? t.href : undefined;
  } catch {
    return undefined;
  }
}

/** The page's results as search results: real addresses, no ads, no duplicates, at most `max`. */
export function toResults(page: PageResults, max: number): SearchResult[] {
  if (page.challenge) throw new BotCheck("the search page asked for a bot check");
  const seen = new Set<string>();
  const out: SearchResult[] = [];
  for (const r of page.results) {
    const url = resultUrl(r.href);
    if (!url || seen.has(url) || /duckduckgo\.com\/y\.js/.test(url)) continue;
    seen.add(url);
    out.push({ title: r.title || url, url, ...(r.snippet ? { snippet: r.snippet.slice(0, 300) } : {}) });
    if (out.length >= max) break;
  }
  return out;
}
