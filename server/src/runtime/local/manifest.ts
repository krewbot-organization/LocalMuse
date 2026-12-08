// Run on this Mac's model list as a signed manifest, so models and their safe settings change without an app release
// (docs/releasing.md, "Local models"). local-models.json is the source: built into the app as its list, and published
// by CI, signed with an Ed25519 key only CI holds, once per update channel. The server reads its Mac's channel's copy at
// launch and once a day, keeps the last good one, and ignores one whose signature fails, that was signed for another
// channel, or that is older (a lower serial) than the one it has. A manifest can change the list, each memory tier's
// pick and the fields below; never llama-server's flags nor the engine.
import { createPublicKey, verify } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../../core/log.ts";
import type { LocalModelSpec } from "./models.ts";

const log = logger("local-models");

/** The manifest's format; a newer one is ignored (an app from before it can't read it). */
export const MANIFEST_SCHEMA = 1;
/**
 * The keys CI may sign the published manifests with (raw Ed25519 public keys, base64): the current one, then the next
 * one (empty until a rotation is prepared). A manifest signed by either is trusted, so the key can change without
 * Macs on an older app losing the list.
 */
export const MANIFEST_PUBLIC_KEYS: readonly string[] = ["dkl0lySZbN+CBYcDGxXRb5cGG/LI9Gkv/E5Sub8zTig=", ""];
/** Where the Macs on a channel read it; the signature is the same address with `.sig`. */
export const MANIFEST_BASE_URL = "https://krewbot-updates.threenineosevenllc.workers.dev/models/llm/";
export const CHANNELS = ["dev", "beta", "prod"] as const;
/** How often it's read again, after the read at launch. */
export const REFRESH_MS = 24 * 60 * 60_000;
/** After a read that failed (unreachable, a bad signature, an older or another channel's list): tried again this soon, doubling up to RETRY_MAX_MS. */
export const RETRY_MS = 5 * 60_000;
export const RETRY_MAX_MS = 60 * 60_000;

/** A memory tier: Macs with at least this much memory get this model, if it fits. */
export interface Tier {
  minMemoryGB: number;
  model: string;
}
export interface ModelList {
  models: LocalModelSpec[];
  tiers: Tier[];
  /** SHA-256s of model files that must never run again (a bad file published): refused to load, even when kept. */
  revoked?: string[];
}
/** A published manifest also says which channel it was signed for and its serial, which only goes up. */
export interface Manifest extends ModelList {
  channel?: (typeof CHANNELS)[number];
  serial?: number;
}

/** A GGUF file name: one plain name, never a path. */
const FILE = /^[A-Za-z0-9][A-Za-z0-9_.+-]*\.gguf$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** A release (1.2.0) or a pre-release (1.2.0-dev.3). */
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/;
const MIN_APP = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

/**
 * -1, 0 or 1, like semver: a pre-release comes before its release (1.2.0-dev.3 < 1.2.0, so it doesn't get what needs
 * 1.2.0), pre-releases compare by their dot-separated parts (numbers as numbers); "dev" (a build from source) is newest.
 */
