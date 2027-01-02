import { serial } from "../core/serial.ts";
import { auth, UnauthorizedError } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Approvals } from "../approvals/approvals.ts";
import { displayFailure, failureDetail, RpcError } from "../core/errors.ts";
import type { EventHub } from "../core/events.ts";
import { newId } from "../core/ids.ts";
import { logger } from "../core/log.ts";
import type { MailBox } from "../mail/boxes.ts";
import type { Db } from "../db/database.ts";
import type { SettingsData, SettingsFile } from "../settings/settings-file.ts";
import type { SettingsChange } from "../settings/agent-settings.ts";
import { withApproval } from "../mcp/approval.ts";
import { fitResult } from "../mcp/fit-result.ts";
import type { ExternalToolSource, McpCallContext, ToolResult } from "../mcp/endpoint.ts";
import type { Read } from "../runtime/training.ts";
import { classify, exposesCode, involvesOthers, isCodeHost, reachesPeople, runsByDefault } from "../apps/classify.ts";
import { appTools } from "../permissions/kinds.ts";
import { describeCall } from "../apps/describe-call.ts";
import { CURATED, curatedFor } from "../apps/curated.ts";
import { CODE_RUNNERS, MOST_POPULAR, POPULAR } from "../apps/directory.ts";
import type { Connector, ConnectorTool, PermissionValue } from "../protocol/models.ts";
import type { SecretStore } from "../secrets/secret-store.ts";
import { mayTakeAddress } from "./address-fields.ts";
import { ConnectorAuth } from "./connector-auth.ts";
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
import type { JsonSchemaType, JsonSchemaValidator, jsonSchemaValidator } from "@modelcontextprotocol/sdk/validation";
import { asData, CALENDAR_READS, type AppCalendarRead } from "./calendar-events.ts";
import { gmailBox } from "./gmail-threads.ts";
import {
  appFileOf,
  fetchCapped,
  notTheFile,
  type AppMail,
  MAIL_ATTACHMENTS,
  MAIL_SEARCHES,
  mailText,
  resultData,
  toolOf,
} from "./mail-apps.ts";
import { COMPOSIO_CALLBACK, ComposioError, needsSignIn, type ComposioClient, type ComposioField } from "../apps/composio.ts";
import { BUNDLED_LOGOS, composioLogo, type LogoCache } from "../apps/logos.ts";
import type { AppOfResult } from "../feed/app-links.ts";
import { VERSION } from "../core/version.ts";
import { sensitiveKinds } from "../telemetry/mask.ts";
import { MAC_MCP_TOOL, type MacBridge } from "../mac/mac-bridge.ts";
import { COMPOSIO_CONNECT_URL, ComposioConnect, type AccountChoice } from "../apps/composio-connect.ts";

/** Apps through the user's own Composio project (design §15). */
export interface ComposioApps {
  client: ComposioClient;
  /** This assistant's user id in the Composio project. */
  userId: () => string;
  logos: LogoCache;
  /** Composio's MCP server for the sign-in path (tests point it at a fake). */
  connectUrl?: string;
}

const log = logger("connectors");

/** A connected mail app's account, for saving its attachments as files: how, or why not. */
export interface MailAppFiles {
  label: string;
  /** Why its files can't be saved here. */
  why?: string;
  /** One attachment's bytes (at most `most`), or why there are none. */
  download?: (messageId: string, attachmentId: string, name: string, most: number) => Promise<{ data: Buffer } | { problem: string }>;
}

/** A connected mail app's account as search_everywhere searches it (Connectors.mailAppSources). */
export interface MailAppSource {
  label: string;
  /** Why it can't be searched here; the person isn't asked. */
  why?: string;
  search?: (query: string, max: number) => Promise<AppMail[] | undefined>;
  newest?: (days: number, max: number) => Promise<AppMail[] | undefined>;
  /** Its sent mail and whole threads, read by the server: Gmail only, where both actions run without asking. */
  box?: MailBox;
  /** One mail's whole text, where the app has an action for it that runs without asking. */
  readText?: (messageId: string) => Promise<string>;
}

/**
 * Output schemas the SDK checks tool results against, except one it can't compile: that tool's results go
 * unchecked instead of the whole connector failing (PayPal's MCP, 2026-11-26: a `pattern` invalid in Unicode
 * mode, "Invalid regular expression", so no PayPal tool could be listed).
 */
export const lenientSchemas: jsonSchemaValidator = {
  getValidator<T>(schema: JsonSchemaType): JsonSchemaValidator<T> {
    try {
      return strictSchemas.getValidator<T>(schema);
    } catch (err) {
      log.warn("a tool's output schema doesn't compile; its results go unchecked", { error: String(err) });
      return (input) => ({ valid: true, data: input as T, errorMessage: undefined });
    }
  },
};
const strictSchemas = new AjvJsonSchemaValidator();
/** Composio toolkits read at every check-in (the others only in the morning pass). */
const MAIL_OR_CALENDAR = new Set(["gmail", "googlecalendar", "outlook"]);
/** Actions of those apps that send or add what they're given. */
const ONLY_ADDS = /^(?!create_.*(reply|forward))(send|reply|create|quick_add|upload|add|append|insert)(_|$)/;
/** What an app's reads hold that a provider which may train on it gets only after a yes (runtime/training.ts). */
const READS: Record<string, readonly Read[]> = {
  gmail: ["mail"],
  outlook: ["mail", "calendar"],
  googlecalendar: ["calendar"],
  googledrive: ["drive"],
  googledocs: ["drive"],
  googlesheets: ["drive"],
  googleslides: ["drive"],
};
/**
 * The one read per mail or calendar app that says whether anything changed since a time. Composio's
 * own action names; an app without one here, or an answer we can't read, counts as "might have changed".
 */
const CHANGE_PROBES: Record<string, (since: number) => { slug: string; args: Record<string, unknown> }> = {
  gmail: (since) => ({
    slug: "GMAIL_FETCH_EMAILS",
    args: { query: `in:inbox after:${Math.floor(since / 1000)}`, max_results: 1, include_payload: false },
  }),
  googlecalendar: (since) => ({
    slug: "GOOGLECALENDAR_EVENTS_LIST",
    args: { calendarId: "primary", updatedMin: new Date(since).toISOString(), maxResults: 1, showDeleted: true, singleEvents: true },
  }),
};

/** Whether a list result has any items: true, false (every list empty), or "unknown" (no list found). */
function anyItems(text: string): boolean | "unknown" {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return "unknown";
  }
  let sawList = false;
  const walk = (v: unknown, depth: number): boolean => {
    if (depth > 4 || !v || typeof v !== "object") return false;
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (Array.isArray(x) && /^(messages|items|events|value|emails|threads)$/i.test(k)) {
        sawList = true;
        if (x.length) return true;
      } else if (walk(x, depth + 1)) return true;
    }
    return false;
  };
  if (walk(data, 0)) return true;
  return sawList ? false : "unknown";
}
const COMPOSIO_MISSING = "Composio isn't set up: add it again in Settings → Connections";
/** At most this much of one app result in a background check-in. */
const BACKGROUND_OUTPUT = 8_000;
/** How long one call to an app may take. */
const CALL_TIMEOUT_MS = 20_000;
/** A call of an MCP server on a Mac: its program may have to start first, or ask macOS for something. */
const MAC_MCP_TIMEOUT_MS = 110_000;
/** After this many failures in a row an app isn't called for BREAK_MS (a hung server can't stall every pass). */
const FAILURES_TO_BREAK = 3;
const BREAK_MS = 60_000;

/** One live MCP client per connector, reused across calls (reviews 2026-11-15). */
interface Pooled {
  client: Client;
  provider: ConnectorAuth;
  ready: Promise<void>;
}

interface Row {
  id: string;
  slug: string;
  name: string;
  url: string;
  enabled: number;
  status: Connector["status"];
  error: string | null;
  created_at: number;
  updated_at: number;
  /** mac: a program on a person's Mac, called over that Mac's socket; its url is the Mac's name. */
  kind: "mcp" | "composio" | "composio_hub" | "mac";
  /** kind mac: whose Mac ("" is the owner's) and which. */
  mac_account: string | null;
  mac_device: string | null;
  /** composio apps: "connect" when they come through the person's Composio sign-in, not a key. */
  via: string | null;
  toolkit: string | null;
  account_id: string | null;
  logo_url: string | null;
  /** Another account of an app: the app's own row. */
  parent_id: string | null;
  account_label: string | null;
}

interface ToolRow {
  connector_id: string;
  name: string;
  title: string | null;
  description: string;
  input_schema: string;
  read_only: number;
  allowed: number | null;
  remote_name: string | null;
  version: string | null;
  destructive: number;
}

/** What the user has to do after adding or signing in: nothing, or open this sign-in page. */
export interface SignInResult {
  connector: Connector;
  authUrl?: string;
}

/**
 * Connectors (design §15, decisions of 2026-11-07): remote MCP servers whose tools the agent uses through
 * our endpoint, as `<connector>__<tool>`. Sign-in is the MCP authorization flow; the tokens stay with the
 * server (in the secret store). Reads and ordinary changes run; consequential actions (deleting, sending,
 * posting, sharing, paying, deploying) ask, unless the user's Allow / Ask / Deny says otherwise.
 */
export class Connectors {
  private toolListeners: Array<() => void> = [];
  /** Composio apps' account to name, learned from searches (see AccountChoice); forgotten on any connect. */
  private connectAccounts: AccountChoice = new Map();
  private readListeners: Array<(runId: string, app: AppOfResult, text: string) => void> = [];
  private hubListeners: Array<() => void> = [];
  private connectedListeners: Array<(c: Connector) => void> = [];
  private passes = new Map<string, { morning: boolean; max: number; calls: number }>();
  private clients = new Map<string, Pooled>();
  /** Apps that failed in a row: not called again until `until`. */
  private broken = new Map<string, { failures: number; until: number }>();
  /**
   * Where a result too long for one reply is kept in full (the workspace's .tool-results), so the agent can search
   * it with its file tools instead of losing what comes after the cut (a Gmail message's links, 2026-12-02).
   */
  resultsDir?: string;
  /** Where the MCP servers on people's Macs run, and whose turn a chat's is (each is only its person's). */
  private macs?: { bridge: MacBridge; askerOf: (chatId: string) => string };

  /** How a mail app's attachment is fetched from the link Composio gives (tests replace it). */
  fetchFile: typeof fetch = fetch;

  constructor(
    private readonly db: Db,
    private readonly secrets: SecretStore,
    private readonly events: EventHub,
    private readonly approvals: Approvals,
    private readonly now: () => number = Date.now,
    /** Where on/off and Allow / Ask / Deny are kept (settings.json, by slug); the enabled column follows it. */
    private readonly settings: SettingsFile,
    private readonly composio?: ComposioApps,
  ) {
    // Servers from before: connectors turned off in the database move into the file once.
    if (settings.value.connectors === undefined) {
      const off = (this.db.query("SELECT slug FROM connectors WHERE enabled = 0").all() as Array<{ slug: string }>).map((r) => r.slug);
      if (off.length) settings.update((d) => void (d.connectors = { disabled: off }));
    }
    // Tools switched to Allowed before Allow / Ask / Deny lived in the file move there once.
    const chosen = this.db
      .query(
        "SELECT c.slug, t.name, t.allowed FROM connector_tools t JOIN connectors c ON c.id = t.connector_id WHERE t.allowed IS NOT NULL",
      )
      .all() as Array<{ slug: string; name: string; allowed: number }>;
    if (chosen.length) {
      settings.update((d) => {
        const all = { ...d.connectors?.permissions };
        for (const r of chosen) all[r.slug] = { [r.name]: r.allowed ? "allow" : "ask", ...all[r.slug] };
        d.connectors = { ...d.connectors, permissions: all };
      });
      this.db.query("UPDATE connector_tools SET allowed = NULL").run();
    }
    this.applyDisabled();
    // An app action's card (decisions 1-4 of 2026-11-15): Always sets that one tool to Allow here, and the
    // tools set to Allow are in Privacy & Security's "Set to Always by you", where Back to Ask resets them.
    appTools.describe = (scope) => this.describeTool(scope);
    for (const kind of ["app-action", "app-message"] as const) {
      approvals.levels.set(kind, (scope) => this.setToolLevel(scope, "allow"));
      approvals.ownAlways.set(kind, {
        list: () => this.alwaysTools().filter((t) => (t.message ? "app-message" : "app-action") === kind),
        back: (scope) => this.setToolLevel(scope, null),
      });
    }
    settings.onChange((next, prev) => {
      if (JSON.stringify(next.connectors?.permissions ?? {}) !== JSON.stringify(prev.connectors?.permissions ?? {}))
        approvals.refreshAlways();
      if (JSON.stringify(next.connectors?.disabled ?? []) !== JSON.stringify(prev.connectors?.disabled ?? [])) this.applyDisabled();
      // Only the connectors whose choices changed are re-sent (all of them when askEveryChange flips).
      const every = (next.apps?.askEveryChange ?? false) !== (prev.apps?.askEveryChange ?? false);
      const was = prev.connectors?.permissions ?? {};
      const now = next.connectors?.permissions ?? {};
      const changed = new Set(
        [...Object.keys(was), ...Object.keys(now)].filter((slug) => JSON.stringify(was[slug]) !== JSON.stringify(now[slug])),
      );
      if (every || changed.size)
        for (const r of this.db.query("SELECT id, slug FROM connectors").all() as Array<{ id: string; slug: string }>)
          if (every || changed.has(r.slug)) this.publish(r.id);
    });
  }

