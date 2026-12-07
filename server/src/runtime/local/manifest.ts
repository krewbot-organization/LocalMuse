// Run on this Mac's model list as a signed manifest, so models and their safe settings change without an app release
// (docs/releasing.md, "Local models"). local-models.json is the source: built into the app as its list, and published
// by CI, signed with an Ed25519 key only CI holds, once per update channel. The server reads its Mac's channel's copy at
// launch and once a day, keeps the last good one, and ignores one whose signature fails. A manifest can change the
// list, each memory tier's pick and the fields below; never llama-server's flags nor the engine.
import { createPublicKey, verify } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../../core/log.ts";
import type { LocalModelSpec } from "./models.ts";

const log = logger("local-models");

/** The manifest's format; a newer one is ignored (an app from before it can't read it). */
export const MANIFEST_SCHEMA = 1;
/** The key CI signs the published manifests with (raw Ed25519 public key, base64). */
export const MANIFEST_PUBLIC_KEY = "dkl0lySZbN+CBYcDGxXRb5cGG/LI9Gkv/E5Sub8zTig=";
/** Where the Macs on a channel read it; the signature is the same address with `.sig`. */
export const MANIFEST_BASE_URL = "https://krewbot-updates.threenineosevenllc.workers.dev/models/llm/";
export const CHANNELS = ["dev", "beta", "prod"] as const;
/** How often it's read again, after the read at launch. */
export const REFRESH_MS = 24 * 60 * 60_000;

/** A memory tier: Macs with at least this much memory get this model, if it fits. */
export interface Tier {
  minMemoryGB: number;
  model: string;
}
export interface ModelList {
  models: LocalModelSpec[];
  tiers: Tier[];
}

/** A GGUF file name: one plain name, never a path. */
const FILE = /^[A-Za-z0-9][A-Za-z0-9_.+-]*\.gguf$/;
const VERSION = /^(\d+)\.(\d+)\.(\d+)/;

/** -1, 0 or 1. A pre-release counts as its version (1.2.0-dev.3 runs what 1.2.0 runs); "dev" (a build from source) is newest. */
export function compareVersions(a: string, b: string): number {
  const pa = a.match(VERSION)?.slice(1).map(Number);
  const pb = b.match(VERSION)?.slice(1).map(Number);
  if (!pa || !pb) return pa ? -1 : pb ? 1 : 0;
  for (let i = 0; i < 3; i++) if (pa[i] !== pb[i]) return pa[i]! < pb[i]! ? -1 : 1;
  return 0;
}

/**
 * A manifest's models and tiers, for an app at `appVersion`: only the fields known here are read (others are ignored);
 * an entry with a bad field is left out and named in `problems`, as is one for a newer app (`skipped`). Undefined
 * list: not a manifest this app can read.
 */
