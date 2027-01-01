import { type AccountsApi, hasCalendar, hasMail } from "../mail/accounts-api.ts";
import { AccountApiError } from "../mail/types.ts";
import type { CalendarEvent } from "../mail/types.ts";
import type { Account, FeedSourceType } from "../protocol/models.ts";
import type { SearchLog } from "../search/search-log.ts";
import type { AppLinkLog } from "./app-links.ts";
import { normalizeUrl } from "../search/web-search.ts";

/** A source the server confirmed exists, with the link and label taken from the source itself. */
export interface CheckedSource {
  sourceType: FeedSourceType;
  sourceRef: string;
  sourceUrl?: string;
  sourceLabel?: string;
  /** Web posts: the search that found the page. */
  searchQuery?: string;
  /** The one name of a mail thread or event, whichever of its ids was given. */
  key?: string;
  /** The event, for one from a calendar account, and that account. */
  event?: CalendarEvent;
  account?: Account;
  /** A mail thread's sender, by address: a name can say anything. */
  address?: string;
}

/** Confirms a Feed post's source is real before it is shown (feed-design.md §5); returns a refusal otherwise. */
export interface FeedSources {
  /** `turnId` is the turn or pass posting: a web page must be one of its own search results. */
  check(sourceRef: string, turnId: string): Promise<CheckedSource | string>;
}

/**
 * Gmail threads and Calendar events, looked up in each connected account; web pages, which must be in
 * the posting pass's own search results (the link and query come from there, never from the model).
 */
export class CheckedFeedSources implements FeedSources {
  constructor(
    private readonly accounts: AccountsApi,
    private readonly api: AccountsApi,
    private readonly searches: SearchLog,
    private readonly appLinks?: AppLinkLog,
    /** The mail and calendar apps on for the Feed (Gmail through Composio…), by name. */
    private readonly mailApps?: () => string[],
  ) {}

  async check(sourceRef: string, turnId: string): Promise<CheckedSource | string> {
    const m = sourceRef.match(/^(gmail|cal|web|app):(.+)$/);
    if (!m) return `source_ref must be app:<url>, gmail:<threadId>, cal:<eventId> or web:<url>, got "${sourceRef}"`;
    const [, kind, id] = m as unknown as [string, string, string];
    if (kind === "web") return this.web(id, turnId);
    if (kind === "app") {
      const app = this.app(id, turnId);
      if (typeof app !== "string") return app;
      // A calendar account's event id is often its address (a URL): posted as app:<it>, it's still that event.
      // Only where calendar accounts are connected (else cal: isn't looked up); one that couldn't look everywhere is told.
      if (!this.accounts.list().some((a) => a.status === "ok" && hasCalendar(a))) return app;
      const event = await this.check(`cal:${id}`, turnId).catch((err) => {
        if (err instanceof AccountApiError && err.status === 504) throw err;
        return undefined;
      });
      if (event && typeof event !== "string") return event;
      return `${app} A calendar event from calendar_list is cal:<its event id, whole>.`;
    }
    const accounts = this.accounts.list().filter((a) => a.status === "ok" && (kind === "gmail" ? hasMail(a) : hasCalendar(a)));
    // A Gmail thread this run read through an app (Composio's Gmail): its own link, built from its id. With only
    // the app connected, "gmail:<id>" was refused as "No mail or calendar account is connected", and the
    // assistant told the user their mail wasn't connected (beta feedback 2026-11-25/26).
    const viaApp = kind === "gmail" ? this.appLinks?.found(turnId, `https://mail.google.com/mail/#all/${id}`) : undefined;
    const fromApp = (link: NonNullable<typeof viaApp>): CheckedSource => ({
      sourceType: "app",
      sourceRef: `app:${link.url}`,
      sourceUrl: link.url,
      sourceLabel: `${link.app} · ${link.host.replace(/^www\./, "")}`,
    });
    if (!accounts.length) {
      if (viaApp) return fromApp(viaApp);
      const apps = this.mailApps?.() ?? [];
      return apps.length
        ? `Mail and calendars here come through ${apps.join(", ")} (an app, not an account), so "${kind}:" ids aren't looked up: post with app:<the item's own link from a read in this run>. A Gmail thread's link is https://mail.google.com/mail/#all/<threadId>, once this run has read it.`
        : "No mail or calendar account or app is connected.";
    }
    let failed: AccountApiError | undefined;
    for (const a of accounts) {
      try {
        if (kind === "gmail") {
          const t = await this.api.threadInfo(a.id, id);
          // A mail thread in an IMAP account (`gmail:` is the name from before Composio): no web page to link to.
          return {
            sourceType: "gmail",
            sourceRef,
            sourceLabel: senderName(t.from),
            key: `gmail:${t.threadId ?? id}`,
            address: addressIn(t.from),
          };
        }
        return eventSource(a, sourceRef, await this.api.getEvent(a.id, id));
      } catch (err) {
        if (!(err instanceof AccountApiError && [400, 404, 504].includes(err.status))) throw err;
        // Not found, but not everywhere was looked: it may be another account's or an app's.
        if (err.status === 504) failed = err;
      }
    }
    if (viaApp) return fromApp(viaApp);
    if (kind === "cal") {
      const found = await this.byShortId(accounts, id);
      if (found) return eventSource(found.account, `cal:${found.event.id}`, found.event);
    }
    if (failed) throw failed;
    return `There's no ${kind === "gmail" ? "mail thread" : "calendar event"} "${id}" in the connected accounts.`;
  }