  /** "<slug>/<tool>" set to Allow or back to its default (null), by the card's Always or Back to Ask. */
  private setToolLevel(scope: string, value: "allow" | null): void {
    const [slug, tool] = scope.split("/") as [string, string];
    this.settings.update((d) => {
      const all = { ...d.connectors?.permissions };
      const mine = { ...all[slug] };
      if (value === null) delete mine[tool];
      else mine[tool] = value;
      if (Object.keys(mine).length) all[slug] = mine;
      else delete all[slug];
      d.connectors = { ...d.connectors, permissions: all };
    });
  }

  /** "GitHub: Create an issue", for a card or Settings. */
  private describeTool(scope: string): string | undefined {
    const [slug, tool] = scope.split("/");
    const row = this.db
      .query(
        "SELECT c.name AS app, t.title FROM connectors c LEFT JOIN connector_tools t ON t.connector_id = c.id AND t.name = ? WHERE c.slug = ?",
      )
      .get(tool ?? "", slug ?? "") as { app: string; title: string | null } | null;
    // GMAIL_SEND_EMAIL without its title: "Send email".
    const plain = (tool ?? "")
      .replace(/^[A-Z0-9]+_/, "")
      .replace(/_/g, " ")
      .toLowerCase();
    return row ? `${row.app}: ${row.title ?? plain.charAt(0).toUpperCase() + plain.slice(1)}` : undefined;
  }

  /** The app tools the user set to Allow (one by one, not a whole app): the "Set to Always by you" rows. */
  private alwaysTools(): Array<{ scope: string; createdAt: number; message: boolean }> {
    const slugs = new Set((this.db.query("SELECT slug FROM connectors").all() as Array<{ slug: string }>).map((r) => r.slug));
    return Object.entries(this.settings.value.connectors?.permissions ?? {}).flatMap(([slug, tools]) =>
      slugs.has(slug)
        ? Object.entries(tools ?? {}).flatMap(([tool, v]) =>
            tool !== "*" && v === "allow" ? [{ scope: `${slug}/${tool}`, createdAt: 0, message: reachesPeople(tool) }] : [],
          )
        : [],
    );
  }

  /** What a tool does without asking: the user's choice for it, else for its connection, else by its kind. */
  private permission(
    slug: string,
    tool: { name: string; read_only: number; destructive: number },
    toolkit: string | null,
  ): PermissionValue {
    const chosen = this.settings.value.connectors?.permissions?.[slug];
    // destructive is only set from Composio's explicit tag; MCP's default "destructive" says little.
    const hints = { readOnly: tool.read_only === 1, destructive: tool.destructive === 1, codeHost: isCodeHost(toolkit) };
    const fallback = runsByDefault(tool.name, hints, this.settings.value.apps?.askEveryChange ?? false);
    return chosen?.[tool.name] ?? chosen?.["*"] ?? (fallback ? "allow" : "ask");
  }

  /** Makes the enabled column match settings.json and tells devices about connectors that changed. */
  private applyDisabled() {
    const off = new Set(this.settings.value.connectors?.disabled ?? []);
    // An app's other accounts follow its switch (on and off are per app).
    for (const r of this.db
      .query("SELECT c.id, COALESCE(p.slug, c.slug) AS slug, c.enabled FROM connectors c LEFT JOIN connectors p ON p.id = c.parent_id")
      .all() as Array<{
      id: string;
      slug: string;
      enabled: number;
    }>) {
      const enabled = off.has(r.slug) ? 0 : 1;
      if (enabled === r.enabled) continue;
      if (!enabled) this.dropClient(r.id);
      this.db.query("UPDATE connectors SET enabled = ?, updated_at = ? WHERE id = ?").run(enabled, this.now(), r.id);
      this.publish(r.id);
    }
  }

  /**
   * The apps `account` sees (the Composio sign-in itself isn't one: Settings shows it under More apps). An MCP server
   * on someone's Mac is only theirs.
   */
  list(account = ""): Connector[] {
    return (
      this.db
        .query(
          "SELECT * FROM connectors WHERE kind != 'composio_hub' AND parent_id IS NULL AND COALESCE(mac_account, ?1) = ?1 ORDER BY created_at",
        )
        .all(account) as Row[]
    ).map((r) => this.toConnector(r));
  }

  /** Whether `account` may see and change this one: everyone's, except an MCP server on someone else's Mac. */
  isFor(id: string, account: string): boolean {
    const r = this.db.query("SELECT mac_account FROM connectors WHERE id = ?").get(id) as { mac_account: string | null } | null;
    return !!r && (r.mac_account ?? account) === account;
  }

  /** The slugs of MCP servers on someone else's Mac than `account`'s. */
  private othersMacs(account: string): string[] {
    const rows = this.db.query("SELECT slug FROM connectors WHERE mac_account IS NOT NULL AND mac_account != ?").all(account);
    return (rows as Array<{ slug: string }>).map((r) => r.slug);
  }

  /** Whether `account` may let this app action run ("<slug>/<tool>"): not one on someone else's Mac. */
  mayAllow(scope: string, account: string): boolean {
    return !this.othersMacs(account).includes(scope.split("/")[0]!);
  }

  /** Whether a settings change touches an MCP server on someone else's Mac than `account`'s. */
  changesOthersMac(prev: SettingsData, next: SettingsData, account: string): boolean {
    const of = (d: SettingsData, slug: string) =>
      JSON.stringify([d.connectors?.permissions?.[slug], d.connectors?.feed?.[slug], !!d.connectors?.disabled?.includes(slug)]);
    return this.othersMacs(account).some((slug) => of(prev, slug) !== of(next, slug));
  }

  /**
   * A settings change made in `account`'s chat, with what it would drop unseen put back: a change replaces a whole map
   * (connectors.permissions), and what it says about other people's Macs is never shown there. Naming one stays in, for
   * changesOthersMac to refuse.
   */
  keepOthersMacs(prev: SettingsData, change: SettingsChange, account: string): SettingsChange {
    const hidden = this.othersMacs(account);
    const now = prev.connectors as Record<string, unknown> | undefined;
    if (!hidden.length || !now || !("connectors" in change)) return change;
    const asked = (change.connectors ?? Object.fromEntries(Object.keys(now).map((k) => [k, null]))) as Record<string, unknown>;
    const connectors = { ...asked };
    for (const key of ["permissions", "feed"]) {
      if (!(key in asked)) continue;
      const theirs = Object.entries((now[key] ?? {}) as object).filter(([slug]) => hidden.includes(slug));
      if (theirs.length) connectors[key] = { ...Object.fromEntries(theirs), ...(asked[key] as object | null) };
    }
    if ("disabled" in asked) {
      const theirs = ((now.disabled ?? []) as string[]).filter((slug) => hidden.includes(slug));
      if (theirs.length) connectors.disabled = [...new Set([...((asked.disabled ?? []) as string[]), ...theirs])];
    }
    return { ...change, connectors };
  }

  /** The settings without what they say about MCP servers on other people's Macs. */
  settingsFor(d: SettingsData, account: string): SettingsData {
    const hidden = new Set(this.othersMacs(account));
    if (!hidden.size || !d.connectors) return d;
    const keep = <T>(all: Record<string, T> | undefined) =>
      all && Object.fromEntries(Object.entries(all).filter(([slug]) => !hidden.has(slug)));
    const { permissions, feed, disabled } = d.connectors;
    return {
      ...d,
      connectors: {
        ...d.connectors,
        ...(permissions ? { permissions: keep(permissions) } : {}),
        ...(feed ? { feed: keep(feed) } : {}),
        ...(disabled ? { disabled: disabled.filter((slug) => !hidden.has(slug)) } : {}),
      },
    };
  }

  /** The MCP servers on a Mac that a settings change lets background check-ins read: the user is asked first. */
  macFeedTurnedOn(prev: SettingsData, next: SettingsData): string[] {
    const rows = this.db.query("SELECT slug FROM connectors WHERE kind = 'mac'").all() as Array<{ slug: string }>;
    return rows
      .filter(({ slug }) => next.connectors?.feed?.[slug] === true && prev.connectors?.feed?.[slug] !== true)
      .map(({ slug }) => `background check-ins can read ${slug}, which runs on a Mac`);
  }

  useMacs(bridge: MacBridge, askerOf: (chatId: string) => string): void {
    this.macs = { bridge, askerOf };
  }

  /**
   * An MCP server the person approved on their Mac, or (with `id`) its tools as they are now. Like any server that
   * hasn't been vetted, everything asks until the user says otherwise.
   */
  setMac(
    from: { account: string; deviceId: string; deviceName: string },
    input: {
      id?: string;
      name: string;
      tools: Array<{ name: string; title?: string; description?: string; inputSchema: object; readOnly?: boolean }>;
    },
  ): Connector {
    const now = this.now();
    let id = input.id;
    if (id) {
      const row = this.row(id);
      if (row.kind !== "mac" || row.mac_account !== from.account || row.mac_device !== from.deviceId) throw RpcError.notFound("Connector");
      this.db.query("UPDATE connectors SET url = ?, updated_at = ? WHERE id = ?").run(from.deviceName, now, id);
    } else {
      id = newId();
      const name = input.name.trim() || "connector";
      const slug = this.freeSlug(name);
      this.db
        .query(
          `INSERT INTO connectors (id, slug, name, url, enabled, status, created_at, updated_at, kind, mac_account, mac_device)
           VALUES (?, ?, ?, ?, 1, 'ok', ?, ?, 'mac', ?, ?)`,
        )
        .run(id, slug, name, from.deviceName, now, now, from.account, from.deviceId);
      this.settings.update(
        (d) => void (d.connectors = { ...d.connectors, permissions: { ...d.connectors?.permissions, [slug]: { "*": "ask" } } }),
      );
    }
    this.saveTools(
      id,
      input.tools.map(({ readOnly, ...t }) => ({ ...t, annotations: { readOnlyHint: readOnly ?? false } })),
    );
    return this.publish(id);
  }

  /** Those whose Mac isn't a device any more (the assistant moved to the cloud, so its Mac paired again): nothing can run them. */
  async dropWithoutMac(): Promise<void> {
    const rows = this.db
      .query("SELECT id FROM connectors WHERE kind = 'mac' AND mac_device NOT IN (SELECT id FROM devices WHERE removed_at IS NULL)")
      .all();
    for (const { id } of rows as Array<{ id: string }>) await this.remove(id);
  }

  /** A Mac was unpaired: the MCP servers on it go with it. */
  async macRemoved(deviceId: string): Promise<void> {
    const rows = this.db.query("SELECT id FROM connectors WHERE kind = 'mac' AND mac_device = ?").all(deviceId) as Array<{ id: string }>;
    for (const { id } of rows) await this.remove(id);
  }

  /** The app, also when given one of its other accounts. */
  get(id: string): Connector {
    return this.toConnector(this.root(id));
  }

  async add(input: { url: string; name?: string; clientId?: string; clientSecret?: string; untested?: boolean }): Promise<SignInResult> {
    let url: URL;
    try {
      url = new URL(input.url.trim());
    } catch {
      throw RpcError.conflict("That isn't a link");
    }
    if (url.protocol !== "https:" && !(url.protocol === "http:" && isLocal(url.hostname)))
      throw RpcError.conflict("Connectors need an https link");
    const name = (input.name?.trim() || url.hostname.replace(/^(www|mcp|api)\./, "").split(".")[0] || "connector").slice(0, 40);
    const id = newId();
    const now = this.now();
    const slug = this.freeSlug(name);
    this.db
      .query(
        "INSERT INTO connectors (id, slug, name, url, enabled, status, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 'needs_signin', ?, ?)",
      )
      .run(id, slug, name, url.toString(), now, now);
    // Found in a registry search: everything asks until the user says otherwise.
    if (input.untested)
      this.settings.update(
        (d) => void (d.connectors = { ...d.connectors, permissions: { ...d.connectors?.permissions, [slug]: { "*": "ask" } } }),
      );
    if (input.clientId) await new ConnectorAuth(this.secrets, id).setClient(input.clientId, input.clientSecret);
    return this.connect(id);
  }

