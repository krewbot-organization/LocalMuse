/**
 * Links a Feed post may point at from an app (R5, reviews 2026-11-15): only an item's own link, as the app
 * reported it in a read the same run made, on that app's own web domains. Links merely mentioned inside an
 * item (a phishing link in an email body) don't count, and neither does anything the run wrote itself.
 */

/** Item fields that hold the item's own web address, in the apps we know. */
const PERMALINK_KEYS = new Set([
  "url",
  "html_url",
  "htmlurl",
  "htmllink",
  "weblink",
  "webviewlink",
  "web_url",
  "weburl",
  "permalink",
  "link",
  "self_url",
  "app_url",
  "browser_url",
  "dashboard_url",
]);
/** Fields whose contents are other people's text: never searched for links. */
const CONTENT_KEYS = /^(body|content|text|snippet|description|html|markdown|payload|parts|notes?|message_text|body_text)$/i;
/** At most this many links kept per run, and runs kept. */
const MAX_LINKS = 500;
const MAX_RUNS = 50;

/**
 * Composio apps whose `display_url` is the item's own page (checked 2026-11-28 in QA: Gmail's is the message,
 * Calendar's the event). Other apps join once theirs are checked: some point it at a home page or a list.
 */
const DISPLAY_URL_TOOLKITS = new Set(["gmail", "googlecalendar"]);

/** Domains of apps that come through Composio (toolkit slug → where its items live). */
const TOOLKIT_DOMAINS: Record<string, string[]> = {
  gmail: ["mail.google.com"],
  googlecalendar: ["calendar.google.com", "www.google.com"],
  googledrive: ["drive.google.com", "docs.google.com"],
  googledocs: ["docs.google.com"],
  googlesheets: ["docs.google.com"],
  outlook: ["outlook.office.com", "outlook.office365.com", "outlook.live.com"],
  github: ["github.com"],
  slack: ["slack.com"],
  asana: ["app.asana.com"],
  hubspot: ["app.hubspot.com"],
  trello: ["trello.com"],
  figma: ["figma.com"],
  dropbox: ["dropbox.com"],
  box: ["app.box.com"],
  airtable: ["airtable.com"],
  clickup: ["app.clickup.com"],
  todoist: ["todoist.com", "app.todoist.com"],
  discord: ["discord.com"],
  zoom: ["zoom.us"],
  calendly: ["calendly.com"],
  shopify: ["myshopify.com", "admin.shopify.com"],
};

export interface AppOfResult {
  slug: string;
  name: string;
  /** Composio toolkit, for its domains and links built from ids (Gmail threads have none). */
  toolkit?: string;
  /** The app's own domains, when known (tested apps). */
  domains?: string[];
  /** The MCP server's address (an untested app's links must be on its registrable domain). */
  url?: string;
}

export interface AppLink {
  url: string;
  app: string;
  host: string;
}

export class AppLinkLog {
  private runs = new Map<string, Map<string, AppLink>>();

  /** A read in this run returned this result: keeps the items' own links on the app's domains. */
  record(runId: string, app: AppOfResult, result: string): void {
    const domains = domainsOf(app);
    if (!domains.length) return;
    let data: unknown;
    try {
      data = JSON.parse(result);
    } catch {
      return; // Prose results have no item fields to trust.
    }
    let links = this.runs.get(runId);
    if (!links) {
      if (this.runs.size >= MAX_RUNS) this.runs.delete(this.runs.keys().next().value!);
      links = new Map();
      this.runs.set(runId, links);
    }
    const keep = (raw: string) => {
      const link = checked(raw, domains);
      if (link && links!.size < MAX_LINKS) links!.set(link.href, { url: link.href, app: app.name, host: link.host });
    };
    walk(data, (key, value, item) => {
      if (typeof value !== "string") return;
      if (PERMALINK_KEYS.has(key.toLowerCase())) keep(value);
      // A bare home page (Gmail's profile read gives https://mail.google.com) is no item's link.
      if (key === "display_url" && DISPLAY_URL_TOOLKITS.has(app.toolkit ?? "") && /^https:\/\/[^/]+\/./.test(value)) keep(value);
      // Gmail returns thread ids, not links: the thread's own address is built from its id.
      if (app.toolkit === "gmail" && /^thread_?id$/i.test(key) && /^[a-zA-Z0-9]+$/.test(value) && item)
        keep(`https://mail.google.com/mail/#all/${value}`);
    });
  }

  /** The link if one of this run's app reads returned it as an item's own. */
  found(runId: string, url: string): AppLink | undefined {
    const href = normalize(url);
    return href ? this.runs.get(runId)?.get(href) : undefined;
  }

  /** The run is over. */
  forget(runId: string): void {
    this.runs.delete(runId);
  }
}

/** Every key/value in the result, skipping other people's text. */
function walk(v: unknown, fn: (key: string, value: unknown, item: boolean) => void, depth = 0): void {
  if (depth > 8 || v === null || typeof v !== "object") return;
  if (Array.isArray(v)) {
    for (const x of v.slice(0, 200)) walk(x, fn, depth + 1);
    return;
  }
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    if (CONTENT_KEYS.test(k)) continue;
    fn(k, x, true);
    walk(x, fn, depth + 1);
  }
}

function domainsOf(app: AppOfResult): string[] {
  if (app.domains?.length) return app.domains;
  if (app.toolkit) return TOOLKIT_DOMAINS[app.toolkit] ?? [];
  if (app.url) {
    try {
      const host = new URL(app.url).hostname.split(".");
      return host.length >= 2 ? [host.slice(-2).join(".")] : [];
    } catch {
      return [];
    }
  }
  return [];
}

function checked(raw: string, domains: string[]): URL | undefined {
  const href = normalize(raw);
  if (!href) return undefined;
  const u = new URL(href);
  const ok = domains.some((d) => u.hostname === d || u.hostname.endsWith(`.${d}`));
  return ok ? u : undefined;
}

function normalize(raw: string): string | undefined {
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "https:" || u.username || u.password) return undefined;
    return u.href;
  } catch {
    return undefined;
  }
}
