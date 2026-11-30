import { logger } from "../core/log.ts";

const log = logger("composio");

/** Composio's API (v3.1: tool calls default to the toolkit's latest version). */
export const COMPOSIO_API = "https://backend.composio.dev/api/v3.1";
/** Where Composio's sign-in page sends the browser back to; the apps hand it to connectors.completeSignIn. */
export const COMPOSIO_CALLBACK = "krewbot://composio/callback";

/** Schemes a person can fill in themselves (our form hands the values to Composio). */
const KEY_SCHEMES = ["API_KEY", "BEARER_TOKEN", "BASIC"] as const;
type KeyScheme = (typeof KEY_SCHEMES)[number];

export interface ComposioToolkit {
  slug: string;
  name: string;
  description: string;
  logo?: string;
  /** How the person connects: Composio's own OAuth app, a key they hold, or nothing. */
  auth: "oauth" | KeyScheme | "none";
}

export interface ComposioField {
  name: string;
  label: string;
  description?: string;
  secret: boolean;
  required: boolean;
}

export interface ComposioTool {
  /** e.g. GMAIL_SEND_EMAIL */
  slug: string;
  name: string;
  description: string;
  inputSchema: object;
  version?: string;
  readOnly: boolean;
  destructive: boolean;
}

export type AccountStatus = "INITIALIZING" | "INITIATED" | "ACTIVE" | "FAILED" | "EXPIRED" | "INACTIVE" | "REVOKED";

export class ComposioError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

/**
 * The user's own Composio project (design §15, I1): apps whose logins and calls go through Composio, with
 * the key the user saved. Accounts belong to one user id per assistant.
 */