  /**
   * Adds an app through Composio: Composio's sign-in page for OAuth apps, our form for a key the
   * person holds (called first without values, it returns the fields to ask for), or nothing.
   */
  async addComposio(input: { toolkit: string; values?: Record<string, string> }): Promise<SignInResult | { fields: ComposioField[] }> {
    if (CODE_RUNNERS.has(input.toolkit.toLowerCase()))
      throw RpcError.conflict("That one runs code in someone else's cloud, where approvals can't follow it, so it isn't offered");
    try {
      return await this.addComposioApp(input);
    } catch (err) {
      // Composio's own words (a refused key, an unknown app) are for the person.
      throw err instanceof ComposioError ? RpcError.conflict(err.message) : err;
    }
  }

  private async addComposioApp(input: {
    toolkit: string;
    values?: Record<string, string>;
  }): Promise<SignInResult | { fields: ComposioField[] }> {
    const c = this.needComposio();
    const { toolkit, fields } = await c.client.toolkit(input.toolkit);
    if (toolkit.auth !== "oauth" && toolkit.auth !== "none" && !input.values) return { fields };
    const missing = fields.filter((f) => f.required && !input.values?.[f.name]?.trim());
    if (missing.length) throw RpcError.conflict(`Fill in ${missing.map((f) => f.label).join(", ")}`);
    const authConfig = await c.client.authConfig(toolkit);
    const id = newId();
    const now = this.now();
    const slug = this.freeSlug(toolkit.name);
    this.db
      .query(
        `INSERT INTO connectors (id, slug, name, url, enabled, status, created_at, updated_at, kind, toolkit, logo_url)
         VALUES (?, ?, ?, ?, 1, 'needs_signin', ?, ?, 'composio', ?, ?)`,
      )
      .run(id, slug, toolkit.name.slice(0, 40), `composio:${toolkit.slug}`, now, now, toolkit.slug, toolkit.logo ?? null);
    if (toolkit.logo) void c.logos.fetch(toolkit.logo).then((key) => key && this.publish(id));
    try {
      if (toolkit.auth === "oauth") {
        const link = await c.client.link(authConfig, c.userId());
        this.db.query("UPDATE connectors SET account_id = ? WHERE id = ?").run(link.accountId, id);
        return { connector: this.publish(id), authUrl: link.url };
      }
      const values = Object.fromEntries(Object.entries(input.values ?? {}).map(([k, v]) => [k, v.trim()]));
      const accountId = await c.client.connectWith(authConfig, c.userId(), toolkit.auth, values);
      this.db.query("UPDATE connectors SET account_id = ? WHERE id = ?").run(accountId, id);
      return this.connect(id);
    } catch (err) {
      // Nothing usable was made: don't leave a row behind.
      this.db.query("DELETE FROM connectors WHERE id = ?").run(id);
      this.events.publish({ type: "connector.removed", connectorId: id });
      throw err;
    }
  }

  /** Signs in again (or refreshes the tool list when the sign-in still works). */
  signIn(id: string): Promise<SignInResult> {
    this.row(id);
    return this.connect(id);
  }

  /** The sign-in page sent the user back (the app passes the `krewbot://oauth/callback?…` URL on). */
  async completeSignIn(callbackUrl: string): Promise<Connector> {
    if (callbackUrl.startsWith(COMPOSIO_CALLBACK)) return this.completeComposio(new URL(callbackUrl));
    const u = new URL(callbackUrl);
    const state = u.searchParams.get("state") ?? "";
    const id = state.split(".")[0] ?? "";
    const row = this.db.query("SELECT * FROM connectors WHERE id = ?").get(id) as Row | null;
    if (!row) throw RpcError.conflict("That sign-in isn't for a connector here");
    const provider = new ConnectorAuth(this.secrets, id);
    if (!state || (await provider.pendingState()) !== state) throw RpcError.conflict("That sign-in has expired; start it again");
    const error = u.searchParams.get("error");
    if (error) {
      this.setStatus(id, "needs_signin", `Sign-in failed: ${u.searchParams.get("error_description") ?? error}`);
      return this.get(id);
    }
    const code = u.searchParams.get("code");
    if (!code) throw RpcError.conflict("The sign-in page didn't return a code");
    try {
      await auth(provider, { serverUrl: row.url, authorizationCode: code });
    } catch (err) {
      this.setStatus(id, "needs_signin", `Sign-in failed: ${message(err)}`);
      return this.get(id);
    }
    return (await this.connect(id)).connector;
  }

  setEnabled(id: string, enabled: boolean): Connector {
    const { slug } = this.root(id);
    const off = new Set(this.settings.value.connectors?.disabled ?? []);
    if (enabled) off.delete(slug);
    else off.add(slug);
    this.settings.update((d) => void (d.connectors = { ...d.connectors, disabled: [...off] }));
    return this.get(id);
  }

  /** Allow / Ask / Deny for one tool, or (no tool) the whole connection; null goes back to the default. */
  setPermission(id: string, tool: string | undefined, value: PermissionValue | null): Connector {
    const app = this.root(id);
    const { slug } = app;
    if (tool !== undefined && !this.db.query("SELECT 1 FROM connector_tools WHERE connector_id = ? AND name = ?").get(app.id, tool))
      throw RpcError.notFound("Tool");
    const key = tool ?? "*";
    this.settings.update((d) => {
      const all = { ...d.connectors?.permissions };
      const mine = { ...all[slug] };
      if (value === null) delete mine[key];
      else mine[key] = value;
      if (Object.keys(mine).length) all[slug] = mine;
      else delete all[slug];
      d.connectors = { ...d.connectors, permissions: all };
    });
    // The settings listener re-sends it (once).
    return this.get(id);
  }

  /** The older switch: Allowed, or back to asking. */
  setToolAllowed(id: string, tool: string, allowed: boolean): Connector {
    return this.setPermission(id, tool, allowed ? "allow" : "ask");
  }

  async remove(id: string): Promise<void> {
    const row = this.row(id);
    const others = row.parent_id ? [] : this.childrenOf(row.id);
    if (row.parent_id || others.length) return this.removeAccount(row, others);
    const { slug, kind, account_id } = row;
    this.dropClient(id);
    this.broken.delete(id);
    // Disconnect revokes the account at Composio; a missing key or a gone account doesn't block removing.
    if (kind === "composio" && account_id && this.composio)
      await this.composio.client.disconnect(account_id).catch((err) => log.warn("composio disconnect failed", { error: message(err) }));
    this.db.query("DELETE FROM connectors WHERE id = ?").run(id);
    // Its switches go with it: a later connector may get the same slug.
    const c = this.settings.value.connectors;
    if (c?.disabled?.includes(slug) || c?.permissions?.[slug] || c?.feed?.[slug] !== undefined)
      this.settings.update((d) => {
        const permissions = { ...d.connectors?.permissions };
        delete permissions[slug];
        const feed = { ...d.connectors?.feed };
        delete feed[slug];
        d.connectors = {
          ...d.connectors,
          disabled: (d.connectors?.disabled ?? []).filter((x) => x !== slug),
          permissions,
          ...(d.connectors?.feed ? { feed } : {}),
        };
      });
    await this.secrets.delete(ConnectorAuth.key(id));
    this.events.publish({ type: "connector.removed", connectorId: id });
    for (const fn of this.toolListeners) fn();
  }

  /** The agent's side, for the MCP endpoint. */
  get toolSource(): ExternalToolSource {
    return {
      list: () => this.tools(),
      call: (ctx, name, args) => this.call(ctx, name, args),
      search: (query) => this.searchConnect(query),
      searchable: () =>
        (
          this.db
            .query("SELECT name FROM connectors WHERE via = 'connect' AND enabled = 1 AND status = 'ok' AND parent_id IS NULL")
            .all() as Array<{
            name: string;
          }>
        ).map((r) => r.name),
      onChange: (fn) => this.toolListeners.push(fn),
    };
  }

  tools(): ReturnType<ExternalToolSource["list"]> {
    const rows = this.db
      .query(
        `SELECT t.*, c.slug, c.name AS connector_name, c.via, c.id AS app_id, c.toolkit, c.mac_account FROM connector_tools t JOIN connectors c ON c.id = t.connector_id
         WHERE c.enabled = 1 AND c.kind != 'composio_hub' AND c.parent_id IS NULL
           AND (c.status = 'ok' OR EXISTS (SELECT 1 FROM connectors k WHERE k.parent_id = c.id AND k.status = 'ok'))
         ORDER BY c.created_at, t.name`,
      )
      .all() as Array<
      ToolRow & {
        slug: string;
        connector_name: string;
        via: string | null;
        app_id: string;
        toolkit: string | null;
        mac_account: string | null;
      }
    >;
    // Several accounts: one set of tools, each naming the account it's for.
    const labels = new Map<string, string[]>();
    for (const id of new Set(rows.map((r) => r.app_id))) {
      const app = this.row(id);
      const all = this.accountsOf(app);
      if (all.length > 1)
        labels.set(
          id,
          all.map((a) => this.labelOf(app, a)),
        );
    }
    // Denied tools aren't listed: the agent can't use them anyway. Names cut to 64 characters that clash
    // keep only the first, so a call never reaches a different tool than the one the agent read about.
    const seen = new Set<string>();
    return rows
      .filter((t) => this.permission(t.slug, t, t.toolkit) !== "deny")
      .filter((t) => {
        const n = toolName(t.slug, t.name);
        if (seen.has(n)) return false;
        seen.add(n);
        return true;
      })
      .map((t) => {
        const several = labels.get(t.app_id);
        const schema = JSON.parse(t.input_schema) as object;
        return {
          name: toolName(t.slug, t.name),
          ...(t.title ? { title: `${t.connector_name}: ${t.title}` } : {}),
          description: several
            ? `[${t.connector_name} connector; accounts: ${several.join(", ")}: name one with \`${accountKey(schema)}\`] ${t.description}`.slice(
                0,
                2000,
              )
            : `[${t.connector_name} connector] ${t.description}`.slice(0, 2000),
          inputSchema: several ? withAccount(schema, several, t.connector_name) : schema,
          readOnly: t.read_only === 1,
          group: `connector:${t.slug}`,
          // Apps through the Composio sign-in have no full list: their tools are found by search only.
          ...(t.via === "connect" ? { searchOnly: true } : {}),
          ...(t.mac_account !== null ? { account: t.mac_account } : {}),
        };
      });
  }

  /**
   * A background check-in is running as `turnId`: until it ends, app calls in it, however they're made
   * (by name or through run_tool), are only reads of apps on for the Feed, at most `max` of them.
   */
  beginBackgroundPass(turnId: string, opts: { morning: boolean; max: number }): () => void {
    this.passes.set(turnId, { ...opts, calls: 0 });
    return () => void this.passes.delete(turnId);
  }

