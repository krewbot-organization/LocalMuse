import { ApnsSender, type ApnsKey } from "../push/apns.ts";
import { existsSync } from "node:fs";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import { newId } from "../core/ids.ts";
import type { SecretStore } from "../secrets/secret-store.ts";
import type { CheckInSettings, ModelStatus } from "../protocol/models.ts";
import type { ProviderId } from "../runtime/providers.ts";
import { CHECK_IN_DEFAULTS, type SettingsData, type SettingsFile } from "./settings-file.ts";
import { drawAssistantName, isUnnamed, OLD_DEFAULT_NAME } from "./assistant-names.ts";
import { logger } from "../core/log.ts";

const log = logger("settings");

const MODEL_TOKEN = "model-token";
const TAVILY_KEY = "search-tavily-key";
const METRICS_TOKEN = "metrics-token";
const MODEL_SERVER_KEY = "model-server-key";
/** The user's Composio project key (design §15). */
const COMPOSIO_KEY = "composio";
const APNS_KEY = "apns-key";
/** The one-time generated name has been looked at (drawn, or the name was already someone's). */
const NAME_DRAWN = "assistant.nameDrawn";
/** A person (or the assistant at their request) set the name since names were generated; never replaced. */
const NAME_CHOSEN = "assistant.nameChosen";

export interface ModelSettings {
  provider?: ProviderId;
  /** opencode-integration: the OpenCode integration in use. */
  integration?: string;
  /** The main model; unset means the provider's default. */
  model?: string;
  fastModel?: string;
  /** What answers on a voice call (alpha voiceCalls); unset means the chats' model. */
  voiceModel?: string;
  status: ModelStatus;
  /**
   * What Claude Code runs on when no model is chosen, as it said in its last chat turn without one (the menu's
   * "Default (Claude Sonnet 5.5)", right whichever Claude Code ships). Claude subscription only; unknown until then.
   */
  engineDefault?: string;
}

type Listener = () => void;

/**
 * Server-wide settings (design §6, §7, §9). What the user chooses lives in settings.json (`file`), secrets
 * in the SecretStore, and the server's own state (its id, the first run, the model's status) in SQLite.
 */
export class Settings {
  private listeners = new Set<Listener>();

  constructor(
    private readonly db: Db,
    private readonly secrets: SecretStore,
    readonly file: SettingsFile,
    private readonly defaultName = OLD_DEFAULT_NAME,
  ) {
    if (!kvGet(db, "server.id")) kvSet(db, "server.id", newId());
    moveIntoFile(db, file);
    this.nameOnce();
    // Servers set up before the first run existed are already set up.
    if (kvGet(db, "setup.done") === undefined && file.value.model?.provider) kvSet(db, "setup.done", "1");
    file.onChange((next, prev) => {
      // Any change after the one-time draw is someone's choice (Settings, the account page, the assistant's
      // settings_update, a CLI rename or an edit of the file), so it's never replaced.
      if (next.assistantName !== prev.assistantName) kvSet(this.db, NAME_CHOSEN, "1");
      // A different model or provider hasn't been tried yet.
      if (JSON.stringify(next.model ?? {}) !== JSON.stringify(prev.model ?? {})) kvSet(this.db, "model.status", "unknown");
      this.changed();
    });
  }

  /** The first run finished (decisions of 2026-11-07): a model works and the assistant has greeted. */
  get setupDone(): boolean {
    return kvGet(this.db, "setup.done") === "1";
  }

  finishSetup() {
    kvSet(this.db, "setup.done", "1");
    this.changed();
  }

  get serverId(): string {
    return kvGet(this.db, "server.id")!;
  }

  get assistantName(): string {
    return this.file.value.assistantName ?? this.defaultName;
  }

  setAssistantName(name: string) {
    this.file.update((d) => void (d.assistantName = name.trim()));
  }

  /** A person chose the name (it's never replaced by a generated one). */
  get assistantNameChosen(): boolean {
    return kvGet(this.db, NAME_CHOSEN) === "1";
  }