export function compareVersions(a: string, b: string): number {
  const ma = a.match(VERSION);
  const mb = b.match(VERSION);
  if (!ma || !mb) return ma ? -1 : mb ? 1 : 0;
  for (let i = 1; i <= 3; i++) if (Number(ma[i]) !== Number(mb[i])) return Number(ma[i]) < Number(mb[i]) ? -1 : 1;
  const [pa, pb] = [ma[4], mb[4]];
  if (pa === pb) return 0;
  if (pa === undefined) return 1;
  if (pb === undefined) return -1;
  const xa = pa.split(".");
  const xb = pb.split(".");
  for (let i = 0; i < Math.max(xa.length, xb.length); i++) {
    const [x, y] = [xa[i], xb[i]];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    const [nx, ny] = [/^\d+$/.test(x) ? Number(x) : NaN, /^\d+$/.test(y) ? Number(y) : NaN];
    if (!Number.isNaN(nx) && !Number.isNaN(ny)) return nx < ny ? -1 : 1;
    if (!Number.isNaN(nx)) return -1;
    if (!Number.isNaN(ny)) return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

const int = (v: unknown, min: number, max: number) => Number.isSafeInteger(v) && (v as number) >= min && (v as number) <= max;

/**
 * One model entry, its known fields only (others are ignored), or why it can't be read. Shared by the manifest and
 * catalog.json's kept models, so what's on disk is held to the same rules as what's signed.
 */
export function parseModel(e: unknown): { model: LocalModelSpec } | { problem: string } {
  const o = e as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return { problem: "not an object" };
  if (typeof o.id !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(o.id)) return { problem: "id: lowercase letters, digits, . _ -" };
  if (typeof o.name !== "string" || !o.name.trim()) return { problem: "name: missing" };
  if (typeof o.file !== "string" || !FILE.test(o.file)) return { problem: "file: one plain .gguf file name" };
  if (typeof o.sha256 !== "string" || !SHA256.test(o.sha256)) return { problem: "sha256: 64 lowercase hex digits" };
  if (!int(o.sizeBytes, 1, 2 ** 45)) return { problem: "sizeBytes: a whole number of bytes" };
  if (!int(o.minMemoryGB, 8, 4096)) return { problem: "minMemoryGB: a whole number of GB" };
  if (!int(o.slots, 1, 8)) return { problem: "slots: 1 to 8" };
  if (o.bytesPerToken !== undefined && !int(o.bytesPerToken, 1000, 10_000_000))
    return { problem: "bytesPerToken: a whole number from 1000 to 10000000" };
  if (o.note !== undefined && typeof o.note !== "string") return { problem: "note: text" };
  if (o.reasoning !== undefined && o.reasoning !== "off") return { problem: 'reasoning: "off" or left out' };
  if (typeof o.minApp !== "string" || !MIN_APP.test(o.minApp)) return { problem: "minApp: a version like 1.2.0" };
  return {
    model: {
      id: o.id,
      name: o.name,
      file: o.file,
      sha256: o.sha256,
      sizeBytes: o.sizeBytes as number,
      minMemoryGB: o.minMemoryGB as number,
      slots: o.slots as number,
      ...(o.bytesPerToken !== undefined ? { bytesPerToken: o.bytesPerToken as number } : {}),
      ...(o.note ? { note: o.note } : {}),
      ...(o.reasoning ? { reasoning: "off" as const } : {}),
      minApp: o.minApp,
    },
  };
}

/**
 * A manifest's models and tiers, for an app at `appVersion`: only the fields known here are read (others are ignored);
 * an entry with a bad field, a file another entry has, or a revoked SHA-256 is left out and named in `problems`, as is
 * one for a newer app (`skipped`). Undefined list: not a manifest this app can read. `channel` and `serial` are read
 * when there (a published manifest has them; the repo's file doesn't).
 */
export function parseManifest(raw: unknown, appVersion: string): { list?: Manifest; problems: string[]; skipped: string[] } {
  const problems: string[] = [];
  const skipped: string[] = [];
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || !Array.isArray(o.models) || !Array.isArray(o.tiers))
    return { problems: ["not a manifest (no models or tiers)"], skipped };
  if (o.schema !== MANIFEST_SCHEMA) return { problems: [`schema ${String(o.schema)}, not ${MANIFEST_SCHEMA}`], skipped };
  const revoked: string[] = [];
  if (o.revoked !== undefined && !Array.isArray(o.revoked)) problems.push("revoked: a list of SHA-256s");
  for (const [i, sha] of (Array.isArray(o.revoked) ? (o.revoked as unknown[]) : []).entries()) {
    if (typeof sha === "string" && SHA256.test(sha)) revoked.push(sha);
    else problems.push(`revoked[${i}]: 64 lowercase hex digits`);
  }
  const models: LocalModelSpec[] = [];
  const files: string[] = [];
  for (const [i, e] of (o.models as unknown[]).entries()) {
    const id = (e as { id?: unknown } | null)?.id;
    const bad = (why: string) => problems.push(`models[${i}]${typeof id === "string" ? ` (${id})` : ""}: ${why}`);
    const r = parseModel(e);
    if ("problem" in r) {
      bad(r.problem);
      continue;
    }
    const m = r.model;
    if (models.some((x) => x.id === m.id) || skipped.includes(m.id)) bad("id listed twice");
    else if (files.includes(m.file)) bad("file: another entry has it");
    else if (revoked.includes(m.sha256)) bad("sha256: revoked");
    else {
      files.push(m.file);
      if (compareVersions(m.minApp!, appVersion) > 0) skipped.push(m.id);
      else models.push(m);
    }
  }
  const tiers: Tier[] = [];
  for (const [i, t] of (o.tiers as Array<Record<string, unknown>>).entries()) {
    if (!t || !int(t.minMemoryGB, 8, 4096) || typeof t.model !== "string") problems.push(`tiers[${i}]: minMemoryGB and model`);
    else if (tiers.some((x) => x.minMemoryGB === t.minMemoryGB)) problems.push(`tiers[${i}]: ${String(t.minMemoryGB)} GB listed twice`);
    else if (!models.some((m) => m.id === t.model) && !skipped.includes(t.model))
      problems.push(`tiers[${i}]: ${t.model} isn't a listed model`);
    else tiers.push({ minMemoryGB: t.minMemoryGB as number, model: t.model });
  }
  let channel: Manifest["channel"];
  if (o.channel !== undefined) {
    if ((CHANNELS as readonly unknown[]).includes(o.channel)) channel = o.channel as Manifest["channel"];
    else problems.push(`channel: dev, beta or prod, not ${String(o.channel)}`);
  }
  let serial: number | undefined;
  if (o.serial !== undefined) {
    if (int(o.serial, 1, Number.MAX_SAFE_INTEGER)) serial = o.serial as number;
    else problems.push("serial: a whole number above 0");
  }
  return {
    list: {
      models,
      tiers: tiers.sort((a, b) => a.minMemoryGB - b.minMemoryGB),
      ...(revoked.length ? { revoked } : {}),
      ...(channel ? { channel } : {}),
      ...(serial !== undefined ? { serial } : {}),
    },
    problems,
    skipped,
  };
}

/** Whether `signature` (base64) is an Ed25519 signature of `text`'s bytes by one of `publicKeys` (empty ones skipped). */
export function verifyManifest(text: string, signature: string, publicKeys: string | readonly string[] = MANIFEST_PUBLIC_KEYS): boolean {
  for (const publicKey of typeof publicKeys === "string" ? [publicKeys] : publicKeys) {
    if (!publicKey) continue;
    try {
      const key = createPublicKey({
        key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(publicKey, "base64").toString("base64url") },
        format: "jwk",
      });
      if (verify(null, Buffer.from(text), key, Buffer.from(signature.trim(), "base64"))) return true;
    } catch {
      // Not a key: the next one.
    }
  }
  return false;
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
  /** This Mac's update channel: only a manifest signed for it is read. */
  channel: string | undefined;
  /**
   * The manifest's address, when it should be read now: none for a build without an update channel, a server that
   * isn't a Mac, or a Mac that can't run a model and hasn't chosen one.
   */
  url(): string | undefined;
  publicKeys?: readonly string[];
  /** The model's file (or a part of it) is on this Mac. */
  downloaded(m: LocalModelSpec): boolean;
  /** The id of the model in use (settings.json model.model, or the pick it was given). */
  inUse(): string | undefined;
  /** Just before a newer list replaces the one in use. */
  beforeUpdate?(): void;
  changed(): void;
  fetch?: typeof fetch;
}