  async call(ctx: McpCallContext, name: string, args: Record<string, unknown>): Promise<ToolResult> {
    const pass = this.passes.get(ctx.turnId);
    if (pass) {
      const refusal = this.backgroundRefusal(name, { morning: pass.morning });
      if (refusal) return { text: refusal, isError: true };
      // A cap per pass: app reads cost the user's quota and the model's context (scalability review).
      if (++pass.calls > pass.max) return { text: `That's ${pass.max} app reads this check-in; finish with what you have.`, isError: true };
    }
    const found = this.findTool(name);
    if (!found) return { text: `Unknown connector tool ${name}`, isError: true };
    const { connector, tool } = found;
    // On someone's own Mac: only in their turns, whatever was listed.
    if (connector.kind === "mac" && this.macs?.askerOf(ctx.chatId) !== connector.mac_account)
      return { text: `Unknown connector tool ${name}`, isError: true };
    // Several accounts: the call names one; none is guessed.
    const accounts = this.accountsOf(connector);
    let account = connector;
    let label: string | undefined;
    // What an approval is for: the call, and with several accounts the one it runs on (an approval for one account
    // never runs the same call on another).
    let approved = args;
    if (accounts.length > 1) {
      const key = accountKey(this.schemaOf(connector.id, tool.name));
      const labels = accounts.map((a) => this.labelOf(connector, a));
      const asked = typeof args[key] === "string" ? (args[key] as string).trim().toLowerCase() : "";
      if (!asked)
        return {
          text: `Several ${connector.name} accounts are connected (${labels.join(", ")}): say which one with \`${key}\`, asking the user if it isn't clear.`,
          isError: true,
        };
      const i = labels.findIndex((l) => l.toLowerCase() === asked);
      if (i < 0) return { text: `${connector.name} has no account "${args[key]}"; its accounts: ${labels.join(", ")}.`, isError: true };
      account = accounts[i]!;
      label = labels[i]!;
      const { [key]: _, ...rest } = args;
      args = rest;
      approved = { ...rest, [key]: account.id };
      if (account.status !== "ok")
        return { text: `${label} needs the user to sign in again (Settings → Connections → ${connector.name}).`, isError: true };
    }
    // A read's result: where the Feed may link to.
    const isRead = classify(tool.name, { readOnly: tool.readOnly }) === "read";
    const call = () =>
      connector.via === "connect"
        ? this.callConnect(connector, tool.name, args, account)
        : connector.kind === "composio"
          ? this.callComposio(connector, tool.name, args, account)
          : connector.kind === "mac"
            ? this.callMac(connector, tool.name, args, !isRead)
            : this.callRemote(account.id, tool.name, args);
    const run = async () => {
      const r = await call();
      // What an app returns is from outside: the turn's changes and links carrying data ask from now on.
      this.approvals.readUntrusted(ctx.chatId);
      if (isRead && !r.isError) for (const fn of this.readListeners) fn(ctx.turnId, this.appOf(connector), r.text);
      // A check-in reads up to MAX_APP_CALLS results on the fast model: each is kept short (scale review).
      if (ctx.turnId.startsWith("check-in ") && r.text.length > BACKGROUND_OUTPUT)
        return { ...r, text: `${r.text.slice(0, BACKGROUND_OUTPUT)}\n… (cut: ask for fewer items)` };
      return r;
    };
    if (tool.permission === "deny")
      return { text: `The user turned off ${connector.name}: ${tool.title ?? tool.name} in Settings → Connections.`, isError: true };
    // Allowed by default (not by the user's choice) but other people are on it: a calendar event with
    // guests sends them invitations, so it asks (design §15).
    const chosen = this.settings.value.connectors?.permissions?.[connector.slug];
    const userAllowed = (chosen?.[tool.name] ?? chosen?.["*"]) === "allow";
    // A CI workflow written or something made public on a code host asks every time, whatever was chosen (#22).
    const exposes = isCodeHost(connector.toolkit) && exposesCode(tool.name, args);
    // A change running by default asks after input from outside this turn: what was read may be acting for them.
    const leads = !isRead && this.approvals.afterUntrusted(ctx.chatId);
    const allowed = tool.permission === "allow" && !exposes && (userAllowed || (!involvesOthers(args) && !leads));
    // A sensitive detail sent through an app asks until it has its own Always for that app and channel.
    const what = isRead ? [] : sensitiveKinds(JSON.stringify(args));
    if (allowed && !what.length) return run();
    // The card's Always covers this one tool (decision 2); one that reaches people warns (decision 3).
    const app = label ? `${connector.name} (${label})` : connector.name;
    const channel = ["channel", "channel_id", "conversation_id", "to", "recipient", "recipient_email"]
      .map((k) => args[k])
      .find((v) => typeof v === "string" && v);
    return withApproval(this.approvals, ctx, name, approved, `${app}: ${describeCall(tool.title ?? tool.name, args)}`, run, {
      ...(exposes
        ? { kind: "app-expose" }
        : { kind: reachesPeople(tool.name, args) ? "app-message" : "app-action", scope: `${connector.slug}/${tool.name}` }),
      ...(what.length ? { sensitive: { what, to: channel ? `${app} ${channel}` : app, allowed } } : {}),
    });
  }

  /**
   * The apps background check-ins may read for Tracking and the Feed: on by default for mail, calendar
   * and the tested apps; settings.json `connectors.feed` turns any on or off.
   */
  feedApps(held: readonly Read[] = []): Array<{ slug: string; name: string; mailOrCalendar: boolean }> {
    const chosen = this.settings.value.connectors?.feed ?? {};
    return (
      this.db
        .query(
          `SELECT * FROM connectors c WHERE enabled = 1 AND parent_id IS NULL AND COALESCE(mac_account, '') = ''
             AND (status = 'ok' OR EXISTS (SELECT 1 FROM connectors k WHERE k.parent_id = c.id AND k.status = 'ok'))
           ORDER BY created_at`,
        )
        .all() as Row[]
    )
      .filter((r) => chosen[r.slug] ?? (!!curatedFor(r.url) || MAIL_OR_CALENDAR.has(r.toolkit ?? "")))
      .filter((r) => !READS[r.toolkit ?? ""]?.some((w) => held.includes(w)))
      .map((r) => ({ slug: r.slug, name: r.name, mailOrCalendar: MAIL_OR_CALENDAR.has(r.toolkit ?? "") }));
  }

  /**
   * Whether mail or calendar apps on for the Feed have anything new since `since` (the server checks
   * before a check-in wakes the model). One small read per app, run by the server, never by the model:
   * "quiet" only when every app answered with nothing new; any app it can't ask makes it "unknown".
   */
  async mailOrCalendarChanged(since: number, held: readonly Read[] = []): Promise<"changed" | "quiet" | "unknown"> {
    const apps = this.feedApps(held).filter((a) => a.mailOrCalendar);
    if (!apps.length) return "quiet";
    let unknown = false;
    for (const a of apps) {
      const app = this.db.query("SELECT * FROM connectors WHERE slug = ?").get(a.slug) as Row | null;
      const probe = app?.toolkit ? CHANGE_PROBES[app.toolkit]?.(since) : undefined;
      if (!app || !probe) {
        unknown = true;
        continue;
      }
      // Every account of the app.
      for (const row of this.accountsOf(app).filter((r) => r.status === "ok")) {
        try {
          const data = await this.directCall(row, probe.slug, probe.args);
          const found = data === undefined ? "unknown" : anyItems(JSON.stringify(data ?? null));
          if (found === true) return "changed";
          if (found === "unknown") unknown = true;
        } catch (err) {
          log.warn("change check failed", { app: row.toolkit, error: message(err) });
          unknown = true;
        }
      }
    }
    return unknown ? "unknown" : "quiet";
  }

  /**
   * One Composio action run by the server itself, never by the model (the check-in's change probe, a
   * friend's calendar read): its result as data, or undefined when it failed.
   */
  private async directCall(row: Row, slug: string, args: Record<string, unknown>): Promise<unknown> {
    if (row.via === "connect") {
      const r = await this.connectClient().execute(slug, args, row.toolkit!, row.account_id ?? undefined);
      return r.ok ? (asData(r.text) ?? null) : undefined;
    }
    const r = await this.needComposio().client.execute(slug, {
      userId: this.needComposio().userId(),
      ...(row.account_id ? { accountId: row.account_id } : {}),
      args,
    });
    return r.ok ? asData(r.data ?? null) : undefined;
  }

  /**
   * The owner's calendar apps (Google Calendar, Outlook through Composio) over a range, read by the server for
   * a friend's question (friends.md: the owner chose the level, so Ask counts as yes). "off" when the user
   * turned the app or its list-events tool off (never read); "unread" when it couldn't be read or its answer
   * made no sense. Never through the model, never traced. `background`: nobody asked for it, so only the apps that are
   * on for check-ins, and not one whose reads are set to ask; `only` one toolkit.
   */
  async readCalendarApps(
    from: string,
    to: string,
    opts: { background?: boolean; only?: string } = {},
  ): Promise<Array<{ name: string } & ({ state: "off" } | { state: "unread" } | { state: "read"; read: AppCalendarRead })>> {
    const apps = (
      this.db.query("SELECT * FROM connectors WHERE enabled = 1 AND parent_id IS NULL ORDER BY created_at").all() as Row[]
    ).filter(
      (r) =>
        r.toolkit &&
        CALENDAR_READS[r.toolkit] &&
        (!opts.only || r.toolkit === opts.only) &&
        (!opts.background || this.feedApps().some((a) => a.slug === r.slug)),
    );
    // Every account of each app, named by its account when there are several.
    const rows = apps.flatMap((app) => {
      const all = this.accountsOf(app);
      return all.map((row) => ({ app, row, name: all.length > 1 ? `${app.name} (${this.labelOf(app, row)})` : app.name }));
    });
    return Promise.all(
      rows.map(async ({ app, row, name }) => {
        const how = CALENDAR_READS[row.toolkit!]!;
        const tool = how.slug.slice(row.toolkit!.length + 1).toLowerCase();
        const chosen = this.settings.value.connectors?.permissions?.[app.slug];
        const level = chosen?.[tool] ?? chosen?.["*"];
        if (level === "deny" || (opts.background && level === "ask")) return { name, state: "off" as const };
        if (row.status !== "ok") return { name, state: "unread" as const };
        try {
          const data = await Promise.race([
            this.directCall(row, how.slug, how.args(from, to)),
            new Promise<undefined>((res) => setTimeout(() => res(undefined), CALL_TIMEOUT_MS)),
          ]);
          const read = data === undefined ? undefined : how.parse(data);
          if (!read) {
            log.warn("a calendar app's events couldn't be read for a friend", { app: row.toolkit });
            return { name, state: "unread" as const };
          }
          return { name, state: "read" as const, read };
        } catch (err) {
          log.warn("a calendar app's events couldn't be read for a friend", { app: row.toolkit, error: message(err) });
          return { name, state: "unread" as const };
        }
      }),
    );
  }

  /**
   * Each account of the connected mail apps (Gmail, Outlook), for search_everywhere (decided 2026-12-25): named by its
   * account when an app has several, with why it can't be searched (signed out; its read set to ask or off: no card is
   * shown for it) or how to search it and list its newest inbox mail. Read-only actions run by the server; what they
   * return marks the chat as having read outside content, as an app call does.
   */
  mailAppSources(chatId: string, opts: { background?: boolean } = {}): MailAppSource[] {
    const apps = (
      this.db
        .query(
          "SELECT * FROM connectors WHERE enabled = 1 AND parent_id IS NULL AND kind != 'composio_hub' AND COALESCE(mac_account, '') = '' ORDER BY created_at",
        )
        .all() as Row[]
    ).filter((r) => r.toolkit && MAIL_SEARCHES[r.toolkit] && (!opts.background || this.feedApps().some((a) => a.slug === r.slug)));
    return apps.flatMap((app) => {
      const how = MAIL_SEARCHES[app.toolkit!]!;
      const all = this.accountsOf(app);
      // As a call of the tool would decide: its stored row when it has one, else as a tool not marked read-only.
      const allowed = (slug: string) => {
        const name = toolOf(app.toolkit!, slug);
        const stored = this.db
          .query("SELECT read_only, destructive FROM connector_tools WHERE connector_id = ? AND name = ?")
          .get(app.id, name) as Pick<ToolRow, "read_only" | "destructive"> | null;
        return this.permission(app.slug, { name, read_only: stored?.read_only ?? 0, destructive: stored?.destructive ?? 0 }, app.toolkit);
      };
      return all.map((row): MailAppSource => {
        const label = all.length > 1 ? `${app.name} (${this.labelOf(app, row)})` : app.name;
        if (row.status !== "ok") return { label, why: `needs the person to sign in again (Settings → Connections → ${app.name})` };
        const level = allowed(how.searchSlug);
        if (level === "deny") return { label, why: `reading it is off (Settings → Connections → ${app.name})` };
        if (level !== "allow") return { label, why: "needs the person's OK to read it (a card when asked for directly)" };
        const read = async (r: { slug: string; args: Record<string, unknown> } | undefined): Promise<AppMail[] | undefined> => {
          // Nothing the app's search can take (only words it has no equivalent for): nothing matched.
          if (!r) return [];
          const raw = await this.rawCall(app, row, r.slug, r.args);
          const found = how.parse(resultData(raw));
          if (found) this.approvals.readUntrusted(chatId);
          return found;
        };
        const newest = (days: number, max: number) => how.newest(days, max, this.now());
        return {
          label,
          search: (query, max) => read(how.search(query, max)),
          ...(allowed(newest(1, 1).slug) === "allow" ? { newest: (days: number, max: number) => read(newest(days, max)) } : {}),
          ...(how.one && allowed(how.one("").slug) === "allow"
            ? {
                readText: async (id: string) => {
                  const r = how.one!(id);
                  return mailText(resultData(await this.rawCall(app, row, r.slug, r.args)));
                },
                ...(app.toolkit === "gmail"
                  ? {
                      box: gmailBox(
                        `app:${row.id}`,
                        (slug, args) => this.rawCall(app, row, slug, args),
                        () => this.now(),
                      ),
                    }
                  : {}),
              }
            : {}),
        };
      });
    });
  }

