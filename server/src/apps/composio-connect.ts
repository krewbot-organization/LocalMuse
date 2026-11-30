/**
 * Composio by sign-in (design §15, R2 of the 2026-11-15 review): Composio's hosted MCP server for people
 * (connect.composio.dev), each person signed in to their own Composio account, no key. It offers a few
 * meta-tools; the assistant never sees them. The server uses only these, each for one thing:
 *
 * - COMPOSIO_SEARCH_TOOLS: what find_tools finds in Composio apps (slugs, schemas, which apps are connected)
 * - COMPOSIO_GET_TOOL_SCHEMAS: a tool's input schema by slug
 * - COMPOSIO_MANAGE_CONNECTIONS: a sign-in link for one app (from our card, never by the assistant)
 * - COMPOSIO_MULTI_EXECUTE_TOOL: one action at a time, so Allow / Ask / Deny applies to each
 *
 * Code-running tools (workbench, bash) and anything Composio adds later are never called: they could reach
 * any app without our approvals. Composio's schemas aren't stable (two of its own docs disagree), so every
 * answer is read defensively.
 */

export const COMPOSIO_CONNECT_URL = "https://connect.composio.dev/mcp";

/** The meta-tools the server may call, by exact name. */
export const CONNECT_TOOLS = {
  search: "COMPOSIO_SEARCH_TOOLS",
  schemas: "COMPOSIO_GET_TOOL_SCHEMAS",
  connections: "COMPOSIO_MANAGE_CONNECTIONS",
  execute: "COMPOSIO_MULTI_EXECUTE_TOOL",
} as const;
const ALLOWED = new Set<string>(Object.values(CONNECT_TOOLS));

/** Calls one of Composio's meta-tools on the signed-in connection; returns its text result. */
export type CallMeta = (name: string, args: Record<string, unknown>) => Promise<{ text: string; isError: boolean }>;

export interface ConnectTool {
  /** e.g. GITHUB_CREATE_AN_ISSUE */
  slug: string;
  /** e.g. github */
  toolkit: string;
  description: string;
  inputSchema: object;
}

export interface ConnectStatus {
  toolkit: string;
  connected: boolean;
  /** The active accounts' ids, the default first (Composio names them, e.g. "gmail_red-fox"). */
  accounts: string[];
  /** An account's readable name when Composio gives one (its email address, an alias), by id. */
  labels: Record<string, string>;
}

/**
 * The account to name for each app with more than one active (Composio refuses to run an action then until
 * one is named: "Multiple gmail accounts connected"; 2026-11-15), learned from a search, by toolkit.
 */
export type AccountChoice = Map<string, string | undefined>;

export class ComposioConnect {
  /** Composio's session for this server's searches (it keeps context between them). */
  private session?: string;

  constructor(
    private readonly call: CallMeta,
    private readonly accounts: AccountChoice = new Map(),
  ) {}