  /**
   * Once per server: a new assistant, or one still called the old default ("KrewBot", or nothing),
   * gets a generated name at its first start on this version. A name someone gave is never touched. Skipped (and tried
   * again at the next start) while settings.json is invalid, so the person's file isn't overwritten with defaults; a
   * name the policy enforces is left alone.
   */
  private nameOnce() {
    if (kvGet(this.db, NAME_DRAWN)) return;
    if (!this.file.usable) return;
    if (!this.assistantNameChosen && isUnnamed(this.file.value.assistantName)) {
      try {
        const name = drawAssistantName();
        this.file.update((d) => void (d.assistantName = name));
        log.info("the assistant got a generated name", { name });
      } catch (e) {
        log.warn("couldn't give the assistant a generated name", { error: String(e) });
      }
    }
    kvSet(this.db, NAME_DRAWN, "1");
  }

  get fullAccess(): boolean {
    return this.file.value.fullAccess ?? false;
  }

  setFullAccess(enabled: boolean) {
    this.file.update((d) => void (d.fullAccess = enabled));
  }

  /** Conversations are shared with the KrewBot team (design §21): off unless the user turns it on. */
  get shareConversations(): boolean {
    return this.file.value.telemetry?.shareConversations ?? false;
  }

  /** The printed log is masked (design §21): on unless the user turns it off. */
  get maskLogs(): boolean {
    return this.file.value.logs?.mask ?? true;
  }

  /** Names in what's shared are also found by the on-device model, where it's installed (design §21): on unless turned off. */
  get nameModel(): boolean {
    return this.file.value.telemetry?.nameModel ?? true;
  }

  /** The assistant may offer bug reports (design §21): on unless turned off. */
  get bugReports(): boolean {
    return this.file.value.telemetry?.bugReports ?? true;
  }

  setBugReports(enabled: boolean) {
    this.file.update((d) => void (d.telemetry = { ...d.telemetry, bugReports: enabled }));
  }

  setShareConversations(enabled: boolean) {
    this.file.update((d) => void (d.telemetry = { ...d.telemetry, shareConversations: enabled }));
  }

  get model(): ModelSettings {
    const { provider, integration, model, fastModel, voiceModel } = this.file.value.model ?? {};
    const m: ModelSettings = {
      status: provider ? ((kvGet(this.db, "model.status") as ModelStatus) ?? "unknown") : "not_configured",
    };
    if (provider) m.provider = provider;
    if (provider === "opencode-integration" && integration) m.integration = integration;
    if (model) m.model = model;
    if (fastModel) m.fastModel = fastModel;
    if (voiceModel) m.voiceModel = voiceModel;
    const engineDefault = provider === "claude-subscription" ? kvGet(this.db, "model.engineDefault") : undefined;
    if (engineDefault) m.engineDefault = engineDefault;
    return m;
  }

  /** A chat turn ran on `model`: with no model chosen on the Claude subscription, that's Claude Code's default. */
  noteEngineModel(engine: string, model: string) {
    const { provider, model: chosen } = this.file.value.model ?? {};
    if (engine !== "claude" || provider !== "claude-subscription" || chosen) return;
    if (kvGet(this.db, "model.engineDefault") === model) return;
    kvSet(this.db, "model.engineDefault", model);
    this.changed();
  }

  /** A keyless provider (OpenCode's free models) takes no token; any stored one is kept for switching back. */
  async setModel(
    provider: ProviderId,
    token: string | undefined,
    opts: { model?: string; fastModel?: string; voiceModel?: string; integration?: string } = {},
  ) {
    if (token?.trim()) await this.secrets.set(MODEL_TOKEN, token.trim());
    kvSet(this.db, "model.status", "unknown");
    const model = {
      provider,
      ...(provider === "opencode-integration" && opts.integration ? { integration: opts.integration } : {}),
      model: opts.model?.trim() ?? "",
      fastModel: opts.fastModel?.trim() ?? "",
      // Kept only when given, like the other two: a model of another provider wouldn't run on this one.
      ...(opts.voiceModel?.trim() ? { voiceModel: opts.voiceModel.trim() } : {}),
      // The context layout isn't the model's: choosing a model keeps it.
      ...(this.file.value.model?.stableContext !== undefined ? { stableContext: this.file.value.model.stableContext } : {}),
      ...(this.file.value.model?.contextTools ? { contextTools: this.file.value.model.contextTools } : {}),
    };
    const same = JSON.stringify(this.file.value.model ?? {}) === JSON.stringify(model);
    this.file.update((d) => void (d.model = model));
    if (same) this.changed(); // a new token for the same model: still worth telling
  }