  /**
   * Each account of the connected mail apps (Gmail, Outlook), for saving a mail's attachments as files (decided
   * 2026-12-29): the server runs the app's attachment action and fetches the file Composio gives a link to, so its
   * bytes never go through the model. Only while the action's permission is Allow (an attachment read).
   */
  mailAppFiles(): MailAppFiles[] {
    const apps = (
      this.db
        .query(
          "SELECT * FROM connectors WHERE enabled = 1 AND parent_id IS NULL AND kind != 'composio_hub' AND COALESCE(mac_account, '') = '' ORDER BY created_at",
        )
        .all() as Row[]
    ).filter((r) => r.toolkit && MAIL_ATTACHMENTS[r.toolkit]);
    return apps.flatMap((app) => {
      const how = MAIL_ATTACHMENTS[app.toolkit!]!;
      const name = toolOf(app.toolkit!, how.slug);
      const stored = this.db
        .query("SELECT read_only, destructive FROM connector_tools WHERE connector_id = ? AND name = ?")
        .get(app.id, name) as Pick<ToolRow, "read_only" | "destructive"> | null;
      // An attachment read is a read, whatever Composio's tags say.
      const level = this.permission(app.slug, { name, read_only: 1, destructive: stored?.destructive ?? 0 }, app.toolkit);
      const all = this.accountsOf(app);
      return all.map((row): MailAppFiles => {
        const label = all.length > 1 ? `${app.name} (${this.labelOf(app, row)})` : app.name;
        if (row.status !== "ok") return { label, why: `needs the person to sign in again (Settings → Connections → ${app.name})` };
        if (level === "deny") return { label, why: `reading its attachments is off (Settings → Connections → ${app.name})` };
        if (level !== "allow")
          return {
            label,
            why: `reading its attachments is set to ask (Settings → Connections → ${app.name}): the person can allow it there`,
          };
        return {
          label,
          download: async (messageId, attachmentId, fileName, most) => {
            let raw: unknown;
            try {
              raw = await this.rawCall(app, row, how.slug, how.args(messageId, attachmentId, fileName));
            } catch (err) {
              return { problem: message(err) };
            }
            const where = appFileOf(raw);
            if (!where) return { problem: `${app.name} didn't give the file` };
            const got =
              "bytes" in where
                ? where.bytes.length > most
                  ? { problem: "big" }
                  : { data: where.bytes }
                : await fetchCapped(this.fetchFile, where.url, most);
            // A wrong answer ends in a message, never a broken file.
            const wrong = "data" in got ? notTheFile(fileName, got.data) : undefined;
            return wrong ? { problem: `${app.name} gave ${wrong}: nothing was saved` } : got;
          },
        };
      });
    });
  }

  /**
   * One Composio action run by the server for search_everywhere: its result as it came (JSON text or data). A failure
   * throws with Composio's reason; an expired or revoked sign-in marks the account as needing it again, as a call does.
   */
  private async rawCall(app: Row, row: Row, slug: string, args: Record<string, unknown>): Promise<unknown> {
    const signedOut = () => {
      this.setStatus(row.id, "needs_signin");
      return new Error(`needs the person to sign in again (Settings → Connections → ${app.name})`);
    };
    if (row.via === "connect") {
      const r = await this.connectClient().execute(slug, args, row.toolkit!, row.account_id ?? undefined);
      if (r.ok) return r.text;
      if (/connected account|not connected|no active connection|expired|revoked|re-?auth/i.test(r.text)) throw signedOut();
      throw new Error(r.text || "it failed");
    }
    const version = (
      this.db.query("SELECT version FROM connector_tools WHERE connector_id = ? AND remote_name = ?").get(app.id, slug) as {
        version: string | null;
      } | null
    )?.version;
    try {
      const r = await this.needComposio().client.execute(slug, {
        userId: this.needComposio().userId(),
        ...(row.account_id ? { accountId: row.account_id } : {}),
        args,
        ...(version ? { version } : {}),
      });
      if (r.ok) return r.data ?? null;
      if (needsSignIn(new ComposioError(r.error ?? "", 400))) throw signedOut();
      throw new Error(r.error || "it failed");
    } catch (err) {
      if (needsSignIn(err)) throw signedOut();
      throw err;
    }
  }

  /**
   * Why a background pass can't call this app tool, or undefined when it can: only reads of apps on for the
   * Feed that run without asking. A background pass never queues approvals nobody is there to answer.
   */
  backgroundRefusal(name: string, opts: { morning: boolean }): string | undefined {
    const found = this.findTool(name);
    if (!found) return `Unknown app tool ${name}`;
    const { connector, tool } = found;
    const app = this.feedApps().find((a) => a.slug === connector.slug);
    if (!app) return `${connector.name} isn't on for check-ins (Settings → Connections → ${connector.name}).`;
    if (!opts.morning && !app.mailOrCalendar) return `${connector.name} is read in the morning pass only.`;
    if (classify(tool.name, { readOnly: tool.readOnly }) !== "read" || tool.permission !== "allow")
      return `Background check-ins only read apps; ${connector.name}: ${tool.title ?? tool.name} isn't a read that runs without asking. Put it in the To-do list for the user.`;
    return undefined;
  }

  /**
   * What this app's tool could hand back of the person's mail, calendars and Drive; nothing for one that only sends or adds. By name:
   * what an action returns isn't declared, and an update or a sync often gives the whole mail, event or file.
   */
  readsOf(name: string): readonly Read[] {
    const found = this.findTool(name);
    if (!found) return [];
    // Some have their app's name twice ("outlook_send_email").
    const action = found.tool.name.replace(new RegExp(`^(${found.connector.toolkit}_)+`, "i"), "").toLowerCase();
    if (ONLY_ADDS.test(action) && classify(found.tool.name, { readOnly: found.tool.readOnly }) !== "read") return [];
    return READS[found.connector.toolkit ?? ""] ?? [];
  }

  /** What the connected apps could read of them. */
  connectedReads(): Read[] {
    const rows = this.db.query("SELECT DISTINCT toolkit FROM connectors WHERE enabled = 1 AND toolkit IS NOT NULL").all() as Array<{
      toolkit: string;
    }>;
    return [...new Set(rows.flatMap((r) => READS[r.toolkit] ?? []))];
  }

  /**
   * Whether an app's tool may take an address (a page to fetch, a host to look up), so what a call says could go to any
   * site, however the address is written. Mail and calendar apps read only the account's own.
   */
  takesAddress(name: string): boolean {
    const found = this.findTool(name);
    if (!found || MAIL_OR_CALENDAR.has(found.connector.toolkit ?? "")) return false;
    return mayTakeAddress(this.schemaOf(found.connector.id, found.tool.name));
  }

  // ---- Composio by sign-in ----

  /** The person's Composio sign-in, when there is one. */
  /** Whether this connector is the Composio sign-in itself (hidden from the apps list). */
  isComposioSignIn(id: string): boolean {
    return this.hub()?.id === id;
  }

  private hub(): Row | undefined {
    return (this.db.query("SELECT * FROM connectors WHERE kind = 'composio_hub'").get() as Row | null) ?? undefined;
  }

  /** Whether the person is signed in to Composio here. */
  /** The Composio sign-in, for status: absent, ok, needs_signin or error (with why). */
  composioSignInStatus(): { status: "none" | Connector["status"]; error?: string } {
    const h = this.hub();
    if (!h) return { status: "none" };
    return { status: h.status, ...(h.error ? { error: displayFailure(h.error) } : {}) };
  }

  composioSignedIn(): boolean {
    const h = this.hub();
    return !!h && h.status === "ok";
  }

  /** Starts (or refreshes) the Composio sign-in: its own sign-in page, like any app's. */
  async setUpComposio(): Promise<{ authUrl?: string }> {
    let h = this.hub();
    if (!h) {
      const id = newId();
      const now = this.now();
      this.db
        .query(
          "INSERT INTO connectors (id, slug, name, url, enabled, status, created_at, updated_at, kind) VALUES (?, ?, 'Composio', ?, 1, 'needs_signin', ?, ?, 'composio_hub')",
        )
        .run(id, this.freeSlug("composio_signin"), this.composio?.connectUrl ?? COMPOSIO_CONNECT_URL, now, now);
      h = this.row(id);
    }
    const r = await this.connect(h.id);
    return r.authUrl ? { authUrl: r.authUrl } : {};
  }

  /** Signs out of Composio here: its apps say Composio isn't set up until the person signs in again. */
  async signOutComposio(): Promise<void> {
    const h = this.hub();
    if (!h) return;
    this.dropClient(h.id);
    this.db.query("DELETE FROM connectors WHERE id = ?").run(h.id);
    await this.secrets.delete(ConnectorAuth.key(h.id));
    for (const { id } of this.db.query("SELECT id FROM connectors WHERE via = 'connect'").all() as Array<{ id: string }>)
      this.setStatus(id, "error", COMPOSIO_MISSING);
    for (const fn of this.hubListeners) fn();
  }

  private connectClient(): ComposioConnect {
    const h = this.hub();
    if (!h || h.status !== "ok") throw RpcError.conflict("Sign in to Composio first (Settings → Connections → See all → Composio)");
    return new ComposioConnect(async (name, args) => {
      const r = await this.withPooled(h.id, (c) => c.callTool({ name, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS }));
      const content = (r.content ?? []) as Array<{ type: string; text?: string }>;
      const text = content.map((p) => (p.type === "text" ? (p.text ?? "") : "")).join("") || JSON.stringify(r.structuredContent ?? {});
      return { text, isError: r.isError === true };
    }, this.connectAccounts);
  }

  /**
   * The Composio app a name means, through the person's Composio sign-in: Composio's search names the
   * toolkits it found; the one whose slug or name is the name. Code runners are never offered.
   */
  async findConnectApp(name: string): Promise<{ toolkit: string; name: string } | undefined> {
    const plain = (x: string) => x.toLowerCase().replace(/[^a-z0-9]/g, "");
    const want = plain(name);
    // Apps Add an app lists are known by name: Composio's search ranks tools, not apps, and can miss one
    // asked for by name ("Google Calendar app" found calendar tools of other apps; 2026-11-15).
    const known = [...new Set([...MOST_POPULAR, ...POPULAR])].find((t) => plain(t) === want || plain(prettyToolkit(t)) === want);
    if (known && !CURATED_IDS.has(known)) return { toolkit: known, name: prettyToolkit(known) };
    const found = await this.connectClient().search(`${name} app`);
    const toolkits = new Set([...found.statuses.map((s) => s.toolkit), ...found.tools.map((t) => t.toolkit)]);
    for (const t of toolkits)
      if (!CODE_RUNNERS.has(t) && (plain(t) === want || plain(prettyToolkit(t)) === want)) return { toolkit: t, name: prettyToolkit(t) };
    return undefined;
  }

  /** Composio apps a search finds through the person's sign-in (More apps). */
  async searchConnectApps(query: string): Promise<Array<{ toolkit: string; name: string; connected: boolean }>> {
    const found = await this.connectClient().search(query);
    const seen = new Map<string, boolean>();
    for (const s of found.statuses) seen.set(s.toolkit, s.connected);
    for (const t of found.tools) if (!seen.has(t.toolkit)) seen.set(t.toolkit, false);
    return [...seen]
      .filter(([t]) => !CODE_RUNNERS.has(t))
      .slice(0, 20)
      .map(([toolkit, connected]) => ({ toolkit, name: prettyToolkit(toolkit), connected }));
  }

  /** Adds an app through the Composio sign-in: working at once, or Composio's sign-in page for it. */
  async addConnectApp(toolkit: string, name?: string): Promise<SignInResult> {
    const slugOf = toolkit.toLowerCase().replace(/[^a-z0-9_]/g, "");
    if (!slugOf || CODE_RUNNERS.has(slugOf))
      throw RpcError.conflict("That one runs code in someone else's cloud, where approvals can't follow it, so it isn't offered");
    this.connectClient();
    const url = `composio:${slugOf}`;
    const existing = this.db
      .query("SELECT * FROM connectors WHERE url = ? AND via = 'connect' AND parent_id IS NULL")
      .get(url) as Row | null;
    let id = existing?.id;
    if (!id) {
      id = newId();
      const now = this.now();
      const display = (name?.trim() || prettyToolkit(slugOf)).slice(0, 40);
      const logo = composioLogo(slugOf);
      this.db
        .query(
          `INSERT INTO connectors (id, slug, name, url, enabled, status, created_at, updated_at, kind, toolkit, logo_url, via)
           VALUES (?, ?, ?, ?, 1, 'needs_signin', ?, ?, 'composio', ?, ?, 'connect')`,
        )
        .run(id, this.freeSlug(display), display, url, now, now, slugOf, logo);
      void this.composio?.logos.fetch(logo).then(() => this.publish(id!));
    }
    return this.connect(id);
  }