/** What catalog.json keeps. */
interface Saved {
  /** The last good manifest, byte for byte, and its signature: checked again when read. */
  manifest?: string;
  signature?: string;
  /** The channel and serial of the last manifest taken: an older one (lower serial) or another channel's is refused. */
  channel?: string;
  serial?: number;
  /** The model this Mac was given as its pick, never picked by hand: a newer pick is offered, not switched to. */
  default?: string;
  /** Models a newer manifest dropped (or changed the file of) that this Mac has: they keep working until deleted. */
  kept?: LocalModelSpec[];
  /** SHA-256s of the models the person chose here (Settings → Model): only those are ever downloaded. */
  approved?: string[];
  /**
   * settings.json's model.model ("" for none) when it was last taken as the person's choice: a value not seen yet
   * (set up by editing settings.json, or edited by hand) is a choice too.
   */
  settings?: string;
}

const sameFile = (a: LocalModelSpec, b: LocalModelSpec) => a.file === b.file && a.sha256 === b.sha256;

/** catalog.json's contents, held to the manifest's rules: anything that doesn't pass is dropped. */
function readSaved(raw: unknown): { saved: Saved; problems: string[] } {
  const problems: string[] = [];
  const o = raw as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return { saved: {}, problems: ["not an object"] };
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const kept: LocalModelSpec[] = [];
  for (const [i, e] of (Array.isArray(o.kept) ? (o.kept as unknown[]) : []).entries()) {
    const r = parseModel(e);
    if ("problem" in r) problems.push(`kept[${i}]: ${r.problem}`);
    else kept.push(r.model);
  }
  const approved = Array.isArray(o.approved)
    ? (o.approved as unknown[]).filter((x): x is string => typeof x === "string" && SHA256.test(x))
    : [];
  const saved: Saved = {
    ...(str(o.manifest) && str(o.signature) ? { manifest: str(o.manifest), signature: str(o.signature) } : {}),
    ...((CHANNELS as readonly unknown[]).includes(o.channel) ? { channel: o.channel as string } : {}),
    ...(int(o.serial, 1, Number.MAX_SAFE_INTEGER) ? { serial: o.serial as number } : {}),
    ...(str(o.default) ? { default: str(o.default) } : {}),
    ...(kept.length ? { kept } : {}),
    ...(approved.length ? { approved } : {}),
    ...(typeof o.settings === "string" ? { settings: o.settings } : {}),
  };
  return { saved, problems };
}

