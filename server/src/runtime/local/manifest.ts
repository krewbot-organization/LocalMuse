// Run on this Mac's model list as a signed manifest, so models and their safe settings change without an app release
// (docs/releasing.md, "Local models"). The list is published separately, signed with an Ed25519 key only its CI holds,
// once per update channel; the app has none built in. The server reads its Mac's channel's copy at
// launch and once a day, keeps the last good one, and ignores one whose signature fails, that was signed for another
// channel, or that is older (a lower serial) than the one it has. A manifest can change the list, each memory tier's
// pick and the fields below; never an engine's flags, and the engine only among the ones this app has (llama, ds4, lamq, omlx).
import { createPublicKey, verify } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../../core/log.ts";
import {
  CACHE_TYPES,
  CONTEXT_CHOICES,
  macOSVersion,
  modelFiles,
  type CacheType,
  type Chip,
  type DraftModel,
  type LocalModelSpec,
  type ModelPart,
  type ModelPlacement,
  type ModelSettings,
} from "./models.ts";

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
/**
 * Recommended's pick (the `recommended` section, beside `tiers`, which older apps read instead): Macs with at least
 * this much memory, and of this chip class when one is named, run this model with this context length.
 */
export interface RecommendedEntry {
  minMemoryGB: number;
  chip?: Chip;
  minMacOS?: string;
  model: string;
  context: number;
}
export interface ModelList {
  models: LocalModelSpec[];
  tiers: Tier[];
  recommended?: RecommendedEntry[];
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
/** An MLX model's file: a tar, unpacked with the model's others into its folder; one plain name, never a path. */
const TAR = /^[A-Za-z0-9][A-Za-z0-9_.+-]*\.tar$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** A release (1.2.0) or a pre-release (1.2.0-dev.3). */
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/;
const MIN_APP = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const CHIPS: readonly string[] = ["base", "pro", "max", "ultra"];
/** The context lengths a pick may give: the picker's own. */
const CONTEXTS: readonly unknown[] = CONTEXT_CHOICES;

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
const num = (v: unknown, min: number, max: number) => typeof v === "number" && Number.isFinite(v) && v >= min && v <= max;
/** A split GGUF's first file: llama-server finds part n beside it as <prefix>-0000n-of-0000N.gguf. */
const SPLIT = /^(.+)-00001-of-(\d{5})\.gguf$/;

/** A model's settings: its known keys only (others are ignored), each in range, or why not. */
function parseSettings(v: unknown): { settings: ModelSettings } | { problem: string } {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return { problem: "settings: an object" };
  const ranges = { temperature: [0, 2], topP: [0, 1], minP: [0, 1], presencePenalty: [-2, 2], draftPMin: [0, 1] } as const;
  const settings: ModelSettings = {};
  for (const [k, [min, max]] of Object.entries(ranges) as Array<[keyof typeof ranges, readonly [number, number]]>) {
    if (o[k] === undefined) continue;
    if (!num(o[k], min, max)) return { problem: `settings.${k}: a number from ${min} to ${max}` };
    settings[k] = o[k] as number;
  }
  if (o.topK !== undefined) {
    if (!int(o.topK, 0, 1000)) return { problem: "settings.topK: a whole number from 0 to 1000" };
    settings.topK = o.topK as number;
  }
  if (o.reasoning !== undefined) {
    if (o.reasoning !== "on" && o.reasoning !== "off") return { problem: 'settings.reasoning: "on" or "off"' };
    settings.reasoning = o.reasoning;
  }
  if (o.reasoningEffort !== undefined) {
    if (o.reasoningEffort !== "low" && o.reasoningEffort !== "medium" && o.reasoningEffort !== "high")
      return { problem: 'settings.reasoningEffort: "low", "medium" or "high"' };
    settings.reasoningEffort = o.reasoningEffort;
  }
  if (o.mtp !== undefined) {
    if (typeof o.mtp !== "boolean") return { problem: "settings.mtp: true or false" };
    settings.mtp = o.mtp;
  }
  if (o.draftMax !== undefined) {
    if (!int(o.draftMax, 1, 16)) return { problem: "settings.draftMax: a whole number from 1 to 16" };
    settings.draftMax = o.draftMax as number;
  }
  if (o.cacheType !== undefined) {
    if (!Object.hasOwn(CACHE_TYPES, o.cacheType as string)) return { problem: 'settings.cacheType: "f16", "q8_0" or "q4_0"' };
    settings.cacheType = o.cacheType as CacheType;
  }
  if (o.draftCacheType !== undefined) {
    if (!Object.hasOwn(CACHE_TYPES, o.draftCacheType as string)) return { problem: 'settings.draftCacheType: "f16", "q8_0" or "q4_0"' };
    settings.draftCacheType = o.draftCacheType as CacheType;
  }
  if (o.ubatch !== undefined) {
    const n = o.ubatch as number;
    if (!int(n, 32, 4096) || (n & (n - 1)) !== 0) return { problem: "settings.ubatch: a power of two from 32 to 4096" };
    settings.ubatch = n;
  }
  if (o.cpuMoeLayers !== undefined) {
    if (!int(o.cpuMoeLayers, 1, 128)) return { problem: "settings.cpuMoeLayers: a whole number from 1 to 128" };
    settings.cpuMoeLayers = o.cpuMoeLayers as number;
  }
  return { settings };
}

/** A model's placements by memory (models.ts ModelPlacement), above its own minimum; or why not. */
function parseByMemory(v: unknown, minMemoryGB: number): { byMemory: ModelPlacement[] } | { problem: string } {
  if (!Array.isArray(v) || v.length < 1 || v.length > 8) return { problem: "byMemory: a list of 1 to 8 placements" };
  const byMemory: ModelPlacement[] = [];
  for (const e of v as Array<Record<string, unknown>>) {
    if (!e || typeof e !== "object" || !int(e.minMemoryGB, minMemoryGB + 1, 4096))
      return { problem: "byMemory: each minMemoryGB a whole number of GB above the model's" };
    if (byMemory.some((p) => p.minMemoryGB === e.minMemoryGB)) return { problem: `byMemory: ${String(e.minMemoryGB)} GB listed twice` };
    if (!int(e.cpuMoeLayers, 0, 128)) return { problem: "byMemory: each cpuMoeLayers a whole number from 0 to 128" };
    if (e.gpuBytes !== undefined && !int(e.gpuBytes, 1, Number.MAX_SAFE_INTEGER))
      return { problem: "byMemory: gpuBytes a whole number of bytes" };
    byMemory.push({
      minMemoryGB: e.minMemoryGB as number,
      cpuMoeLayers: e.cpuMoeLayers as number,
      ...(e.gpuBytes !== undefined ? { gpuBytes: e.gpuBytes as number } : {}),
    });
  }
  return { byMemory };
}

/**
 * A split model's files after its first, in order, named as llama-server looks for them (an MLX model's: other tars,
 * named freely); or why not.
 */
function parseParts(v: unknown, file: string, archive: boolean): { parts: ModelPart[] } | { problem: string } {
  if (!Array.isArray(v) || v.length < 1 || v.length > 63) return { problem: "parts: a list of 1 to 63 files" };
  const split = file.match(SPLIT);
  if (!archive && (!split || Number(split[2]) !== v.length + 1))
    return { problem: `file: a split model's first file, ...-00001-of-${String(v.length + 1).padStart(5, "0")}.gguf` };
  const parts: ModelPart[] = [];
  for (const [i, p] of (v as Array<Record<string, unknown> | null>).entries()) {
    if (archive) {
      if (
        !p ||
        typeof p !== "object" ||
        typeof p.file !== "string" ||
        !TAR.test(p.file) ||
        p.file === file ||
        parts.some((x) => x.file === p.file)
      )
        return { problem: `parts[${i}].file: another plain .tar file name` };
    }
    const name = archive ? (p!.file as string) : `${split![1]}-${String(i + 2).padStart(5, "0")}-of-${split![2]}.gguf`;
    if (!p || typeof p !== "object" || p.file !== name) return { problem: `parts[${i}].file: ${name}` };
    if (typeof p.sha256 !== "string" || !SHA256.test(p.sha256)) return { problem: `parts[${i}].sha256: 64 lowercase hex digits` };
    if (!int(p.sizeBytes, 1, 2 ** 45)) return { problem: `parts[${i}].sizeBytes: a whole number of bytes` };
    if (p.gpu !== undefined && typeof p.gpu !== "boolean") return { problem: `parts[${i}].gpu: true or false` };
    parts.push({ file: name, sha256: p.sha256, sizeBytes: p.sizeBytes as number, ...(p.gpu === false ? { gpu: false as const } : {}) });
  }
  return { parts };
}

/** An MTP draft model's file, or why not. */
function parseDraft(v: unknown): { draft: DraftModel } | { problem: string } {
  const p = v as Record<string, unknown> | null;
  if (!p || typeof p !== "object" || Array.isArray(p)) return { problem: "draft: an object" };
  if (typeof p.file !== "string" || !FILE.test(p.file)) return { problem: "draft.file: one plain .gguf file name" };
  if (typeof p.sha256 !== "string" || !SHA256.test(p.sha256)) return { problem: "draft.sha256: 64 lowercase hex digits" };
  if (!int(p.sizeBytes, 1, 2 ** 45)) return { problem: "draft.sizeBytes: a whole number of bytes" };
  if (!int(p.bytesPerToken, 1, 10_000_000)) return { problem: "draft.bytesPerToken: a whole number from 1 to 10000000" };
  return { draft: { file: p.file, sha256: p.sha256, sizeBytes: p.sizeBytes as number, bytesPerToken: p.bytesPerToken as number } };
}

/** A ds4 model's vision encoder file, or why not. */
function parseVision(v: unknown): { vision: ModelPart } | { problem: string } {
  const p = v as Record<string, unknown> | null;
  if (!p || typeof p !== "object" || Array.isArray(p)) return { problem: "vision: an object" };
  if (typeof p.file !== "string" || !FILE.test(p.file)) return { problem: "vision.file: one plain .gguf file name" };
  if (typeof p.sha256 !== "string" || !SHA256.test(p.sha256)) return { problem: "vision.sha256: 64 lowercase hex digits" };
  if (!int(p.sizeBytes, 1, 2 ** 45)) return { problem: "vision.sizeBytes: a whole number of bytes" };
  return { vision: { file: p.file, sha256: p.sha256, sizeBytes: p.sizeBytes as number } };
}

/**
 * One model entry, its known fields only (others are ignored), or why it can't be read. Shared by the manifest and
 * catalog.json's kept models, so what's on disk is held to the same rules as what's signed.
 */
export function parseModel(e: unknown): { model: LocalModelSpec } | { problem: string } {
  const o = e as Record<string, unknown> | null;
  if (!o || typeof o !== "object" || Array.isArray(o)) return { problem: "not an object" };
  if (typeof o.id !== "string" || !/^[a-z0-9][a-z0-9._-]*$/.test(o.id)) return { problem: "id: lowercase letters, digits, . _ -" };
  if (typeof o.name !== "string" || !o.name.trim()) return { problem: "name: missing" };
  if (o.engine !== undefined && o.engine !== "llama" && o.engine !== "ds4" && o.engine !== "lamq" && o.engine !== "omlx")
    return { problem: 'engine: "llama", "ds4", "lamq" or "omlx"' };
  const omlx = o.engine === "omlx";
  for (const field of ["trustRemoteCode", "pleOffload"]) {
    if (o[field] !== undefined && (!omlx || typeof o[field] !== "boolean")) return { problem: field + ": oMLX boolean only" };
  }
  if (o.treeSha256 !== undefined && (!omlx || typeof o.treeSha256 !== "string" || !SHA256.test(o.treeSha256)))
    return { problem: "treeSha256: oMLX SHA-256 only" };
  if (o.maxContext !== undefined && !CONTEXTS.includes(o.maxContext)) return { problem: "maxContext: one of the context choices" };
  const archive = o.engine === "lamq" || omlx;
  if (typeof o.file !== "string" || !(archive ? TAR : FILE).test(o.file))
    return { problem: archive ? "file: one plain .tar file name" : "file: one plain .gguf file name" };
  if (typeof o.sha256 !== "string" || !SHA256.test(o.sha256)) return { problem: "sha256: 64 lowercase hex digits" };
  if (!int(o.sizeBytes, 1, 2 ** 45)) return { problem: "sizeBytes: a whole number of bytes" };
  if (!int(o.minMemoryGB, 8, 4096)) return { problem: "minMemoryGB: a whole number of GB" };
  if (!int(o.slots, 1, 8)) return { problem: "slots: 1 to 8" };
  const slotsByContext: LocalModelSpec["slotsByContext"] = [];
  if (o.slotsByContext !== undefined) {
    if (!omlx || !Array.isArray(o.slotsByContext) || !o.slotsByContext.length || o.slotsByContext.length > CONTEXTS.length)
      return { problem: "slotsByContext: expected supported oMLX windows" };
    for (const entry of o.slotsByContext as Array<Record<string, unknown>>) {
      if (
        !entry ||
        !CONTEXTS.includes(entry.context) ||
        (entry.context as number) > ((o.maxContext as number | undefined) ?? 65536) ||
        !int(entry.slots, 1, 8)
      )
        return { problem: "slotsByContext: expected a supported context and 1 to 8 slots" };
      if (slotsByContext.some((c) => c.context === entry.context)) return { problem: "slotsByContext: duplicate window" };
      slotsByContext.push({ context: entry.context as number, slots: entry.slots as number });
    }
  }
  const slotsByMemory: LocalModelSpec["slotsByMemory"] = [];
  if (o.slotsByMemory !== undefined) {
    if (!omlx || !Array.isArray(o.slotsByMemory) || !o.slotsByMemory.length || o.slotsByMemory.length > 8)
      return { problem: "slotsByMemory: 1 to 8 oMLX tiers" };
    for (const tier of o.slotsByMemory as Array<Record<string, unknown>>) {
      if (!tier || !int(tier.minMemoryGB, (o.minMemoryGB as number) + 1, 4096) || !int(tier.slots, 1, 8))
        return { problem: "slotsByMemory: expected a higher memory tier and 1 to 8 slots" };
      if (slotsByMemory.some((t) => t.minMemoryGB === tier.minMemoryGB)) return { problem: "slotsByMemory: duplicate memory tier" };
      slotsByMemory.push({ minMemoryGB: tier.minMemoryGB as number, slots: tier.slots as number });
    }
  }
  // lamq serves one request at a time with our flags (its prompt snapshots and q8_0 cache turn its batching off).
  if (o.engine === "lamq" && o.slots !== 1) return { problem: "slots: 1 for a lamq model (it serves one request at a time)" };
  if (o.bytesPerToken !== undefined && !int(o.bytesPerToken, 1000, 10_000_000))
    return { problem: "bytesPerToken: a whole number from 1000 to 10000000" };
  if (o.note !== undefined && typeof o.note !== "string") return { problem: "note: text" };
  if (o.reasoning !== undefined && o.reasoning !== "off") return { problem: 'reasoning: "off" or left out' };
  if (typeof o.minApp !== "string" || !MIN_APP.test(o.minApp)) return { problem: "minApp: a version like 1.2.0" };
  if (o.gpuBytes !== undefined && !int(o.gpuBytes, 1, Number.MAX_SAFE_INTEGER)) return { problem: "gpuBytes: a whole number of bytes" };
  const parts = o.parts === undefined ? undefined : parseParts(o.parts, o.file, archive);
  if (parts && "problem" in parts) return parts;
  const settings = o.settings === undefined ? undefined : parseSettings(o.settings);
  if (settings && "problem" in settings) return settings;
  if (settings?.settings.cacheType && (o.engine === "ds4" || archive)) return { problem: "settings.cacheType: llama-server models only" };
  if (o.draft !== undefined && o.engine === "ds4") return { problem: "draft: llama-server models only (ds4 has settings.mtp)" };
  if (o.draft !== undefined && archive) return { problem: "draft: llama-server models only" };
  const draft = o.draft === undefined ? undefined : parseDraft(o.draft);
  if (draft && "problem" in draft) return draft;
  if (draft && [o.file, ...(parts?.parts ?? []).map((p) => p.file)].includes(draft.draft.file))
    return { problem: "draft.file: the model's own file" };
  if (
    o.chatTemplate !== undefined &&
    (o.engine === "ds4" || archive || typeof o.chatTemplate !== "string" || !o.chatTemplate || o.chatTemplate.length > 65_536)
  )
    return { problem: "chatTemplate: a llama-server model's template, up to 64 KiB of text" };
  if (o.byMemory !== undefined && (o.engine === "ds4" || archive)) return { problem: "byMemory: llama-server models only" };
  const byMemory = o.byMemory === undefined ? undefined : parseByMemory(o.byMemory, o.minMemoryGB as number);
  if (byMemory && "problem" in byMemory) return byMemory;
  if (o.vision !== undefined && o.engine !== "ds4") return { problem: "vision: ds4-server models only" };
  const vision = o.vision === undefined ? undefined : parseVision(o.vision);
  if (vision && "problem" in vision) return vision;
  if (vision && [o.file, ...(parts?.parts ?? []).map((p) => p.file)].includes(vision.vision.file))
    return { problem: "vision.file: the model's own file" };
  return {
    model: {
      id: o.id,
      name: o.name,
      file: o.file,
      sha256: o.sha256,
      sizeBytes: o.sizeBytes as number,
      minMemoryGB: o.minMemoryGB as number,
      slots: o.slots as number,
      ...(slotsByContext.length ? { slotsByContext } : {}),
      ...(slotsByMemory.length ? { slotsByMemory } : {}),
      ...(o.bytesPerToken !== undefined ? { bytesPerToken: o.bytesPerToken as number } : {}),
      ...(o.note ? { note: o.note } : {}),
      ...(o.reasoning ? { reasoning: "off" as const } : {}),
      minApp: o.minApp,
      ...(parts ? { parts: parts.parts } : {}),
      ...(settings && Object.keys(settings.settings).length ? { settings: settings.settings } : {}),
      ...(o.engine === "ds4" || archive ? { engine: o.engine as "ds4" | "lamq" | "omlx" } : {}),
      ...(o.trustRemoteCode === true ? { trustRemoteCode: true } : {}),
      // oMLX's is 64K unless the list says; another engine's, the list's or none (memory alone bounds it).
      ...(omlx || o.maxContext !== undefined ? { maxContext: (o.maxContext as number | undefined) ?? 65536 } : {}),
      ...(o.pleOffload === true ? { pleOffload: true } : {}),
      ...(typeof o.treeSha256 === "string" ? { treeSha256: o.treeSha256 } : {}),
      ...(o.gpuBytes !== undefined ? { gpuBytes: o.gpuBytes as number } : {}),
      ...(draft ? { draft: draft.draft } : {}),
      ...(o.chatTemplate ? { chatTemplate: o.chatTemplate as string } : {}),
      ...(byMemory ? { byMemory: byMemory.byMemory } : {}),
      ...(vision ? { vision: vision.vision } : {}),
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
    else if (modelFiles(m).some((f) => files.includes(f.file))) bad("file: another entry has it");
    else if (modelFiles(m).some((f) => revoked.includes(f.sha256))) bad("sha256: revoked");
    else {
      files.push(...modelFiles(m).map((f) => f.file));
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
  const recommended: RecommendedEntry[] = [];
  if (o.recommended !== undefined && !Array.isArray(o.recommended)) problems.push("recommended: a list of picks");
  for (const [i, e] of (Array.isArray(o.recommended) ? (o.recommended as Array<Record<string, unknown>>) : []).entries()) {
    if (!e || !int(e.minMemoryGB, 8, 4096) || typeof e.model !== "string") problems.push(`recommended[${i}]: minMemoryGB and model`);
    else if (e.chip !== undefined && !CHIPS.includes(e.chip as string)) problems.push(`recommended[${i}]: chip is base, pro, max or ultra`);
    else if (e.minMacOS !== undefined && !macOSVersion(e.minMacOS))
      problems.push(`recommended[${i}]: minMacOS must be major.minor or major.minor.patch`);
    else if (!CONTEXTS.includes(e.context)) problems.push(`recommended[${i}]: context is 32768, 49152, 65536 or 131072`);
    else if (
      recommended.some((x) => x.minMemoryGB === e.minMemoryGB && x.chip === e.chip && macOSVersion(x.minMacOS) === macOSVersion(e.minMacOS))
    )
      problems.push(
        `recommended[${i}]: ${String(e.minMemoryGB)} GB${e.chip ? ` ${String(e.chip)}` : ""}${e.minMacOS ? ` macOS ${String(e.minMacOS)}` : ""} listed twice`,
      );
    else if (!models.some((m) => m.id === e.model) && !skipped.includes(e.model))
      problems.push(`recommended[${i}]: ${e.model} isn't a listed model`);
    else
      recommended.push({
        minMemoryGB: e.minMemoryGB as number,
        ...(e.chip ? { chip: e.chip as Chip } : {}),
        ...(e.minMacOS ? { minMacOS: e.minMacOS as string } : {}),
        model: e.model,
        context: e.context as number,
      });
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
      ...(recommended.length ? { recommended } : {}),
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
  /** The id of the pick Recommended runs (`following`'s); older servers run it with model.model empty. None in Advanced. */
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
  /**
   * Recommended (model.model empty) or Advanced (a model named), as last taken; none yet: the Mac hasn't been
   * sorted into one (a Mac from before the modes is, once, at its first launch with them).
   */
  mode?: "recommended" | "advanced";
  /** When Recommended was chosen: the consent to download and delete its models on their own. Only while Recommended. */
  consentAt?: number;
  /** Each model file's origin by SHA-256: downloaded by Recommended ("auto") or chosen by hand ("chosen", for good). */
  origins?: Record<string, "auto" | "chosen">;
  /** The pick Recommended runs (`default` is its id, for older apps' servers). */
  following?: Followed;
  /** A newer pick being downloaded in the background, then switched to when the Mac is quiet. */
  next?: Followed & { failures?: number };
  /** Picks Recommended ran before: deleted once the next one served a call (`until` unset) and 7 days passed. */
  retired?: Array<{ file: string; sha256: string; until?: number }>;
  /** When Recommended last tried switching to a newer pick: at most once a day. */
  switchedAt?: number;
}

/** A pick, as catalog.json keeps it: matched to the list by its file and SHA-256, never by id alone. */
export interface Followed {
  id: string;
  file: string;
  sha256: string;
  context: number;
}

export const sameFile = (a: { file: string; sha256: string }, b: { file: string; sha256: string }) =>
  a.file === b.file && a.sha256 === b.sha256;
/** A pick from catalog.json, its known fields only, or undefined. */
const readFollowed = (v: unknown): Followed | undefined => {
  const o = v as Record<string, unknown> | null;
  if (!o || typeof o.id !== "string" || typeof o.file !== "string" || (!FILE.test(o.file) && !TAR.test(o.file))) return undefined;
  if (typeof o.sha256 !== "string" || !SHA256.test(o.sha256) || !CONTEXTS.includes(o.context)) return undefined;
  return { id: o.id, file: o.file, sha256: o.sha256, context: o.context as number };
};
const time = (v: unknown) => int(v, 0, Number.MAX_SAFE_INTEGER);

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
    ...(o.mode === "recommended" || o.mode === "advanced" ? { mode: o.mode } : {}),
    ...(time(o.consentAt) ? { consentAt: o.consentAt as number } : {}),
    ...(o.origins && typeof o.origins === "object" && !Array.isArray(o.origins)
      ? {
          origins: Object.fromEntries(
            Object.entries(o.origins).filter(([sha, v]) => SHA256.test(sha) && (v === "auto" || v === "chosen")),
          ) as Saved["origins"],
        }
      : {}),
    ...(readFollowed(o.following) ? { following: readFollowed(o.following) } : {}),
    ...(readFollowed(o.next)
      ? {
          next: {
            ...readFollowed(o.next)!,
            ...(int((o.next as { failures?: unknown }).failures, 1, 1000) ? { failures: (o.next as { failures: number }).failures } : {}),
          },
        }
      : {}),
    ...(Array.isArray(o.retired)
      ? {
          retired: (o.retired as Array<Record<string, unknown>>).flatMap((r) =>
            r &&
            typeof r.file === "string" &&
            (FILE.test(r.file) || TAR.test(r.file)) &&
            typeof r.sha256 === "string" &&
            SHA256.test(r.sha256)
              ? [{ file: r.file, sha256: r.sha256, ...(time(r.until) ? { until: r.until as number } : {}) }]
              : [],
          ),
        }
      : {}),
    ...(time(o.switchedAt) ? { switchedAt: o.switchedAt as number } : {}),
  };
  return { saved, problems };
}

/** The models this Mac can run: the channel's manifest (none until one is read), plus the ones it dropped that are here. */
export class LocalModelCatalog {
  private saved: Saved = {};
  private fetched?: Manifest;
  private timer?: ReturnType<typeof setTimeout>;
  private failures = 0;
  /** catalog.json existed at launch (false: the first launch since it came). */
  readonly existed: boolean;
  /** catalog.json existed but couldn't be read: what this Mac ran isn't known. */
  readonly lost: boolean = false;

  constructor(private readonly d: CatalogDeps) {
    this.existed = existsSync(this.path);
    if (!this.existed) return;
    try {
      const { saved, problems } = readSaved(JSON.parse(readFileSync(this.path, "utf8")));
      this.saved = saved;
      if (problems.length) log.warn("catalog.json: entries left out", { problems });
    } catch (err) {
      this.lost = true;
      log.warn("catalog.json unreadable: no model list until the manifest is read", { error: String(err) });
    }
    // Another channel's list (the Mac moved channel): not this one's, nor is its serial. Its models on this Mac (or
    // the pick it runs) stay, as a dropped model does: moving channel never changes or downloads the model.
    if (this.saved.channel !== undefined && this.saved.channel !== d.channel) {
      const { manifest, signature, channel: _c, serial: _n, ...rest } = this.saved;
      const old = manifest && signature ? this.read(manifest, signature) : undefined;
      const kept = [...(rest.kept ?? [])];
      for (const m of old?.models ?? []) if ((d.downloaded(m) || m.id === rest.default) && !kept.some((k) => k.id === m.id)) kept.push(m);
      this.saved = { ...rest, ...(kept.length ? { kept } : {}) };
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
   * The list in use: the manifest's, then any model it doesn't list that is on this Mac (kept). A model
   * this Mac has whose file the manifest changed stays as it is here: the new file is another model, never a download.
   */
  list(): ModelList {
    const base = this.fetched ?? this.d.builtIn;
    const here = [...(this.saved.kept ?? []), ...this.d.builtIn.models];
    const models = base.models.map((m) => here.find((x) => x.id === m.id && !sameFile(x, m) && this.keeps(x)) ?? m);
    for (const m of here) if (!models.some((x) => x.id === m.id) && this.keeps(m)) models.push(m);
    return { models, tiers: base.tiers, ...(base.recommended ? { recommended: base.recommended } : {}), revoked: base.revoked ?? [] };
  }

  /** Kept records alone are never authority to run model code. Recheck after a channel change or refresh. */
  authorizes(m: LocalModelSpec): boolean {
    return this.fetched?.models.some((entry) => entry.engine === "omlx" && JSON.stringify(entry) === JSON.stringify(m)) ?? false;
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

  /** The SHA-256s chosen to download. */
  get approvedFiles(): readonly string[] {
    return this.saved.approved ?? [];
  }

  approved(sha256: string): boolean {
    return this.saved.approved?.includes(sha256) ?? false;
  }

  /** Recommended's record: its mode, consent, the picks it follows and the files it may delete. */
  get auto(): Readonly<Pick<Saved, "mode" | "consentAt" | "origins" | "following" | "next" | "retired" | "switchedAt">> {
    return this.saved;
  }

  /** Changes Recommended's record (a key set to undefined is removed). */
  setAuto(patch: Partial<Pick<Saved, "mode" | "consentAt" | "origins" | "following" | "next" | "retired" | "switchedAt">>) {
    this.saved = { ...this.saved, ...patch };
    for (const k of Object.keys(patch) as Array<keyof Saved>) if (this.saved[k] === undefined) delete this.saved[k];
    this.save();
  }

  /** Where a file came from; "chosen" (by hand) stays, whatever comes later. */
  setOrigin(sha256: string, origin: "auto" | "chosen") {
    const origins = this.saved.origins ?? {};
    if (origins[sha256] === origin || origins[sha256] === "chosen") return;
    this.setAuto({ origins: { ...origins, [sha256]: origin } });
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
    if (list) this.newer = new Set(skipped);
    return list;
  }

  /** The models the list read last has for a newer app than this one (minApp). */
  private newer = new Set<string>();

  /** The list offers this model only to a newer app. */
  needsNewerApp(id: string): boolean {
    return this.newer.has(id);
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