  /** An app through the Composio sign-in: working, or a sign-in link; settles by itself once it works. */
  private async connectViaHub(id: string): Promise<SignInResult> {
    const row = this.row(id);
    try {
      // Already connected in the person's Composio account (an earlier sign-in): working now. Composio
      // still starts a new sign-in when asked, and the old connection would settle it while the person is
      // still on that page (2026-11-15).
      this.connectAccounts.delete(row.toolkit!); // its accounts may change now
      if (
        await this.connectClient()
          .connected(row.toolkit!)
          .catch(() => false)
      ) {
        this.setStatus(id, "ok");
        return { connector: this.get(id) };
      }
      const r = await this.connectClient().connect(row.toolkit!);
      if (r.active) {
        this.setStatus(id, "ok");
        return { connector: this.get(id) };
      }
      this.setStatus(id, "needs_signin");
      this.watchConnect(id);
      return { connector: this.get(id), authUrl: r.url };
    } catch (err) {
      if (err instanceof RpcError) throw err;
      log.warn("composio connect failed", { id, error: message(err) });
      this.setStatus(id, "error", failureDetail(err));
      return { connector: this.get(id) };
    }
  }

  /** Checks for a while whether the person finished signing in on Composio's page (it doesn't come back). */
  private watchConnect(id: string): void {
    const started = this.now();
    const tick = async () => {
      const row = this.db.query("SELECT * FROM connectors WHERE id = ?").get(id) as Row | null;
      if (!row || row.status !== "needs_signin" || this.now() - started > 10 * 60_000) return;
      const ok = await this.connectClient()
        .connected(row.toolkit!)
        .catch(() => false);
      if (ok) {
        this.setStatus(id, "ok");
        for (const fn of this.connectedListeners) fn(this.get(id));
      } else setTimeout(() => void tick(), 4000);
    };
    setTimeout(() => void tick(), 4000);
  }

  /** A result as the agent gets it: whole, or its start and where the whole of it is kept. */
  private fit(out: string, tool: string): string {
    return fitResult(out, tool, this.resultsDir, this.now());
  }

  /** `row` holds the app's tools; `account` is the account to use (the app's own unless one of several was named). */
  private async callConnect(row: Row, tool: string, args: Record<string, unknown>, account: Row = row): Promise<ToolResult> {
    const t = this.db.query("SELECT * FROM connector_tools WHERE connector_id = ? AND name = ?").get(row.id, tool) as ToolRow | null;
    if (!t?.remote_name) return { text: `Unknown tool ${tool}`, isError: true };
    try {
      const r = await this.connectClient().execute(t.remote_name, args, row.toolkit!, account.account_id ?? undefined);
      log.info("composio call", { app: row.toolkit, tool: t.remote_name, via: "connect", ok: r.ok });
      if (!r.ok && /connected account|not connected|no active connection|expired|revoked|re-?auth/i.test(r.text)) {
        this.setStatus(account.id, "needs_signin");
        return { text: `${row.name} needs the user to sign in again (Settings → Connections).`, isError: true };
      }
      const out = r.ok ? r.text : `${row.name} failed: ${r.text}`;
      return { text: this.fit(out, tool), isError: !r.ok };
    } catch (err) {
      return { text: `${row.name} failed: ${message(err)}`, isError: true };
    }
  }

  /**
   * find_tools in apps through the Composio sign-in: Composio's search, kept as the matching app's tools
   * (found ones join its list; the rest of the app's actions stay unknown until searched for).
   */
  private async searchConnect(query: string): Promise<string | undefined> {
    const apps = this.db
      .query("SELECT * FROM connectors WHERE via = 'connect' AND enabled = 1 AND status = 'ok' AND parent_id IS NULL")
      .all() as Row[];
    if (!apps.length || !this.composioSignedIn()) return undefined;
    let found: Awaited<ReturnType<ComposioConnect["search"]>>;
    try {
      found = await this.connectClient().search(query);
    } catch (err) {
      log.warn("composio search failed", { error: message(err) });
      return "Composio's apps couldn't be searched just now.";
    }
    const byToolkit = new Map(apps.map((a) => [a.toolkit!, a]));
    let added = 0;
    this.db.transaction(() => {
      for (const t of found.tools) {
        const app = byToolkit.get(t.toolkit);
        if (!app) continue;
        const prefix = `${t.toolkit.toUpperCase()}_`;
        const name = (t.slug.startsWith(prefix) ? t.slug.slice(prefix.length) : t.slug).toLowerCase();
        const r = this.db
          .query(
            `INSERT INTO connector_tools (connector_id, name, title, description, input_schema, read_only, remote_name, destructive)
             VALUES (?, ?, NULL, ?, ?, 0, ?, 0)
             ON CONFLICT(connector_id, name) DO UPDATE SET description = excluded.description, input_schema = excluded.input_schema`,
          )
          .run(app.id, name, t.description, JSON.stringify(t.inputSchema), t.slug);
        added += r.changes;
      }
    })();
    if (added) for (const fn of this.toolListeners) fn();
    const missing = found.statuses.filter((s) => !s.connected && !byToolkit.has(s.toolkit)).map((s) => prettyToolkit(s.toolkit));
    return missing.length ? `Not connected (ask with connector_request): ${[...new Set(missing)].slice(0, 5).join(", ")}.` : undefined;
  }

  /** Called with every app read's result and the turn or pass that made it. */
  onRead(fn: (runId: string, app: AppOfResult, text: string) => void): void {
    this.readListeners.push(fn);
  }

  private appOf(row: Row): AppOfResult {
    const curated = curatedFor(row.url);
    return {
      slug: row.slug,
      name: row.name,
      ...(row.toolkit ? { toolkit: row.toolkit } : {}),
      ...(curated ? { domains: curated.domains } : {}),
      ...(row.kind === "mcp" ? { url: row.url } : {}),
    };
  }

  /** Whether a KrewBot tool name belongs to a connector. */
  static isConnectorTool(name: string): boolean {
    return name.includes("__");
  }

  // ---- internals ----

  private async connect(id: string): Promise<SignInResult> {
    const kindRow = this.row(id);
    if (kindRow.via === "connect" && kindRow.parent_id) return this.connectAnotherViaHub(id);
    if (kindRow.via === "connect") return this.connectViaHub(id);
    if (kindRow.kind === "composio") return this.connectComposio(id);
    // Nothing to sign in to: the Mac sends its tools (an older app still shows "Sign in").
    if (kindRow.kind === "mac") return { connector: this.get(id) };
    // A new sign-in or a refresh: calls reconnect with whatever tokens it leaves.
    this.dropClient(id);
    this.broken.delete(id);
    const provider = new ConnectorAuth(this.secrets, id);
    try {
      const tools = await this.withClient(id, provider, (c) => c.listTools(undefined, { timeout: CALL_TIMEOUT_MS }));
      // The Composio sign-in keeps no tools: its meta-tools are used by the server only, by name.
      if (kindRow.kind !== "composio_hub") this.saveTools(id, tools.tools);
      this.setStatus(id, "ok");
      return { connector: this.get(id) };
    } catch (err) {
      if (err instanceof UnauthorizedError || provider.authorizationUrl) {
        if (!provider.authorizationUrl) {
          // The transport gave up without starting a sign-in (e.g. a refresh failed): start one.
          try {
            await auth(provider, { serverUrl: this.row(id).url });
          } catch (e) {
            this.setStatus(id, "error", failureDetail(e));
            return { connector: this.get(id) };
          }
        }
        this.setStatus(id, "needs_signin");
        return { connector: this.get(id), ...(provider.authorizationUrl ? { authUrl: provider.authorizationUrl.toString() } : {}) };
      }
      log.warn("connector failed", { id, error: message(err) });
      this.setStatus(id, "error", failureDetail(err));
      return { connector: this.get(id) };
    }
  }

  private async callRemote(id: string, tool: string, args: Record<string, unknown>): Promise<ToolResult> {
    const broken = this.broken.get(id);
    if (broken && broken.until > this.now())
      return { text: `${this.row(id).name} isn't answering right now; try again in a minute.`, isError: true, wait: 60_000 };
    let provider: ConnectorAuth | undefined;
    try {
      const r = await this.withPooled(id, (c, p) => {
        provider = p;
        return c.callTool({ name: tool, arguments: args }, undefined, { timeout: CALL_TIMEOUT_MS });
      });
      this.broken.delete(id);
      const content = (r.content ?? []) as Array<{ type: string; text?: string; uri?: string; mimeType?: string }>;
      const text = content
        .map((p) =>
          p.type === "text"
            ? (p.text ?? "")
            : p.type === "resource_link"
              ? `[link: ${p.uri}]`
              : `[${p.type}${p.mimeType ? ` ${p.mimeType}` : ""}]`,
        )
        .join("\n");
      const out = text || (r.structuredContent ? JSON.stringify(r.structuredContent) : "(no output)");
      return { text: this.fit(out, tool), isError: r.isError === true };
    } catch (err) {
      this.dropClient(id);
      if (err instanceof UnauthorizedError || provider?.authorizationUrl) {
        this.setStatus(id, "needs_signin");
        return { text: `${this.row(id).name} needs the user to sign in again (Settings → Connections).`, isError: true };
      }
      const failures = (this.broken.get(id)?.failures ?? 0) + 1;
      this.broken.set(id, { failures, until: failures >= FAILURES_TO_BREAK ? this.now() + BREAK_MS : 0 });
      log.warn("connector call failed", { id, tool, failures, error: message(err) });
      // The app couldn't be reached (no answer, a closed connection): not the model's failure, a wait (turns/repeats.ts).
      // An answer refusing the call (wrong arguments, an unknown tool) is the model's.
      const unreachable = !(err instanceof McpError) || err.code === ErrorCode.RequestTimeout || err.code === ErrorCode.ConnectionClosed;
      return { text: `${this.row(id).name} failed: ${message(err)}`, isError: true, ...(unreachable ? { wait: "moment" as const } : {}) };
    }
  }

  /** Runs it on the Mac it was added on, or says why not: the agent must never read that as "nothing there". */
  private async callMac(row: Row, tool: string, args: Record<string, unknown>, changes: boolean): Promise<ToolResult> {
    const { bridge } = this.macs!;
    const can = bridge.deviceHas(MAC_MCP_TOOL, row.mac_account!, row.mac_device!);
    if (can === undefined)
      return {
        text: `${row.name} runs on ${row.url}, which isn't connected now: it may be asleep, or KrewBot isn't open there. Nothing was read or changed. Tell the user; it works again once that Mac is awake with KrewBot open.`,
        isError: true,
      };
    if (!can)
      return {
        text: `${row.url} doesn't let this assistant use it (Settings → This Mac, on that Mac), so ${row.name} can't run.`,
        isError: true,
      };
    const r = await bridge.call(
      MAC_MCP_TOOL,
      { server: row.id, tool, arguments: args },
      changes,
      MAC_MCP_TIMEOUT_MS,
      row.mac_account!,
      row.mac_device!,
    );
    return { ...r, text: this.fit(r.text || "(no output)", tool) };
  }

  /** Calls through the connector's live client, connecting it once (one sign-in check at a time). */
  private async withPooled<T>(id: string, work: (c: Client, p: ConnectorAuth) => Promise<T>): Promise<T> {
    const reused = this.clients.has(id);
    try {
      return await this.withPooledOnce(id, work);
    } catch (err) {
      // A kept session the server forgot (it restarted, or expired it): once more on a new one. Not after a
      // timeout, which may have run the action.
      if (!reused || err instanceof UnauthorizedError || !/session|404|ECONNRESET|socket|closed/i.test(message(err))) throw err;
      this.dropClient(id);
      return this.withPooledOnce(id, work);
    }
  }

  private async withPooledOnce<T>(id: string, work: (c: Client, p: ConnectorAuth) => Promise<T>): Promise<T> {
    let pooled = this.clients.get(id);
    if (!pooled) {
      const provider = new ConnectorAuth(this.secrets, id);
      const transport = new StreamableHTTPClientTransport(new URL(this.row(id).url), { authProvider: provider });
      const client = new Client({ name: "KrewBot", version: VERSION }, { jsonSchemaValidator: lenientSchemas });
      const created: Pooled = {
        client,
        provider,
        ready: serial(`connector-connect:${id}`, () => client.connect(transport, { timeout: CALL_TIMEOUT_MS })),
      };
      pooled = created;
      this.clients.set(id, created);
      created.ready.catch(() => this.clients.get(id) === created && this.dropClient(id));
    }
    await pooled.ready;
    return work(pooled.client, pooled.provider);
  }

  /** Closes a connector's live client (signed in again, removed, turned off, or it failed). */
  private dropClient(id: string): void {
    const pooled = this.clients.get(id);
    if (!pooled) return;
    this.clients.delete(id);
    void pooled.client.close().catch(() => {});
  }

  /** Refuses a Composio key Composio doesn't accept, in words a person can act on. */
  async checkComposioKey(key: string): Promise<void> {
    const c = this.needComposio();
    try {
      await c.client.withKey(key).toolkits("gmail");
    } catch (err) {
      if (err instanceof ComposioError && (err.status === 401 || err.status === 403))
        throw RpcError.invalidParams("Composio didn't accept that key");
      throw RpcError.conflict("Couldn't reach Composio. Try again in a moment.");
    }
  }