  /**
   * The event whose address ends in this: a model often gives only the file's name ("ev0122" for …/work/ev0122.ics).
   * Only when a single one of the events around now does.
   */
  private async byShortId(accounts: Account[], id: string): Promise<{ account: Account; event: CalendarEvent } | undefined> {
    const short = lastPart(id);
    if (short.length < 3 || id.replace(/\.ics$/i, "") !== short) return undefined;
    const range = { from: new Date(Date.now() - DAY).toISOString(), to: new Date(Date.now() + 90 * DAY).toISOString(), max: 5000 };
    const found = new Map<string, { account: Account; event: CalendarEvent }>();
    for (const account of accounts) {
      // One that can't be listed may have another that fits.
      const events = await this.api.listEvents(account.id, range).catch(() => undefined);
      if (!events) return undefined;
      // A series is listed once for each of its times.
      for (const event of events) if (lastPart(event.id) === short && !found.has(event.id)) found.set(event.id, { account, event });
    }
    return found.size === 1 ? found.values().next().value : undefined;
  }

  /** An item's own link from one of this run's app reads: the post shows the link's real host. */
  private app(url: string, turnId: string): CheckedSource | string {
    const link = this.appLinks?.found(turnId, url);
    if (!link)
      return "App posts must use an item's own link (its url / html_url / webLink field, or display_url for Gmail and Google Calendar) from an app read in this run; read the item first and use that field as it is.";
    return {
      sourceType: "app",
      sourceRef: `app:${link.url}`,
      sourceUrl: link.url,
      sourceLabel: `${link.app} · ${link.host.replace(/^www\./, "")}`,
    };
  }

  private web(url: string, turnId: string): CheckedSource | string {
    const key = normalizeUrl(/^https?:\/\//i.test(url) ? url : `https://${url}`);
    if (!key) return `"${url}" isn't a web address.`;
    const page = this.searches.found(turnId, key);
    if (!page) return "Web posts must be about a page from your own web search results in this run; search first and use a result's URL.";
    return {
      sourceType: "web",
      sourceRef: `web:${key}`,
      sourceUrl: page.url,
      sourceLabel: new URL(page.url).hostname.replace(/^www\./, ""),
      searchQuery: page.query,
    };
  }
}

const DAY = 86_400_000;
export const lastPart = (id: string) =>
  id
    .replace(/\/+$/, "")
    .split("/")
    .at(-1)!
    .replace(/\.ics$/i, "");

export const eventSource = (account: Account, sourceRef: string, event: CalendarEvent): CheckedSource => ({
  sourceType: "calendar",
  sourceRef,
  ...(event.htmlLink ? { sourceUrl: event.htmlLink } : {}),
  sourceLabel: account.email,
  key: `cal:${event.id}`,
  event,
  account,
});

/** "Anna Rossi <anna@acme.com>" → "anna@acme.com": the last one, since a name can hold another. */
const addressIn = (from: string) => (/<([^<>\s]+@[^<>\s]+)>[^<>]*$/.exec(from)?.[1] ?? /\S+@\S+/.exec(from)?.[0])?.toLowerCase();

/** "Anna Rossi <anna@acme.com>" → "Anna Rossi"; a bare address stays as it is. */
function senderName(from: string): string {
  const name = from
    .replace(/<[^>]*>/, "")
    .replace(/"/g, "")
    .trim();
  return (name || from).slice(0, 100);
}