  /** Actions in the person's Composio apps that match what the assistant wants to do. */
  async search(query: string): Promise<{ tools: ConnectTool[]; statuses: ConnectStatus[] }> {
    const data = await this.meta(CONNECT_TOOLS.search, {
      queries: [{ use_case: query }],
      ...(this.session ? { session: { id: this.session } } : { session: { generate_id: true } }),
    });
    const sid = str(obj(data.session)?.id);
    if (sid) this.session = sid;
    const schemas = obj(data.tool_schemas) ?? {};
    const slugs = new Set<string>();
    for (const r of arr(data.results)) {
      const o = obj(r);
      for (const s of [...arr(o?.primary_tool_slugs), ...arr(o?.related_tool_slugs)]) if (typeof s === "string") slugs.add(s);
    }
    for (const s of Object.keys(schemas)) slugs.add(s);
    const tools: ConnectTool[] = [];
    const missing: string[] = [];
    for (const slug of [...slugs].filter((x) => /^[A-Z0-9_]{3,100}$/.test(x)).slice(0, 20)) {
      const schema = obj(schemas[slug]);
      const input = obj(schema?.input_schema) ?? obj(schema?.inputSchema) ?? obj(schema?.parameters);
      // Composio sends some tools' schemas only as a pointer (schemaRef): fetched below.
      if (!input) missing.push(slug);
      tools.push({
        slug,
        // Composio says "GMAIL"; our apps are "gmail".
        toolkit: (str(schema?.toolkit) ?? slug.split("_")[0]!).toLowerCase(),
        description: (str(schema?.description) ?? "").slice(0, 1000),
        inputSchema: input ?? { type: "object", properties: {} },
      });
    }
    if (missing.length) {
      const fetched = await this.schemas(missing).catch(() => ({}) as Record<string, object>);
      for (const t of tools) if (fetched[t.slug]) t.inputSchema = fetched[t.slug]!;
    }
    const statuses = arr(data.toolkit_connection_statuses).flatMap((s) => {
      const o = obj(s);
      const toolkit = str(o?.toolkit)?.toLowerCase();
      if (!toolkit) return [];
      const activeRows = arr(o?.accounts)
        .map(obj)
        .filter((a) => (str(a?.status) ?? "").toUpperCase() === "ACTIVE" && str(a?.id))
        .sort((a, b) => Number(b?.is_default === true) - Number(a?.is_default === true));
      const active = activeRows.map((a) => str(a?.id)!);
      const labels: Record<string, string> = {};
      for (const a of activeRows) {
        const label = accountLabel(a!);
        if (label) labels[str(a?.id)!] = label;
      }
      this.accounts.set(toolkit, active.length > 1 ? active[0] : undefined);
      return [{ toolkit, connected: o?.has_active_connection === true || active.length > 0, accounts: active, labels }];
    });
    return { tools, statuses };
  }

  /** Input schemas by slug (for a tool the search named without one). */
  async schemas(slugs: string[]): Promise<Record<string, object>> {
    const data = await this.meta(CONNECT_TOOLS.schemas, { tool_slugs: slugs, ...(this.session ? { session_id: this.session } : {}) });
    const out: Record<string, object> = {};
    for (const [slug, v] of Object.entries(obj(data.tool_schemas) ?? {})) {
      const s = obj(v);
      const input = obj(s?.input_schema) ?? obj(s?.inputSchema) ?? s;
      if (input) out[slug] = input;
    }
    return out;
  }

  /**
   * The app's connection: active, or a sign-in link (Composio's page). Asking again for an app that isn't
   * connected yet gives a new link, so the server asks only when the person taps the card.
   */
  async connect(toolkit: string): Promise<{ active: true } | { active: false; url: string }> {
    const data = await this.meta(CONNECT_TOOLS.connections, { toolkits: [toolkit], ...(this.session ? { session_id: this.session } : {}) });
    const results = obj(data.results) ?? {};
    const mine = obj(results[toolkit]) ?? obj(Object.values(results)[0]);
    const status = (str(mine?.status) ?? "").toLowerCase();
    // Asked about an app that's connected, Composio still starts a new sign-in ("initiated") and lists the
    // active accounts beside it: those count (else each Connect adds another account; 2026-11-15).
    const anyActive = arr(mine?.accounts).some((a) => (str(obj(a)?.status) ?? "").toUpperCase() === "ACTIVE");
    if (status === "active" || mine?.has_active_connection === true || anyActive) return { active: true };
    const url = str(mine?.redirect_url) ?? str(mine?.redirectUrl) ?? findLink(JSON.stringify(data));
    if (!url) throw new Error(`Composio didn't give a sign-in link for ${toolkit}`);
    return { active: false, url };
  }

  /**
   * A sign-in link for another account of an app that's connected already (connectors C1): Composio starts
   * a new sign-in whenever asked, active accounts or not; the new account shows in a search once done.
   */
  async connectAnother(toolkit: string): Promise<string> {
    const data = await this.meta(CONNECT_TOOLS.connections, { toolkits: [toolkit], ...(this.session ? { session_id: this.session } : {}) });
    const results = obj(data.results) ?? {};
    const mine = obj(results[toolkit]) ?? obj(Object.values(results)[0]);
    const url = str(mine?.redirect_url) ?? str(mine?.redirectUrl) ?? findLink(JSON.stringify(data));
    if (!url) throw new Error(`Composio didn't give a sign-in link for another ${toolkit} account`);
    return url;
  }