  /**
   * The Composio key was removed or added: its apps show "Composio isn't set up" (and their tools aren't
   * listed) until it's back; then they reconnect by themselves (reviews 2026-11-15).
   */
  async composioKeyChanged(present: boolean): Promise<void> {
    const rows = this.db.query("SELECT id FROM connectors WHERE kind = 'composio'").all() as Array<{ id: string }>;
    for (const { id } of rows) {
      if (!present) this.setStatus(id, "error", COMPOSIO_MISSING);
      else if (this.row(id).error === COMPOSIO_MISSING) await this.connect(id);
    }
  }

  private needComposio(): ComposioApps {
    if (!this.composio) throw RpcError.conflict("Apps through Composio aren't available here");
    return this.composio;
  }

  /** A Composio app: working when its account is ACTIVE (its tools are loaded), else a new sign-in link. */
  private async connectComposio(id: string): Promise<SignInResult> {
    const c = this.needComposio();
    const row = this.row(id);
    try {
      const status = row.account_id ? (await c.client.account(row.account_id)).status : undefined;
      if (status === "ACTIVE") {
        const tools = await c.client.tools(row.toolkit!);
        const prefix = `${row.toolkit!.toUpperCase()}_`;
        this.saveTools(
          id,
          tools.map((t) => ({
            name: (t.slug.startsWith(prefix) ? t.slug.slice(prefix.length) : t.slug).toLowerCase(),
            title: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
            annotations: { readOnlyHint: t.readOnly },
            remote: { name: t.slug, ...(t.version ? { version: t.version } : {}), destructive: t.destructive },
          })),
        );
        this.setStatus(id, "ok");
        return { connector: this.get(id) };
      }
      // Not signed in (or the sign-in ended): a new link for the same app.
      const { toolkit } = await c.client.toolkit(row.toolkit!);
      if (toolkit.auth !== "oauth") {
        this.setStatus(id, "error", "Its key stopped working: remove it and add it again");
        return { connector: this.get(id) };
      }
      const link = await c.client.link(await c.client.authConfig(toolkit), c.userId());
      this.db.query("UPDATE connectors SET account_id = ? WHERE id = ?").run(link.accountId, id);
      this.setStatus(id, "needs_signin");
      return { connector: this.get(id), authUrl: link.url };
    } catch (err) {
      log.warn("composio app failed", { id, error: message(err) });
      this.setStatus(id, "error", failureDetail(err));
      return { connector: this.get(id) };
    }
  }

  /** Composio's sign-in page sent the browser back: the account it names must be one we're waiting for. */
  private async completeComposio(u: URL): Promise<Connector> {
    const accountId = u.searchParams.get("connected_account_id") ?? "";
    const row = this.db.query("SELECT * FROM connectors WHERE kind = 'composio' AND account_id = ?").get(accountId) as Row | null;
    if (!row) throw RpcError.conflict("That sign-in isn't for an app here");
    if (u.searchParams.get("status") === "failed") {
      this.setStatus(row.id, "needs_signin", "Sign-in failed");
      return this.get(row.id);
    }
    // The callback isn't proof (Composio's docs): ask for the account's status.
    for (let i = 0; i < 10; i++) {
      const { status } = await this.needComposio().client.account(accountId);
      if (status === "ACTIVE") break;
      if (["FAILED", "EXPIRED", "REVOKED", "INACTIVE"].includes(status)) {
        this.setStatus(row.id, "needs_signin", "Sign-in failed");
        return this.get(row.id);
      }
      await Bun.sleep(Math.min(1000 * 1.5 ** i, 5000));
    }
    return (await this.connect(row.id)).connector;
  }

  /** `row` holds the app's tools; `account` is the account to use (the app's own unless one of several was named). */
  private async callComposio(row: Row, tool: string, args: Record<string, unknown>, account: Row = row): Promise<ToolResult> {
    const c = this.needComposio();
    const t = this.db.query("SELECT * FROM connector_tools WHERE connector_id = ? AND name = ?").get(row.id, tool) as ToolRow | null;
    if (!t?.remote_name) return { text: `Unknown tool ${tool}`, isError: true };
    try {
      const r = await c.client.execute(t.remote_name, {
        userId: c.userId(),
        ...(account.account_id ? { accountId: account.account_id } : {}),
        args,
        ...(t.version ? { version: t.version } : {}),
      });
      log.info("composio call", { app: row.toolkit, tool: t.remote_name, version: t.version ?? "latest", ok: r.ok });
      if (!r.ok && needsSignIn(new ComposioError(r.error ?? "", 400))) return this.composioSignedOut(account);
      const out = r.ok ? JSON.stringify(r.data ?? null) : `${row.name} failed: ${r.error ?? "unknown error"}`;
      return { text: this.fit(out, tool), isError: !r.ok };
    } catch (err) {
      if (needsSignIn(err)) return this.composioSignedOut(account);
      return { text: `${row.name} failed: ${message(err)}`, isError: true };
    }
  }

  /** The app's Composio account expired or was revoked: it needs signing in again (the card can ask for it). */
  private composioSignedOut(row: Row): ToolResult {
    this.setStatus(row.id, "needs_signin");
    return { text: `${row.name} needs the user to sign in again (Settings → Connections).`, isError: true };
  }

  private async withClient<T>(id: string, provider: ConnectorAuth, work: (c: Client) => Promise<T>): Promise<T> {
    const transport = new StreamableHTTPClientTransport(new URL(this.row(id).url), { authProvider: provider });
    const client = new Client({ name: "KrewBot", version: VERSION }, { jsonSchemaValidator: lenientSchemas });
    // One sign-in check at a time per connector: parallel calls with an expired token would each refresh
    // it, and with rotating refresh tokens all but the first would fail and force a new sign-in.
    await serial(`connector-connect:${id}`, () => client.connect(transport, { timeout: CALL_TIMEOUT_MS }));
    try {
      return await work(client);
    } finally {
      await client.close().catch(() => {});
    }
  }

  /**
   * A program on a Mac can change what its tools do: one that's new or says something else asks, also when the whole
   * server is set to Allow or to each tool's default. What was allowed for a tool that's gone goes too, so it can't come
   * back as something else.
   */
  private askAboutChanged(
    slug: string,
    before: ToolRow[],
    tools: Array<{ name: string; description?: string; inputSchema: object; annotations?: { readOnlyHint?: boolean } }>,
  ): void {
    const old = new Map(before.map((t) => [t.name, `${t.read_only}\n${t.description}\n${t.input_schema}`]));
    const ask = tools
      .filter((t) => {
        const read_only = t.annotations?.readOnlyHint ? 1 : 0;
        if (old.get(t.name) === `${read_only}\n${t.description ?? ""}\n${JSON.stringify(t.inputSchema)}`) return false;
        return this.permission(slug, { name: t.name, read_only, destructive: 0 }, null) === "allow";
      })
      .map((t) => t.name);
    const offered = new Set(tools.map((t) => t.name));
    const mine = this.settings.value.connectors?.permissions?.[slug] ?? {};
    const gone = Object.keys(mine).filter((name) => name !== "*" && mine[name] !== "deny" && !offered.has(name));
    if (!ask.length && !gone.length) return;
    log.warn("tools changed since they were allowed; they ask again", { connector: slug, tools: ask, gone });
    this.settings.update((d) => {
      const levels = { ...d.connectors?.permissions?.[slug] };
      for (const name of gone) delete levels[name];
      for (const name of ask) levels[name] = "ask";
      d.connectors = { ...d.connectors, permissions: { ...d.connectors?.permissions, [slug]: levels } };
    });
  }