export class ComposioClient {
  constructor(
    private readonly key: () => Promise<string | undefined>,
    private readonly base: string = COMPOSIO_API,
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  /** The same client with another key (to check one before keeping it). */
  withKey(key: string): ComposioClient {
    return new ComposioClient(() => Promise.resolve(key), this.base, this.fetchFn);
  }

  async hasKey(): Promise<boolean> {
    return !!(await this.key());
  }

  /** Toolkits a person can connect alone: Composio-managed OAuth, a key they hold, or none needed. */
  async toolkits(search?: string): Promise<ComposioToolkit[]> {
    const q = new URLSearchParams({ limit: "40", ...(search ? { search } : { sort_by: "usage" }) });
    const body = await this.get<{ items?: RawToolkit[] }>(`/toolkits?${q}`);
    return (body.items ?? []).flatMap((t) => toToolkit(t) ?? []);
  }

  async toolkit(slug: string): Promise<{ toolkit: ComposioToolkit; fields: ComposioField[]; version?: string }> {
    const t = await this.get<RawToolkit>(`/toolkits/${encodeURIComponent(slug)}`);
    const toolkit = toToolkit(t);
    if (!toolkit) throw new ComposioError(`${t.name ?? slug} needs an OAuth app registered in Composio first`, 400);
    const detail = t.auth_config_details?.find((d) => d.mode === toolkit.auth);
    const init = detail?.fields?.connected_account_initiation;
    const fields = [
      ...(init?.required ?? []).map((f) => ({ ...f, required: true })),
      ...(init?.optional ?? []).map((f) => ({ ...f, required: false })),
    ]
      .filter((f) => f.user_visible !== false && f.name)
      .map((f) => ({
        name: f.name!,
        label: f.displayName ?? f.name!,
        ...(f.description ? { description: f.description } : {}),
        secret: f.is_secret === true,
        required: f.required,
      }));
    return { toolkit, fields, ...(t.meta?.version ? { version: t.meta.version } : {}) };
  }

  /** The project's auth config for a toolkit: the first there is, else a new one. */
  async authConfig(toolkit: ComposioToolkit): Promise<string> {
    const list = await this.get<{ items?: Array<{ id: string; status?: string }> }>(
      `/auth_configs?toolkit_slug=${encodeURIComponent(toolkit.slug)}&limit=20`,
    );
    const found = list.items?.find((a) => a.status !== "DISABLED");
    if (found) return found.id;
    const auth_config =
      toolkit.auth === "oauth"
        ? { type: "use_composio_managed_auth", name: toolkit.name }
        : { type: "use_custom_auth", authScheme: toolkit.auth === "none" ? "NO_AUTH" : toolkit.auth, name: toolkit.name };
    const made = await this.send<{ auth_config: { id: string } }>("POST", "/auth_configs", {
      toolkit: { slug: toolkit.slug },
      auth_config,
    });
    return made.auth_config.id;
  }

  /** Composio's sign-in page for an OAuth app; the account is ACTIVE once the person finishes. */
  async link(authConfigId: string, userId: string): Promise<{ accountId: string; url: string }> {
    const r = await this.send<{ connected_account_id: string; redirect_url: string }>("POST", "/connected_accounts/link", {
      auth_config_id: authConfigId,
      user_id: userId,
      callback_url: COMPOSIO_CALLBACK,
    });
    return { accountId: r.connected_account_id, url: r.redirect_url };
  }

  /** An account from values the person typed (a key, a token, a login) or none. */
  async connectWith(authConfigId: string, userId: string, scheme: KeyScheme | "none", values: Record<string, string>): Promise<string> {
    const r = await this.send<{ id: string }>("POST", "/connected_accounts", {
      auth_config: { id: authConfigId },
      connection: { user_id: userId, state: { authScheme: scheme === "none" ? "NO_AUTH" : scheme, val: { status: "ACTIVE", ...values } } },
    });
    return r.id;
  }

  async account(id: string): Promise<{ status: AccountStatus; toolkit?: string }> {
    const a = await this.get<{ status: AccountStatus; toolkit?: { slug?: string } }>(`/connected_accounts/${encodeURIComponent(id)}`);
    return { status: a.status, ...(a.toolkit?.slug ? { toolkit: a.toolkit.slug } : {}) };
  }

  /** Revokes the account's tokens at the service, then deletes it (design §15, I1: Disconnect revokes). */
  async disconnect(id: string): Promise<void> {
    await this.send("POST", `/connected_accounts/${encodeURIComponent(id)}/revoke`, {}).catch((err) => {
      // Not every scheme has tokens to revoke (keys); deleting still removes it.
      log.warn("revoke failed", { error: String(err) });
    });
    await this.send("DELETE", `/connected_accounts/${encodeURIComponent(id)}`);
  }

  async tools(toolkit: string): Promise<ComposioTool[]> {
    const out: ComposioTool[] = [];
    let cursor: string | undefined;
    for (let page = 0; page < 10; page++) {
      const q = new URLSearchParams({ toolkit_slug: toolkit, limit: "200", ...(cursor ? { cursor } : {}) });
      const body = await this.get<{ items?: RawTool[]; next_cursor?: string | null }>(`/tools?${q}`);
      for (const t of body.items ?? [])
        if (t.slug && !t.is_deprecated)
          out.push({
            slug: t.slug,
            name: t.name ?? t.slug,
            description: t.description ?? "",
            inputSchema: t.input_parameters ?? { type: "object", properties: {} },
            ...(t.version ? { version: t.version } : {}),
            readOnly: t.tags?.includes("readOnlyHint") ?? false,
            destructive: t.tags?.includes("destructiveHint") ?? false,
          });
      cursor = body.next_cursor ?? undefined;
      if (!cursor) break;
    }
    return out;
  }

  async execute(
    slug: string,
    input: { userId: string; accountId?: string; args: Record<string, unknown>; version?: string },
  ): Promise<{ ok: boolean; data: unknown; error?: string }> {
    const r = await this.send<{ data?: unknown; successful?: boolean; error?: string | null }>(
      "POST",
      `/tools/execute/${encodeURIComponent(slug)}`,
      {
        user_id: input.userId,
        ...(input.accountId ? { connected_account_id: input.accountId } : {}),
        arguments: input.args,
        ...(input.version ? { version: input.version } : {}),
      },
    );
    return { ok: r.successful === true, data: r.data, ...(r.error ? { error: r.error } : {}) };
  }

  private get<T>(path: string): Promise<T> {
    return this.send<T>("GET", path);
  }

  private async send<T>(method: string, path: string, body?: unknown): Promise<T> {
    const key = await this.key();
    if (!key) throw new ComposioError("No Composio key: add it in Settings → Connections → See all → Composio", 401);
    // Reads are retried on 429 and 5xx (honouring Retry-After); writes aren't, as they may have happened.
    const tries = method === "GET" ? 3 : 1;
    for (let attempt = 1; ; attempt++) {
      const res = await this.fetchFn(`${this.base}${path}`, {
        method,
        headers: { "x-api-key": key, accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(method === "GET" ? 10_000 : 30_000),
      });
      const text = await res.text();
      let json: Record<string, unknown> = {};
      try {
        json = text ? (JSON.parse(text) as Record<string, unknown>) : {};
      } catch {
        // An HTML error page from a proxy: keep the status, not a SyntaxError.
      }
      if (res.ok) return json as T;
      if (attempt < tries && (res.status === 429 || res.status >= 500)) {
        const after = Number(res.headers.get("retry-after"));
        await Bun.sleep(Number.isFinite(after) && after > 0 ? Math.min(after * 1000, 10_000) : 500 * 2 ** attempt + Math.random() * 250);
        continue;
      }
      const err = json.error as { message?: string } | undefined;
      const msg =
        res.status === 401 ? "Composio refused the key" : (err?.message ?? (json.message as string | undefined) ?? `HTTP ${res.status}`);
      throw new ComposioError(`Composio: ${msg}`, res.status);
    }
  }
}

/** Whether a Composio error means the person has to sign in to the app again. */
export function needsSignIn(err: unknown): boolean {
  return (
    err instanceof ComposioError &&
    err.status !== 401 &&
    err.status >= 400 &&
    err.status < 500 &&
    /connected account|expired|inactive|revoked|not active|re-?auth|unauthori[sz]ed|invalid_grant/i.test(err.message)
  );
}

interface RawField {
  name?: string;
  displayName?: string;
  description?: string;
  is_secret?: boolean;
  user_visible?: boolean;
}
interface RawToolkit {
  slug: string;
  name?: string;
  no_auth?: boolean;
  auth_schemes?: string[];
  composio_managed_auth_schemes?: string[];
  meta?: { description?: string; logo?: string; version?: string };
  auth_config_details?: Array<{
    mode: string;
    fields?: { connected_account_initiation?: { required?: RawField[]; optional?: RawField[] } };
  }>;
  deprecated?: unknown;
}
interface RawTool {
  slug?: string;
  name?: string;
  description?: string;
  input_parameters?: object;
  version?: string;
  tags?: string[];
  is_deprecated?: boolean;
}

function toToolkit(t: RawToolkit): ComposioToolkit | undefined {
  const managed = (t.composio_managed_auth_schemes ?? []).some((s) => /OAUTH/.test(s));
  const key = KEY_SCHEMES.find((s) => t.auth_schemes?.includes(s));
  const auth = t.no_auth ? "none" : managed ? "oauth" : key;
  if (!auth) return undefined; // only an OAuth app the operator registers: not offered (I1)
  return {
    slug: t.slug,
    name: t.name ?? t.slug,
    description: (t.meta?.description ?? "").slice(0, 200),
    ...(t.meta?.logo ? { logo: t.meta.logo } : {}),
    auth,
  };
}