  modelToken(): Promise<string | undefined> {
    return this.secrets.get(MODEL_TOKEN);
  }

  /** The Tavily key, the web search fallback (feed-design.md, approved changes). */
  tavilyKey(): Promise<string | undefined> {
    return this.secrets.get(TAVILY_KEY);
  }

  get hasTavilyKey(): boolean {
    return kvGet(this.db, "search.tavily") === "1";
  }

  async setTavilyKey(key: string | undefined) {
    if (key) await this.secrets.set(TAVILY_KEY, key.trim());
    else await this.secrets.delete(TAVILY_KEY);
    kvSet(this.db, "search.tavily", key ? "1" : "");
    this.changed();
  }

  /** New chats get the stable model context (settings.json model.stableContext). */
  get stableContext(): boolean {
    return this.file.value.model?.stableContext ?? false;
  }

  /** How long a chat's engine process stays open after its last reply. */
  get keepOpenMinutes(): number {
    return this.file.value.model?.keepOpenMinutes ?? 5;
  }

  /** At most this many workers run at once, across chats. */
  get maxWorkers(): number {
    return this.file.value.workers?.max ?? 4;
  }

  /** settings.json's telemetry.metrics.url: where usage metrics are pushed, or undefined (off). */
  get metricsUrl(): string | undefined {
    return this.file.value.telemetry?.metrics?.url || undefined;
  }

  /** The bearer token for the metrics endpoint, if it needs one. */
  metricsToken(): Promise<string | undefined> {
    return this.secrets.get(METRICS_TOKEN);
  }

  async setMetricsToken(token: string | undefined) {
    if (token) await this.secrets.set(METRICS_TOKEN, token.trim());
    else await this.secrets.delete(METRICS_TOKEN);
  }

  /** Your model server's key (settings.json localModel.url), if it needs one. */
  modelServerKey(): Promise<string | undefined> {
    return this.secrets.get(MODEL_SERVER_KEY);
  }

  get hasModelServerKey(): boolean {
    return kvGet(this.db, "localModel.key") === "1";
  }

  /** Your model server's address and key; an empty url forgets both. */
  async setModelServer(url: string, key: string | undefined) {
    // No key given keeps the saved one for the same address; a new address never gets the old key.
    if (!url || key !== undefined || url !== this.file.value.localModel?.url) {
      if (url && key?.trim()) await this.secrets.set(MODEL_SERVER_KEY, key.trim());
      else await this.secrets.delete(MODEL_SERVER_KEY);
      kvSet(this.db, "localModel.key", url && key?.trim() ? "1" : "");
    }
    this.file.update((d) => {
      const { url: _, ...rest } = d.localModel ?? {};
      d.localModel = url ? { ...rest, url } : rest;
    });
    this.changed();
  }

  /** The Composio key: More apps come through the user's own Composio project (design §15). */
  composioKey(): Promise<string | undefined> {
    return this.secrets.get(COMPOSIO_KEY);
  }

  get hasComposioKey(): boolean {
    return kvGet(this.db, "apps.composio") === "1";
  }

  async setComposioKey(key: string | undefined) {
    if (key) await this.secrets.set(COMPOSIO_KEY, key.trim());
    else await this.secrets.delete(COMPOSIO_KEY);
    kvSet(this.db, "apps.composio", key ? "1" : "");
    this.changed();
  }