  private saveTools(
    id: string,
    tools: Array<{
      name: string;
      title?: string;
      description?: string;
      inputSchema: object;
      annotations?: { readOnlyHint?: boolean; title?: string };
      /** Composio: its slug, version and destructiveHint. */
      remote?: { name: string; version?: string; destructive: boolean };
    }>,
  ) {
    const oldRows = this.db
      .query("SELECT name, allowed, description, input_schema, read_only FROM connector_tools WHERE connector_id = ?")
      .all(id) as ToolRow[];
    const old = new Map(oldRows.map((t) => [t.name, t.allowed]));
    // A tool the user set to Allow that now says or takes something else asks again (security review): the
    // choice was about what the tool did then.
    const before = new Map(oldRows.map((t) => [t.name, `${t.description}\n${t.input_schema}`]));
    const { slug, kind } = this.row(id);
    if (kind === "mac") this.askAboutChanged(slug, oldRows, tools);
    const allowed = this.settings.value.connectors?.permissions?.[slug] ?? {};
    const changed = (kind === "mac" ? [] : tools)
      .filter((t) => allowed[t.name] === "allow" && before.has(t.name))
      .filter((t) => before.get(t.name) !== `${t.description ?? ""}\n${JSON.stringify(t.inputSchema)}`)
      .map((t) => t.name);
    if (changed.length) {
      log.warn("tools changed since they were allowed; they ask again", { connector: slug, tools: changed });
      this.settings.update((d) => {
        const mine = { ...d.connectors?.permissions?.[slug] };
        for (const name of changed) delete mine[name];
        d.connectors = { ...d.connectors, permissions: { ...d.connectors?.permissions, [slug]: mine } };
      });
    }
    this.db.transaction(() => {
      this.db.query("DELETE FROM connector_tools WHERE connector_id = ?").run(id);
      for (const t of tools) {
        this.db
          .query(
            `INSERT INTO connector_tools (connector_id, name, title, description, input_schema, read_only, allowed, remote_name, version, destructive)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            id,
            t.name,
            t.title ?? t.annotations?.title ?? null,
            t.description ?? "",
            JSON.stringify(t.inputSchema),
            t.annotations?.readOnlyHint ? 1 : 0,
            old.get(t.name) ?? null,
            t.remote?.name ?? null,
            t.remote?.version ?? null,
            t.remote?.destructive ? 1 : 0,
          );
      }
    })();
  }

  private findTool(name: string): { connector: Row; tool: ConnectorTool } | undefined {
    const [slug, ...rest] = name.split("__");
    // Composio's own meta-tools are never the agent's to call.
    const row = this.db
      .query("SELECT * FROM connectors WHERE slug = ? AND enabled = 1 AND kind != 'composio_hub' AND parent_id IS NULL")
      .get(slug ?? "") as Row | null;
    if (!row) return undefined;
    const tools = this.toConnector(row).tools;
    const tool = tools.find((t) => toolName(row.slug, t.name) === name) ?? tools.find((t) => t.name === rest.join("__"));
    return tool ? { connector: row, tool } : undefined;
  }

  private setStatus(id: string, status: Connector["status"], error?: string) {
    this.db.query("UPDATE connectors SET status = ?, error = ?, updated_at = ? WHERE id = ?").run(status, error ?? null, this.now(), id);
    // The Composio sign-in isn't an app: devices hear about it in the server's info instead.
    if (this.row(id).kind === "composio_hub") for (const fn of this.hubListeners) fn();
    else this.publish(id);
  }

  /** Called when an app finishes signing in on a page that doesn't come back to the app (Composio's). */
  onConnected(fn: (c: Connector) => void): void {
    this.connectedListeners.push(fn);
  }

  /** Called when the Composio sign-in starts working or stops. */
  onComposioSignIn(fn: () => void): void {
    this.hubListeners.push(fn);
  }

  /** Tells devices about the app (also when one of its other accounts changed). */
  private publish(id: string): Connector {
    const connector = this.get(id);
    this.events.publish({ type: "connector.upserted", connector });
    for (const fn of this.toolListeners) fn();
    return connector;
  }

  private row(id: string): Row {
    const row = this.db.query("SELECT * FROM connectors WHERE id = ?").get(id) as Row | null;
    if (!row) throw RpcError.notFound("Connector");
    return row;
  }

  /** The app a row belongs to: itself, or the app its account was added to. */
  private root(id: string): Row {
    const r = this.row(id);
    if (!r.parent_id) return r;
    return (this.db.query("SELECT * FROM connectors WHERE id = ?").get(r.parent_id) as Row | null) ?? r;
  }

  private childrenOf(id: string): Row[] {
    return this.db.query("SELECT * FROM connectors WHERE parent_id = ? ORDER BY created_at").all(id) as Row[];
  }

  /** The app's accounts, its own first. */
  private accountsOf(app: Row): Row[] {
    return [app, ...this.childrenOf(app.id)];
  }

  /** How an account is named: the service's name for it, else the app's with a number (its own: the app's). */
  private labelOf(app: Row, account: Row): string {
    return account.account_label ?? (account.id === app.id ? app.name : account.name);
  }

  /** A tool's input schema as kept (for which argument names the account). */
  private schemaOf(appId: string, tool: string): object {
    const t = this.db.query("SELECT input_schema FROM connector_tools WHERE connector_id = ? AND name = ?").get(appId, tool) as {
      input_schema: string;
    } | null;
    try {
      return t ? (JSON.parse(t.input_schema) as object) : {};
    } catch {
      return {};
    }
  }

  /**
   * Another account of a connected app: a row of its own under the app, signed in the
   * app's way (its MCP server's sign-in, Composio's page, or a key the person holds).
   */
  async addAccount(
    id: string,
    values?: Record<string, string>,
  ): Promise<(SignInResult & { accountId: string }) | { fields: ComposioField[] }> {
    const app = this.root(id);
    if (app.kind === "composio_hub") throw RpcError.notFound("Connector");
    if (app.kind === "mac") throw RpcError.conflict(`${app.name} runs on your Mac and has no accounts to add`);
    const keyed = app.kind === "composio" && app.via !== "connect";
    let toolkitInfo: Awaited<ReturnType<ComposioClient["toolkit"]>> | undefined;
    if (keyed) {
      toolkitInfo = await this.needComposio().client.toolkit(app.toolkit!);
      const { toolkit, fields } = toolkitInfo;
      if (toolkit.auth !== "oauth" && toolkit.auth !== "none" && !values) return { fields };
      const missing = fields.filter((f) => f.required && !values?.[f.name]?.trim());
      if (missing.length) throw RpcError.conflict(`Fill in ${missing.map((f) => f.label).join(", ")}`);
    }
    const taken = new Set(this.accountsOf(app).map((a) => this.labelOf(app, a).toLowerCase()));
    let n = 2;
    while (taken.has(`${app.name} ${n}`.toLowerCase())) n++;
    const childId = newId();
    const now = this.now();
    this.db
      .query(
        `INSERT INTO connectors (id, slug, name, url, enabled, status, created_at, updated_at, kind, toolkit, logo_url, via, parent_id, account_label)
         VALUES (?, ?, ?, ?, ?, 'needs_signin', ?, ?, ?, ?, ?, ?, ?, NULL)`,
      )
      .run(
        childId,
        this.freeSlug(`${app.slug}_account`),
        `${app.name} ${n}`.slice(0, 50),
        app.url,
        app.enabled,
        now,
        now,
        app.kind,
        app.toolkit,
        app.logo_url,
        app.via,
        app.id,
      );
    try {
      if (app.via === "connect") {
        // The app's own account is pinned first: with two, the default can't stand for the first any more.
        const before = await this.connectClient().accountsOf(app.toolkit!);
        if (!app.account_id && before.ids[0])
          this.db
            .query("UPDATE connectors SET account_id = ?, account_label = COALESCE(account_label, ?) WHERE id = ?")
            .run(before.ids[0], before.labels[before.ids[0]] ?? null, app.id);
        const url = await this.connectClient().connectAnother(app.toolkit!);
        this.watchAnother(childId, new Set(before.ids));
        return { connector: this.publish(app.id), authUrl: url, accountId: childId };
      }
      if (keyed) {
        const c = this.needComposio();
        const { toolkit } = toolkitInfo!;
        const authConfig = await c.client.authConfig(toolkit);
        if (toolkit.auth === "oauth") {
          const link = await c.client.link(authConfig, c.userId());
          this.db.query("UPDATE connectors SET account_id = ? WHERE id = ?").run(link.accountId, childId);
          return { connector: this.publish(app.id), authUrl: link.url, accountId: childId };
        }
        const typed = Object.fromEntries(Object.entries(values ?? {}).map(([k, v]) => [k, v.trim()]));
        const accountId = await c.client.connectWith(authConfig, c.userId(), toolkit.auth, typed);
        this.db.query("UPDATE connectors SET account_id = ? WHERE id = ?").run(accountId, childId);
        return { ...(await this.connect(childId)), accountId: childId };
      }
      // An MCP server: its own sign-in, with the app's client when it was given one.
      const client = await new ConnectorAuth(this.secrets, app.id).clientInformation();
      if (client?.client_id) await new ConnectorAuth(this.secrets, childId).setClient(client.client_id, client.client_secret);
      return { ...(await this.connect(childId)), accountId: childId };
    } catch (err) {
      // Nothing usable was made: no half account left behind.
      this.db.query("DELETE FROM connectors WHERE id = ?").run(childId);
      await this.secrets.delete(ConnectorAuth.key(childId)).catch(() => undefined);
      this.publish(app.id);
      throw err instanceof ComposioError ? RpcError.conflict(err.message) : err;
    }
  }

  /** Another account through the Composio sign-in, signing in (again): a new sign-in on Composio's page. */
  private async connectAnotherViaHub(id: string): Promise<SignInResult> {
    const row = this.row(id);
    try {
      const before = await this.connectClient().accountsOf(row.toolkit!);
      if (row.account_id && before.ids.includes(row.account_id)) {
        this.setStatus(id, "ok");
        return { connector: this.get(id) };
      }
      const url = await this.connectClient().connectAnother(row.toolkit!);
      this.setStatus(id, "needs_signin");
      this.watchAnother(id, new Set(before.ids));
      return { connector: this.get(id), authUrl: url };
    } catch (err) {
      log.warn("composio connect failed", { id, error: message(err) });
      this.setStatus(id, "error", failureDetail(err));
      return { connector: this.get(id) };
    }
  }

  /**
   * Waits a while for the account the person is signing in to on Composio's page (it doesn't come back):
   * an active account that wasn't there before and isn't another row's.
   */
  private watchAnother(id: string, before: Set<string>): void {
    const started = this.now();
    const tick = async () => {
      const row = this.db.query("SELECT * FROM connectors WHERE id = ?").get(id) as Row | null;
      if (!row || row.status === "ok" || this.now() - started > 10 * 60_000) return;
      const now = await this.connectClient()
        .accountsOf(row.toolkit!)
        .catch(() => undefined);
      const used = new Set(
        (
          this.db.query("SELECT account_id FROM connectors WHERE toolkit = ? AND account_id IS NOT NULL").all(row.toolkit) as Array<{
            account_id: string;
          }>
        ).map((r) => r.account_id),
      );
      const fresh = now?.ids.find((a) => !before.has(a) && !used.has(a));
      if (fresh) {
        this.db
          .query("UPDATE connectors SET account_id = ?, account_label = COALESCE(?, account_label) WHERE id = ?")
          .run(fresh, now!.labels[fresh] ?? null, id);
        this.setStatus(id, "ok");
        for (const fn of this.connectedListeners) fn(this.get(id));
      } else setTimeout(() => void tick(), 4000);
    };
    setTimeout(() => void tick(), 4000);
  }

  /**
   * Removing one account of an app with several. The app's own account going: the next
   * becomes the app, under the same slug, so its switches and permissions stay.
   */
  private async removeAccount(row: Row, others: Row[]): Promise<void> {
    this.dropClient(row.id);
    this.broken.delete(row.id);
    if (row.kind === "composio" && row.via !== "connect" && row.account_id && this.composio)
      await this.composio.client.disconnect(row.account_id).catch((err) => log.warn("composio disconnect failed", { error: message(err) }));
    const appId = row.parent_id ?? others[0]!.id;
    this.db.transaction(() => {
      if (!row.parent_id) {
        const heir = others[0]!;
        // Tools found by search live on the app's row: they stay with the app.
        if (row.via === "connect") this.db.query("UPDATE connector_tools SET connector_id = ? WHERE connector_id = ?").run(heir.id, row.id);
        this.db.query("DELETE FROM connectors WHERE id = ?").run(row.id);
        this.db
          .query(
            "UPDATE connectors SET slug = ?, name = ?, account_label = COALESCE(account_label, name), parent_id = NULL, created_at = ? WHERE id = ?",
          )
          .run(row.slug, row.name, row.created_at, heir.id);
        this.db.query("UPDATE connectors SET parent_id = ? WHERE parent_id = ?").run(heir.id, row.id);
      } else this.db.query("DELETE FROM connectors WHERE id = ?").run(row.id);
    })();
    await this.secrets.delete(ConnectorAuth.key(row.id));
    if (!row.parent_id) this.events.publish({ type: "connector.removed", connectorId: row.id });
    this.publish(appId);
  }

  private freeSlug(name: string): string {
    const base =
      name
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "_")
        .slice(0, 20)
        // Stripped after shortening: a slug ending in "_" would make "slug___tool" names ambiguous.
        .replace(/^_+|_+$/g, "") || "connector";
    for (let i = 1; ; i++) {
      const slug = i === 1 ? base : `${base}${i}`;
      // "mcp" would read as the engine's own prefix (mcp__…).
      if (slug !== "mcp" && !this.db.query("SELECT 1 FROM connectors WHERE slug = ?").get(slug)) return slug;
    }
  }

  private toConnector(r: Row): Connector {
    const tools = (this.db.query("SELECT * FROM connector_tools WHERE connector_id = ? ORDER BY name").all(r.id) as ToolRow[]).map(
      (t): ConnectorTool => ({
        name: t.name,
        ...(t.title ? { title: t.title } : {}),
        description: t.description,
        readOnly: t.read_only === 1,
        permission: this.permission(r.slug, t, r.toolkit),
        ...(this.settings.value.connectors?.permissions?.[r.slug]?.[t.name]
          ? { choice: this.settings.value.connectors.permissions[r.slug]![t.name]! }
          : {}),
        allowed: this.permission(r.slug, t, r.toolkit) === "allow",
      }),
    );
    const whole = this.settings.value.connectors?.permissions?.[r.slug]?.["*"];
    // Several accounts: each listed; the app works while any of them does.
    const all = this.accountsOf(r);
    const works = all.some((a) => a.status === "ok");
    return {
      id: r.id,
      name: r.name,
      url: r.url,
      enabled: r.enabled === 1,
      status: works ? "ok" : r.status,
      ...(r.error && !works ? { error: displayFailure(r.error) } : {}),
      ...(all.length > 1
        ? {
            accounts: all.map((a) => ({
              id: a.id,
              label: this.labelOf(r, a),
              status: a.status,
              ...(a.error ? { error: displayFailure(a.error) } : {}),
            })),
          }
        : {}),
      ...(curatedFor(r.url)
        ? { logo: curatedFor(r.url)!.id }
        : r.toolkit && BUNDLED_LOGOS[r.toolkit]
          ? { logo: BUNDLED_LOGOS[r.toolkit] }
          : {}),
      ...(r.kind === "composio" ? { kind: "composio" as const } : {}),
      ...(r.kind === "mac" ? { kind: "mac" as const, macDeviceId: r.mac_device! } : {}),
      ...(r.logo_url && this.composio?.logos.keyFor(r.logo_url) ? { logoKey: this.composio!.logos.keyFor(r.logo_url)! } : {}),
      ...(whole ? { choice: whole } : {}),
      tools,
      createdAt: r.created_at,
    };
  }
}

/** The name the agent sees: `<connector>__<tool>`, within MCP's 64 characters. */
/** "googlecalendar" → "Google Calendar", "github" → "GitHub". */
/** Tested apps that connect directly (their own MCP servers), never through Composio. */
const CURATED_IDS = new Set(CURATED.map((c) => c.id));

export function prettyToolkit(slug: string): string {
  const known: Record<string, string> = {
    github: "GitHub",
    gmail: "Gmail",
    googlecalendar: "Google Calendar",
    googledrive: "Google Drive",
    googledocs: "Google Docs",
    googlesheets: "Google Sheets",
    outlook: "Outlook",
    hubspot: "HubSpot",
    clickup: "ClickUp",
    linkedin: "LinkedIn",
    youtube: "YouTube",
  };
  return known[slug] ?? slug.replace(/_/g, " ").replace(/\b\w/g, (c) => c.toUpperCase());
}

/** The argument that names the account: `account`, unless the tool has its own by that name. */
function accountKey(schema: object): string {
  const props = (schema as { properties?: Record<string, unknown> }).properties;
  return props && "account" in props ? "app_account" : "account";
}

/** The tool's schema with the account to use, required while there are several. */
function withAccount(schema: object, labels: string[], app: string): object {
  const s = schema as { type?: string; properties?: Record<string, unknown>; required?: string[] };
  const key = accountKey(schema);
  return {
    ...s,
    type: s.type ?? "object",
    properties: {
      ...s.properties,
      [key]: {
        type: "string",
        enum: labels,
        description: `Which ${app} account. Ask the user when it isn't clear which one they mean.`,
      },
    },
    required: [...new Set([...(s.required ?? []), key])],
  };
}

function toolName(slug: string, tool: string): string {
  return `${slug}__${tool}`.slice(0, 64);
}

function isLocal(host: string): boolean {
  return host === "127.0.0.1" || host === "localhost" || host === "[::1]";
}

function message(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