  /** The app's active accounts now, the default first, with the names Composio gives them. */
  async accountsOf(toolkit: string): Promise<{ ids: string[]; labels: Record<string, string> }> {
    const { statuses } = await this.search(`${toolkit} account`);
    const mine = statuses.find((s) => s.toolkit === toolkit);
    return { ids: mine?.accounts ?? [], labels: mine?.labels ?? {} };
  }

  /** Whether the app's connection is active now (for settling a card after the person signs in). */
  async connected(toolkit: string): Promise<boolean> {
    const { statuses } = await this.search(`${toolkit} account`);
    return statuses.some((s) => s.toolkit === toolkit && s.connected);
  }

  /** Runs one action. Never a batch: each action passes Allow / Ask / Deny on its own. */
  async execute(slug: string, args: Record<string, unknown>, toolkit: string, chosen?: string): Promise<{ ok: boolean; text: string }> {
    // Which account to name: the one asked for (one of several, connectors C2), else learned once per app.
    if (!chosen && !this.accounts.has(toolkit)) {
      const ok = await this.search(`${toolkit} account`).then(
        () => true,
        () => false,
      );
      // Not among the statuses: no account to name (asked again after a failed search).
      if (ok && !this.accounts.has(toolkit)) this.accounts.set(toolkit, undefined);
    }
    const account = chosen ?? this.accounts.get(toolkit);
    const data = await this.meta(CONNECT_TOOLS.execute, {
      tools: [{ tool_slug: slug, arguments: args, ...(account ? { account } : {}) }],
      sync_response_to_workbench: false,
      ...(this.session ? { session_id: this.session } : {}),
    });
    const first = obj(arr(data.results)[0]);
    const error = first?.error;
    if (error) return { ok: false, text: typeof error === "string" ? error : JSON.stringify(error) };
    const response = obj(first?.response);
    // A large result comes back as a sample: a few items, text cut, "...N more items"; the whole is in a
    // file only Composio's code runner reads, which we never call (2026-11-15). Say how to get it whole.
    if (response && response.data === undefined && response.data_preview !== undefined)
      return {
        ok: true,
        text: [
          "Composio sent only a sample of this result (too large to return whole): some items, their text cut.",
          "To get it whole, ask for less in one call: fewer results, or the tool's short form if it has one (e.g. verbose: false, or ids only),",
          "then read single items by their id. Don't tell the user this is everything.",
          JSON.stringify(response),
        ].join(" "),
      };
    return { ok: true, text: JSON.stringify(response ?? first?.data ?? data) };
  }

  private async meta(name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
    if (!ALLOWED.has(name)) throw new Error(`${name} isn't used`);
    const r = await this.call(name, args);
    let parsed: unknown;
    try {
      parsed = JSON.parse(r.text);
    } catch {
      throw new Error(r.isError ? `Composio: ${r.text.slice(0, 300)}` : "Composio answered in a form we don't read");
    }
    const o = obj(parsed) ?? {};
    if (r.isError || o.successful === false || (o.error && !o.data)) {
      // "1 out of 1 tools failed" says little: the reason is on the action's own result.
      const first = obj(arr(obj(o.data)?.results)[0])?.error;
      const why = first === undefined ? "" : `: ${(typeof first === "string" ? first : JSON.stringify(first)).slice(0, 300)}`;
      throw new Error(`Composio: ${str(o.error) ?? str(obj(o.error)?.message) ?? r.text.slice(0, 300)}${why}`);
    }
    return obj(o.data) ?? o;
  }
}

function obj(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : undefined;
}
function arr(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function str(v: unknown): string | undefined {
  return typeof v === "string" && v ? v : undefined;
}
/** An account's readable name, from whichever of Composio's fields has one. */
function accountLabel(a: Record<string, unknown>): string | undefined {
  const data = obj(a.data) ?? obj(a.params) ?? obj(a.user_info);
  const v =
    str(a.email) ??
    str(a.user_email) ??
    str(a.alias) ??
    str(a.display_name) ??
    str(data?.email) ??
    str(data?.user_email) ??
    str(data?.username);
  return v?.slice(0, 80);
}
/** Composio's own sign-in links (its SDK falls back to scanning the output for them too). */
function findLink(text: string): string | undefined {
  return text.match(/https:\/\/(?:connect|backend|app|platform)\.composio\.dev\/[^\s"'\\]+/)?.[0];
}
