import type { Connectors } from "../connectors/connectors.ts";
import type { DirectoryApp } from "../protocol/models.ts";
import { CURATED, curatedFor } from "./curated.ts";
import { BUNDLED_LOGOS, composioLogo, type LogoCache } from "./logos.ts";
import type { McpRegistry } from "./registry.ts";
import type { ComposioClient, ComposioToolkit } from "./composio.ts";
import { logger } from "../core/log.ts";
import { prettyToolkit } from "../connectors/connectors.ts";

const log = logger("directory");

/**
 * Composio toolkits served better elsewhere (I4): by the vendor's own MCP server on the tested list. Gmail,
 * Google Calendar/Drive and Outlook come through Composio (R4).
 */
const SERVED_ELSEWHERE = new Set(
  "notion linear jira confluence sentry stripe paypal canva intercom monday zapier webflow wix supabase vercel cloudflare".split(" "),
);

/**
 * Composio toolkits that run code or drive a browser in someone's cloud (security review 2026-11-15): from
 * there they can reach any app without our approvals, so they aren't offered.
 */
export const CODE_RUNNERS = new Set(
  "composio composio_search codeinterpreter code_interpreter e2b shell bash workbench browser_tool browserbase_tool browserbase hyperbrowser steel anchor_browser".split(
    " ",
  ),
);

/** More apps without a key and before a search: Composio's most-used apps, by toolkit. */
export const POPULAR =
  "gmail googlecalendar googledrive outlook github slack asana hubspot trello figma dropbox box airtable clickup todoist discord zoom calendly shopify".split(
    " ",
  );

/**
 * The most used apps, shown first in Add an app whether they connect directly (a tested server's id) or
 * through Composio (a toolkit): mail, calendar and files, then chat, notes, code and work tracking.
 */
export const MOST_POPULAR = "gmail googlecalendar googledrive slack notion github outlook linear hubspot figma".split(" ");

/**
 * "Add an app" (design §15, I3–I5): the tested MCP servers as tiles and, for a search, the MCP Registry's
 * remote servers, marked untested. Built-in connections are listed by the apps from connections.list,
 * before these.
 */
export class Directory {
  constructor(
    private readonly connectors: Connectors,
    private readonly registry: McpRegistry,
    private readonly logos: LogoCache,
    private readonly composio?: ComposioClient,
  ) {}

  async list(query?: string): Promise<DirectoryApp[]> {
    const urls = new Set(this.connectors.list().map((c) => norm(c.url)));
    const q = query?.trim().toLowerCase() ?? "";
    const tested: DirectoryApp[] = CURATED.filter((c) => !q || `${c.name} ${c.description}`.toLowerCase().includes(q)).map((c) => ({
      id: c.id,
      name: c.name,
      description: c.description,
      kind: "mcp",
      url: c.url,
      logo: c.id,
      tested: true,
      added: urls.has(norm(c.url)),
    }));
    const more = await this.composioApps(q);
    if (!q) return arrange([...tested, ...more], []);
    const found = (await this.registry.search(q)).filter((r) => !curatedFor(r.url));
    const untested = found.map((r): DirectoryApp => {
      const logoKey = r.icon ? this.logos.keyFor(r.icon) : undefined;
      return {
        id: r.id,
        name: r.name,
        description: r.description,
        kind: "mcp",
        url: r.url,
        ...(logoKey ? { logoKey } : {}),
        tested: false,
        added: urls.has(norm(r.url)),
      };
    });
    return arrange([...tested, ...more], untested);
  }

  /**
   * More apps without a key (R2): through the person's own Composio sign-in. Before signing in, Composio's
   * popular apps, each marked as needing the sign-in first; after, a search goes to Composio's search.
   */
  private async connectApps(q: string): Promise<DirectoryApp[]> {
    const signedIn = this.connectors.composioSignedIn();
    const added = new Set(this.connectors.list().flatMap((c) => (c.kind === "composio" ? [c.url] : [])));
    let apps: Array<{ toolkit: string; name: string }>;
    if (q && signedIn) {
      try {
        apps = await this.connectors.searchConnectApps(q);
      } catch (err) {
        log.warn("composio search failed", { error: String(err) });
        return [];
      }
    } else apps = POPULAR.map((t) => ({ toolkit: t, name: prettyToolkit(t) })).filter((a) => !q || a.name.toLowerCase().includes(q));
    apps = apps.filter((a) => !SERVED_ELSEWHERE.has(a.toolkit) && !CODE_RUNNERS.has(a.toolkit));
    return apps.map((a): DirectoryApp => {
      const logoKey = this.logos.keyFor(composioLogo(a.toolkit));
      return {
        id: a.toolkit,
        name: a.name,
        description: `${a.name} via Composio`,
        kind: "composio",
        url: `composio:${a.toolkit}`,
        ...(BUNDLED_LOGOS[a.toolkit] ? { logo: BUNDLED_LOGOS[a.toolkit] } : {}),
        ...(logoKey ? { logoKey } : {}),
        tested: true,
        added: added.has(`composio:${a.toolkit}`),
        ...(signedIn ? {} : { needsComposio: true }),
      };
    });
  }

  /** More apps (I1, I3): the user's Composio project's toolkits, when there's a key; popular ones without a search. */
  private async composioApps(q: string): Promise<DirectoryApp[]> {
    if (!this.composio || !(await this.composio.hasKey())) return this.connectApps(q);
    let toolkits: ComposioToolkit[];
    try {
      toolkits = (await this.composio.toolkits(q || undefined)).filter((t) => !SERVED_ELSEWHERE.has(t.slug) && !CODE_RUNNERS.has(t.slug));
    } catch (err) {
      log.warn("composio directory failed", { error: String(err) });
      return [];
    }
    const added = new Set(this.connectors.list().flatMap((c) => (c.kind === "composio" ? [c.url] : [])));
    return toolkits.map((t): DirectoryApp => {
      const logoKey = t.logo ? this.logos.keyFor(t.logo) : undefined;
      return {
        id: t.slug,
        name: t.name,
        description: t.description,
        kind: "composio",
        url: `composio:${t.slug}`,
        ...(BUNDLED_LOGOS[t.slug] ? { logo: BUNDLED_LOGOS[t.slug] } : {}),
        ...(logoKey ? { logoKey } : {}),
        tested: true,
        added: added.has(`composio:${t.slug}`),
      };
    });
  }
}

const norm = (u: string) => u.replace(/\/+$/, "").toLowerCase();

/**
 * One list (2026-11-15): the most used apps first, in MOST_POPULAR's order and marked popular, then every
 * other app A to Z whichever way it connects; untested search results last.
 */
function arrange(apps: DirectoryApp[], untested: DirectoryApp[]): DirectoryApp[] {
  const rank = (a: DirectoryApp) => MOST_POPULAR.indexOf(a.id);
  const popular = apps.filter((a) => rank(a) >= 0).sort((a, b) => rank(a) - rank(b));
  const rest = apps.filter((a) => rank(a) < 0).sort((a, b) => a.name.localeCompare(b.name));
  return [...popular.map((a) => ({ ...a, popular: true })), ...rest, ...untested];
}