/** The models this Mac can run: the channel's manifest (or the built-in list), plus the ones it dropped that are here. */
export class LocalModelCatalog {
  private saved: Saved = {};
  private fetched?: Manifest;
  private timer?: ReturnType<typeof setTimeout>;
  private failures = 0;
  /** catalog.json existed at launch (false: the first launch since it came). */
  readonly existed: boolean;

  constructor(private readonly d: CatalogDeps) {
    this.existed = existsSync(this.path);
    if (!this.existed) return;
    try {
      const { saved, problems } = readSaved(JSON.parse(readFileSync(this.path, "utf8")));
      this.saved = saved;
      if (problems.length) log.warn("catalog.json: entries left out", { problems });
    } catch (err) {
      log.warn("catalog.json unreadable: using the built-in list", { error: String(err) });
    }
    // Another channel's list (the Mac moved channel): not this one's, nor is its serial.
    if (this.saved.channel !== undefined && this.saved.channel !== d.channel) {
      const { manifest: _m, signature: _s, channel: _c, serial: _n, ...rest } = this.saved;
      this.saved = rest;
    }
    if (this.saved.manifest && this.saved.signature) {
      const list = this.read(this.saved.manifest, this.saved.signature);
      if (list && list.channel === d.channel && list.serial === this.saved.serial) this.fetched = list;
    }
  }

  private get path() {
    return join(this.d.dir, "catalog.json");
  }

