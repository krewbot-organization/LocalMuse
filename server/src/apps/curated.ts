/**
 * Official remote MCP servers offered as ordinary tiles in "Add an app" (design §15, I5): the vendor's own
 * server, streamable HTTP, with OAuth discovery and dynamic client registration checked (2026-11-14). Each
 * ships its logo in the apps (`logo-<id>`). Vendors whose server needs an OAuth app registered in advance
 * (GitHub, Slack, Asana, HubSpot, Box) or keeps an allowlist of clients (Figma, Square) aren't here: those
 * apps come through Composio (I4).
 */
export interface CuratedServer {
  /** Also the logo's asset name, `logo-<id>`. */
  id: string;
  name: string;
  url: string;
  description: string;
  /** Where its items live on the web: a Feed post's link must be on one of these (R5). */
  domains: string[];
  /** Other names people use for it ("Jira"). */
  aliases?: string[];
}

export const CURATED: CuratedServer[] = [
  {
    id: "notion",
    name: "Notion",
    url: "https://mcp.notion.com/mcp",
    description: "Pages, databases and comments",
    domains: ["notion.so", "notion.site"],
  },
  { id: "linear", name: "Linear", url: "https://mcp.linear.app/mcp", description: "Issues, projects and cycles", domains: ["linear.app"] },
  {
    id: "atlassian",
    name: "Jira and Confluence",
    url: "https://mcp.atlassian.com/v2/mcp",
    description: "Atlassian's issues and pages",
    domains: ["atlassian.net", "atlassian.com"],
    aliases: ["Jira", "Confluence", "Atlassian"],
  },
  { id: "sentry", name: "Sentry", url: "https://mcp.sentry.dev/mcp", description: "Errors and performance issues", domains: ["sentry.io"] },
  { id: "stripe", name: "Stripe", url: "https://mcp.stripe.com", description: "Customers, payments and invoices", domains: ["stripe.com"] },
  {
    id: "paypal",
    name: "PayPal",
    url: "https://mcp.paypal.com/mcp",
    description: "Invoices, orders and disputes",
    domains: ["paypal.com"],
  },
  { id: "canva", name: "Canva", url: "https://mcp.canva.com/mcp", description: "Designs and brand assets", domains: ["canva.com"] },
  {
    id: "intercom",
    name: "Intercom",
    url: "https://mcp.intercom.com/mcp",
    description: "Conversations and contacts",
    domains: ["intercom.com"],
  },
  {
    id: "monday",
    name: "monday.com",
    url: "https://mcp.monday.com/mcp",
    description: "Boards, items and updates",
    domains: ["monday.com"],
    aliases: ["monday"],
  },
  {
    id: "zapier",
    name: "Zapier",
    url: "https://mcp.zapier.com/api/v1/connect",
    description: "Actions across thousands of apps",
    domains: ["zapier.com"],
  },
  {
    id: "webflow",
    name: "Webflow",
    url: "https://mcp.webflow.com/mcp",
    description: "Sites, pages and CMS items",
    domains: ["webflow.com"],
  },
  { id: "wix", name: "Wix", url: "https://mcp.wix.com/mcp", description: "Sites, bookings and stores", domains: ["wix.com"] },
  {
    id: "supabase",
    name: "Supabase",
    url: "https://mcp.supabase.com/mcp",
    description: "Databases and projects",
    domains: ["supabase.com"],
  },
  { id: "vercel", name: "Vercel", url: "https://mcp.vercel.com", description: "Projects, deployments and logs", domains: ["vercel.com"] },
  {
    id: "cloudflare",
    name: "Cloudflare",
    url: "https://mcp.cloudflare.com/mcp",
    description: "Workers, DNS and storage",
    domains: ["cloudflare.com"],
  },
];

/** The curated server at this URL, if it's one (trailing slashes ignored). */
export function curatedFor(url: string): CuratedServer | undefined {
  const norm = (u: string) => u.replace(/\/+$/, "").toLowerCase();
  return CURATED.find((c) => norm(c.url) === norm(url));
}
