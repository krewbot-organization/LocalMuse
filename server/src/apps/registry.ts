import { logger } from "../core/log.ts";
import { isWebUrl } from "./logos.ts";

const log = logger("mcp-registry");

/** A remote server's URL: https, or http to this machine (a local server, tests). Logos are stricter (isWebUrl). */
function isServerUrl(url: string): boolean {
  return url.startsWith("https://") || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(url);
}

/** The official MCP Registry. */
export const MCP_REGISTRY = "https://registry.modelcontextprotocol.io";
/** Search results are kept this long. */
const CACHE_MS = 10 * 60 * 1000;

/** A remote MCP server found in the registry (untested: design §15, I5). */
export interface RegistryServer {
  /** The registry's name, e.g. io.github.acme/notes. */
  id: string;
  name: string;
  description: string;
  url: string;
  icon?: string;
}

interface Entry {
  server?: {
    name?: string;
    title?: string;
    description?: string;
    icons?: Array<{ src?: string; mimeType?: string }>;
    remotes?: Array<{ type?: string; url?: string; headers?: Array<{ isRequired?: boolean }> }>;
  };
  _meta?: Record<string, { status?: string } | undefined>;
}

/**
 * Searches the official MCP Registry for remote servers that speak streamable HTTP and need nothing but a
 * sign-in (no required headers). Failures read as no results: the tested list still shows.
 */
export class McpRegistry {
  private cache = new Map<string, { at: number; servers: RegistryServer[] }>();

  constructor(
    private readonly base: string = MCP_REGISTRY,
    private readonly fetchFn: typeof fetch = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  async search(query: string): Promise<RegistryServer[]> {
    const q = query.trim().toLowerCase();
    if (q.length < 3) return [];
    const hit = this.cache.get(q);
    if (hit && this.now() - hit.at < CACHE_MS) return hit.servers;
    try {
      const url = `${this.base}/v0.1/servers?search=${encodeURIComponent(q)}&version=latest&limit=50`;
      const res = await this.fetchFn(url, { signal: AbortSignal.timeout(8000), headers: { accept: "application/json" } });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { servers?: Entry[] };
      const servers = (body.servers ?? []).flatMap((e) => toServer(e) ?? []).slice(0, 20);
      // At most 100 searches kept; the oldest goes first.
      if (this.cache.size >= 100) this.cache.delete(this.cache.keys().next().value!);
      this.cache.set(q, { at: this.now(), servers });
      return servers;
    } catch (err) {
      log.warn("search failed", { query: q, error: String(err) });
      return [];
    }
  }
}

function toServer(e: Entry): RegistryServer | undefined {
  const s = e.server;
  if (!s?.name) return undefined;
  const status = e._meta?.["io.modelcontextprotocol.registry/official"]?.status;
  if (status && status !== "active") return undefined;
  const remote = s.remotes?.find(
    (r) => r.type === "streamable-http" && !!r.url && isServerUrl(r.url) && !r.url.includes("{") && !r.headers?.some((h) => h.isRequired),
  );
  if (!remote?.url) return undefined;
  const icon = s.icons?.find((i) => !!i.src && isWebUrl(i.src) && /png|svg/.test(i.mimeType ?? i.src))?.src;
  return {
    id: s.name,
    name: (s.title ?? s.name.split("/").pop() ?? s.name).slice(0, 60),
    description: (s.description ?? "").slice(0, 200),
    url: remote.url,
    ...(icon ? { icon } : {}),
  };
}