  /** This assistant's user id in the Composio project: random, made once. */
  composioUser(): string {
    let id = kvGet(this.db, "apps.composio-user");
    if (!id) {
      id = `krewbot-${newId()}`;
      kvSet(this.db, "apps.composio-user", id);
    }
    return id;
  }

  /** The APNs key for push notifications (design §16), or undefined when push isn't set up. */
  async apnsKey(): Promise<ApnsKey | undefined> {
    const p = this.file.value.push;
    if (!p) return undefined;
    const der = await this.secrets.get(APNS_KEY);
    if (!der) return undefined;
    const pem = `-----BEGIN PRIVATE KEY-----\n${der.match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----\n`;
    return { keyId: p.keyId, teamId: p.teamId, pem };
  }

  /** Stores the APNs key in the secrets store and its IDs in settings.json; no key turns push off. */
  async setApnsKey(key: ApnsKey | undefined) {
    if (key) {
      // Kept as one line (the key's bytes in base64): the macOS Keychain store takes no newlines.
      const der = ApnsSender.parseKey(key.pem).export({ type: "pkcs8", format: "der" }).toString("base64");
      await this.secrets.set(APNS_KEY, der);
      this.file.update((d) => void (d.push = { keyId: key.keyId, teamId: key.teamId }));
    } else {
      await this.secrets.delete(APNS_KEY);
      this.file.update((d) => void delete d.push);
    }
    this.changed();
  }

  get checkIn(): CheckInSettings {
    return { ...CHECK_IN_DEFAULTS, ...this.file.value.checkIn };
  }

  setCheckIn(change: Partial<CheckInSettings>): CheckInSettings {
    const next = { ...this.checkIn, ...change };
    if (next.startHour >= next.endHour) throw new Error("The check-in has to start before it ends");
    this.file.update((d) => void (d.checkIn = next));
    return next;
  }

  /** Called by the model proxy when the provider accepts or rejects the token. */
  setModelStatus(status: ModelStatus) {
    if (kvGet(this.db, "model.status") === status) return;
    kvSet(this.db, "model.status", status);
    this.changed();
  }

  onChange(l: Listener): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  private changed() {
    for (const l of this.listeners) l();
  }
}

/**
 * Servers from before settings.json kept these in SQLite: written to the file once, then removed there.
 * Only when the file doesn't exist yet, so a hand-written file always wins.
 */
const MOVED_KEYS = [
  "assistant.name",
  "model.provider",
  "model.model",
  "model.fastModel",
  "permissions.fullAccess",
  "checkIn",
  "skills.disabled",
];
/** Old keys of settings that are gone: dropped. */
const RETIRED_KV = ["google.client-id", "google.ios-client-id", "microsoft.client-id"];

function moveIntoFile(db: Db, file: SettingsFile) {
  const kv = Object.fromEntries(MOVED_KEYS.map((k) => [k, kvGet(db, k)]).filter(([, v]) => v !== undefined && v !== ""));
  for (const k of RETIRED_KV) db.query("DELETE FROM kv WHERE key = ?").run(k);
  if (!Object.keys(kv).length) return;
  if (!existsSync(file.path)) {
    const d: SettingsData = {};
    if (kv["assistant.name"]) d.assistantName = kv["assistant.name"];
    if (kv["model.provider"])
      d.model = { provider: kv["model.provider"] as ProviderId, model: kv["model.model"] ?? "", fastModel: kv["model.fastModel"] ?? "" };
    if (kv["permissions.fullAccess"]) d.fullAccess = kv["permissions.fullAccess"] === "1";
    if (kv.checkIn) d.checkIn = JSON.parse(kv.checkIn) as SettingsData["checkIn"];
    if (kv["skills.disabled"]) d.skills = { disabled: JSON.parse(kv["skills.disabled"]) as string[] };
    file.update((draft) => Object.assign(draft, d));
  }
  for (const k of MOVED_KEYS) db.query("DELETE FROM kv WHERE key = ?").run(k);
}