export function parseManifest(raw: unknown, appVersion: string): { list?: ModelList; problems: string[]; skipped: string[] } {
  const problems: string[] = [];
  const skipped: string[] = [];
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || !Array.isArray(o.models) || !Array.isArray(o.tiers))
    return { problems: ["not a manifest (no models or tiers)"], skipped };
  if (o.schema !== MANIFEST_SCHEMA) return { problems: [`schema ${String(o.schema)}, not ${MANIFEST_SCHEMA}`], skipped };
  const models: LocalModelSpec[] = [];
  const int = (v: unknown, min: number, max: number) => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;
  for (const [i, e] of (o.models as Array<Record<string, unknown>>).entries()) {
    const bad = (why: string) => problems.push(`models[${i}]${typeof e?.id === "string" ? ` (${e.id})` : ""}: ${why}`);
    if (!e || typeof e !== "object") {
      bad("not an object");
      continue;
    }
    if (typeof e.id !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(e.id)) bad("id: lowercase letters, digits, . _ -");
    else if (models.some((m) => m.id === e.id) || skipped.includes(e.id)) bad("id listed twice");
    else if (typeof e.name !== "string" || !e.name.trim()) bad("name: missing");
    else if (typeof e.file !== "string" || !FILE.test(e.file)) bad("file: one plain .gguf file name");
    else if (typeof e.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(e.sha256)) bad("sha256: 64 lowercase hex digits");
    else if (!int(e.sizeBytes, 1, 2 ** 45)) bad("sizeBytes: a whole number of bytes");
    else if (!int(e.minMemoryGB, 8, 4096)) bad("minMemoryGB: a whole number of GB");
    else if (!int(e.slots, 1, 8)) bad("slots: 1 to 8");
    else if (e.note !== undefined && typeof e.note !== "string") bad("note: text");
    else if (e.reasoning !== undefined && e.reasoning !== "off") bad('reasoning: "off" or left out');
    else if (typeof e.minApp !== "string" || !/^\d+\.\d+\.\d+$/.test(e.minApp)) bad("minApp: a version like 1.2.0");
    else if (compareVersions(e.minApp, appVersion) > 0) skipped.push(e.id);
    else
      models.push({
        id: e.id,
        name: e.name,
        file: e.file,
        sha256: e.sha256,
        sizeBytes: e.sizeBytes as number,
        minMemoryGB: e.minMemoryGB as number,
        slots: e.slots as number,
        ...(e.note ? { note: e.note } : {}),
        ...(e.reasoning ? { reasoning: "off" as const } : {}),
        minApp: e.minApp,
      });
  }
  const tiers: Tier[] = [];
  for (const [i, t] of (o.tiers as Array<Record<string, unknown>>).entries()) {
    if (!t || !int(t.minMemoryGB, 8, 4096) || typeof t.model !== "string") problems.push(`tiers[${i}]: minMemoryGB and model`);
    else if (tiers.some((x) => x.minMemoryGB === t.minMemoryGB)) problems.push(`tiers[${i}]: ${String(t.minMemoryGB)} GB listed twice`);
    else if (!models.some((m) => m.id === t.model) && !skipped.includes(t.model))
      problems.push(`tiers[${i}]: ${t.model} isn't a listed model`);
    else tiers.push({ minMemoryGB: t.minMemoryGB as number, model: t.model });
  }
  return { list: { models, tiers: tiers.sort((a, b) => a.minMemoryGB - b.minMemoryGB) }, problems, skipped };
}

/** Whether `signature` (base64) is the manifest key's Ed25519 signature of `text`'s bytes. */
export function verifyManifest(text: string, signature: string, publicKey: string = MANIFEST_PUBLIC_KEY): boolean {
  try {
    const key = createPublicKey({
      key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicKey, "base64").toString("base64url") },
      format: "jwk",
    });
    return verify(null, Buffer.from(text), key, Buffer.from(signature.trim(), "base64"));
  } catch {
    return false;
  }
}

/** The channel's manifest address: KREWBOT_LOCAL_MODEL_MANIFEST_URL (testing), else the channel's; none: no channel. */
export function manifestUrl(channel: string | undefined, env = process.env): string | undefined {
  if (env.KREWBOT_LOCAL_MODEL_MANIFEST_URL) return env.KREWBOT_LOCAL_MODEL_MANIFEST_URL;
  return (CHANNELS as readonly string[]).includes(channel ?? "") ? `${MANIFEST_BASE_URL}${channel}/manifest.json` : undefined;
}

export interface CatalogDeps {
  /** The models folder: the last good manifest and what's kept are saved there (catalog.json). */
  dir: string;
  builtIn: ModelList;
  appVersion: string;
  /** The manifest's address; none: only the built-in list (a build without an update channel, not a Mac). */
  url(): string | undefined;
  publicKey?: string;
  /** The model's file (or a part of it) is on this Mac. */
  downloaded(m: LocalModelSpec): boolean;
  /** The chosen model's id (settings.json model.model). */
  inUse(): string | undefined;
  changed(): void;
  fetch?: typeof fetch;
}

/** What catalog.json keeps. */
interface Saved {
  /** The last good manifest, byte for byte, and its signature: checked again when read. */
  manifest?: string;
  signature?: string;
  /** The model this Mac was given as its pick, never picked by hand: a newer pick is offered, not switched to. */
  default?: string;
  /** Models a newer manifest dropped that this Mac has: they keep working until deleted. */
  kept?: LocalModelSpec[];
}