  /**
   * The list in use: the manifest's, then any model it doesn't list that is on this Mac (kept or built-in). A model
   * this Mac has whose file the manifest changed stays as it is here: the new file is another model, never a download.
   */
  list(): ModelList {
    const base = this.fetched ?? this.d.builtIn;
    const here = [...(this.saved.kept ?? []), ...this.d.builtIn.models];
    const models = base.models.map((m) => here.find((x) => x.id === m.id && !sameFile(x, m) && this.keeps(x)) ?? m);
    for (const m of here) if (!models.some((x) => x.id === m.id) && this.keeps(m)) models.push(m);
    return { models, tiers: base.tiers, revoked: base.revoked ?? [] };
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

  /** The person chose this file in Settings → Model: it may be downloaded. */
  approve(sha256: string) {
    if (this.approved(sha256)) return;
    this.saved.approved = [...(this.saved.approved ?? []), sha256];
    this.save();
  }

  /** Deleted (by the person, or as damaged): downloading it again needs choosing it again. */
  unapprove(sha256: string) {
    if (!this.approved(sha256)) return;
    this.saved.approved = this.saved.approved!.filter((x) => x !== sha256);
    this.save();
  }

  /** The settings value last taken as a choice (undefined: none yet). */
  get settingsSeen(): string | undefined {
    return this.saved.settings;
  }

  set settingsSeen(value: string | undefined) {
    if (this.saved.settings === value) return;
    this.saved.settings = value;
    this.save();
  }

  approved(sha256: string): boolean {
    return this.saved.approved?.includes(sha256) ?? false;
  }

  /** Reads the manifest now, then once a day; a read that fails is tried again in a few minutes. */
  start() {
    const run = async () => {
      const ok = await this.refresh();
      this.failures = ok ? 0 : this.failures + 1;
      const wait = ok ? REFRESH_MS : Math.min(RETRY_MS * 2 ** (this.failures - 1), RETRY_MAX_MS);
      this.timer = setTimeout(() => void run(), wait);
      this.timer.unref?.();
    };
    clearTimeout(this.timer);
    void run();
  }

  stop() {
    clearTimeout(this.timer);
  }

  /**
   * The channel's manifest, if it's signed by our key, for this channel and newer than the last one taken; on any
   * failure the list in use stays. False: it should be tried again soon.
   */
  async refresh(): Promise<boolean> {
    const url = this.d.url();
    if (!url) return true;
    const fetchFn = this.d.fetch ?? fetch;
    let text: string, signature: string;
    try {
      const [m, s] = await Promise.all([url, `${url}.sig`].map((u) => fetchFn(u, { signal: AbortSignal.timeout(30_000) })));
      if (!m!.ok || !s!.ok) throw new Error(`HTTP ${m!.status}/${s!.status}`);
      [text, signature] = await Promise.all([m!.text(), s!.text()]);
    } catch (err) {
      log.info("couldn't read the model manifest; keeping the list in use", { error: String(err) });
      return false;
    }
    if (text === this.saved.manifest) return true;
    const list = this.read(text, signature);
    if (!list) return false;
    if (list.channel !== this.d.channel) {
      log.warn("the model manifest is for another channel: ignored", { channel: list.channel, ours: this.d.channel });
      return false;
    }
    if (list.serial === undefined || (this.saved.serial !== undefined && list.serial <= this.saved.serial)) {
      log.warn("the model manifest is older than the one in use: ignored", { serial: list.serial, ours: this.saved.serial });
      return false;
    }
    this.d.beforeUpdate?.();
    // Models the new list drops, or whose file it changes, stay for whoever has them (or has chosen one), until deleted.
    const before = this.list().models;
    const kept = before.filter((m) => !list.models.some((x) => x.id === m.id && sameFile(x, m)) && this.keeps(m));
    this.fetched = list;
    this.saved = { ...this.saved, manifest: text, signature, channel: list.channel, serial: list.serial, kept };
    this.save();
    log.info("model manifest updated", { serial: list.serial, models: list.models.map((m) => m.id) });
    this.d.changed();
    return true;
  }

  /** A manifest's list, if its signature is good and this app can read it. */
  private read(text: string, signature: string): Manifest | undefined {
    if (!verifyManifest(text, signature, this.d.publicKeys)) {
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
      const tmp = `${this.path}.tmp`;
      const fd = openSync(tmp, "w");
      try {
        writeSync(fd, JSON.stringify(this.saved));
        // On disk before it replaces the old one: a power cut leaves one or the other, never an empty file.
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, this.path);
    } catch (err) {
      log.warn("couldn't save catalog.json", { error: String(err) });
    }
  }
}