/** The models this Mac can run: the channel's manifest (or the built-in list), plus the ones it dropped that are here. */
export class LocalModelCatalog {
  private saved: Saved = {};
  private fetched?: ModelList;
  private timer?: ReturnType<typeof setInterval>;
  /** catalog.json existed at launch (false: the first launch since it came). */
  readonly existed: boolean;

  constructor(private readonly d: CatalogDeps) {
    this.existed = existsSync(this.path);
    if (!this.existed) return;
    try {
      this.saved = JSON.parse(readFileSync(this.path, "utf8")) as Saved;
    } catch (err) {
      log.warn("catalog.json unreadable: using the built-in list", { error: String(err) });
    }
    if (this.saved.manifest && this.saved.signature) this.fetched = this.read(this.saved.manifest, this.saved.signature);
  }

  private get path() {
    return join(this.d.dir, "catalog.json");
  }

  /** The list in use: the manifest's, then any model it doesn't list that is on this Mac (kept or built-in). */
  list(): ModelList {
    const base = this.fetched ?? this.d.builtIn;
    const extra: LocalModelSpec[] = [];
    for (const m of [...(this.saved.kept ?? []), ...this.d.builtIn.models])
      if (![...base.models, ...extra].some((x) => x.id === m.id) && this.keeps(m)) extra.push(m);
    return { models: [...base.models, ...extra], tiers: base.tiers };
  }

  get default(): string | undefined {
    return this.saved.default;
  }

  /** The model chosen: KrewBot's pick for this Mac (`id`), or one picked by hand (undefined). */
  setDefault(id: string | undefined) {
    if (this.saved.default === id && existsSync(this.path)) return;
    this.saved.default = id;
    this.save();
  }

  /** Reads the manifest now, then once a day. */
  start() {
    if (!this.d.url()) return;
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
    this.timer.unref?.();
  }

  stop() {
    clearInterval(this.timer);
  }

  /** The channel's manifest, if it's signed by our key; on any failure the list in use stays. */
  async refresh(): Promise<void> {
    const url = this.d.url();
    if (!url) return;
    const fetchFn = this.d.fetch ?? fetch;
    let text: string, signature: string;
    try {
      const [m, s] = await Promise.all([url, `${url}.sig`].map((u) => fetchFn(u, { signal: AbortSignal.timeout(30_000) })));
      if (!m!.ok || !s!.ok) throw new Error(`HTTP ${m!.status}/${s!.status}`);
      [text, signature] = await Promise.all([m!.text(), s!.text()]);
    } catch (err) {
      log.info("couldn't read the model manifest; keeping the list in use", { error: String(err) });
      return;
    }
    if (text === this.saved.manifest) return;
    const list = this.read(text, signature);
    if (!list) return;
    // Models the new list drops stay for whoever has them (or has chosen one), until deleted.
    const before = this.list().models;
    const kept = before.filter((m) => !list.models.some((x) => x.id === m.id) && this.keeps(m));
    this.fetched = list;
    this.saved = { ...this.saved, manifest: text, signature, kept };
    this.save();
    log.info("model manifest updated", { models: list.models.map((m) => m.id) });
    this.d.changed();
  }

  /** A manifest's list, if its signature is good and this app can read it. */
  private read(text: string, signature: string): ModelList | undefined {
    if (!verifyManifest(text, signature, this.d.publicKey)) {
      log.warn("the model manifest's signature doesn't match: ignored");
      return undefined;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      log.warn("the model manifest isn't JSON: ignored");
      return undefined;
    }
    const { list, problems, skipped } = parseManifest(raw, this.d.appVersion);
    if (problems.length) log.warn("model manifest entries left out", { problems });
    if (skipped.length) log.info("model manifest entries for a newer app left out", { skipped });
    return list;
  }

  private keeps(m: LocalModelSpec) {
    return this.d.downloaded(m) || this.d.inUse() === m.id;
  }

  private save() {
    try {
      mkdirSync(this.d.dir, { recursive: true });
      writeFileSync(`${this.path}.tmp`, JSON.stringify(this.saved));
      renameSync(`${this.path}.tmp`, this.path);
    } catch (err) {
      log.warn("couldn't save catalog.json", { error: String(err) });
    }
  }
}
