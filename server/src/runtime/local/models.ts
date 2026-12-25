// "Run on this Mac": the tested models, picked by the Mac's memory (Settings → Model can pick another listed one
// that fits). The list is published separately, as a signed manifest per update channel (manifest.ts): the app has
// none built in. Weights come from KrewBot's own copy, SHA-256 pinned in the list and checked on every load.
import { totalmem } from "node:os";
import { join } from "node:path";
import { systemBin } from "../../core/system-bin.ts";
import type { ModelList } from "./manifest.ts";

export type { ModelList } from "./manifest.ts";

export interface LocalModelSpec {
  id: string;
  name: string;
  /** The GGUF file (lamq: a tar), under MODEL_BASE_URL and in the models folder. */
  file: string;
  /** Hex; checked when the download ends and before every load. */
  sha256: string;
  sizeBytes: number;
  /** The smallest Mac (GB of memory) it's advised for: on a smaller one, picking it gets a warning. */
  minMemoryGB: number;
  /** Conversations the engine keeps at once (llama-server's slots, ds4-server's batched sessions). */
  slots: number;
  /** Signed oMLX overrides. Each tier specifies an exact count for this artifact. */
  slotsByMemory?: { minMemoryGB: number; slots: number }[];
  /** An exact oMLX window takes precedence over RAM tiers. */
  slotsByContext?: { context: number; slots: number }[];
  /** Memory per token of context (KV cache and compute buffers); BYTES_PER_TOKEN when not given. */
  bytesPerToken?: number;
  note?: string;
  /** llama-server's --reasoning: "off" answers without thinking first (older apps; `settings.reasoning` comes first). */
  reasoning?: "off";
  /** The oldest app version it runs on; an older app leaves it out. */
  minApp?: string;
  /**
   * A model split in several GGUF files: the files after `file`, in order (`file` is the first part, the one
   * llama-server is given; it finds the others beside it by their names).
   */
  parts?: ModelPart[];
  /** Its tested sampling and reasoning, given to llama-server when it starts; llama-server's defaults when absent. */
  settings?: ModelSettings;
  /**
   * The engine that runs it: "ds4" is DwarfStar's bundled ds4-server; "lamq" is LookAtMyQuant's MLX runtime, downloaded
   * with the model (lamq.ts), whose model is a folder shipped as tars (`file` and its parts, unpacked into one folder);
   * llama-server when absent.
   */
  engine?: "ds4" | "lamq" | "omlx";
  /** oMLX only. Permission comes from the current signed catalog, never from a saved user preference. */
  trustRemoteCode?: boolean;
  /** Digest of the sorted unpacked file names and SHA-256s. Without it, extract afresh on every start. */
  treeSha256?: string;
  /** Qwen4's PLE tables stay on SSD on the builds measured with this setting. */
  pleOffload?: boolean;
  /** Largest context tested with this model and its settings, on any engine (oMLX: 64K when the list gives none). */
  maxContext?: number;
  /** The weights' bytes in GPU memory when that's less than the files (ds4 keeps n-gram tables on disk; llama-server MoE experts kept on the CPU, settings.cpuMoeLayers); the files' when absent. */
  gpuBytes?: number;
  /** llama-server only: its MTP draft model (a separate GGUF), for speculative decoding; downloaded and checked like a part. */
  draft?: DraftModel;
  /**
   * llama-server only: a chat template in place of the one in the GGUF (--chat-template-file), e.g. one that splits off
   * the model's reasoning, or without a line that changes every day, so every chat starts with the same bytes.
   */
  chatTemplate?: string;
  /**
   * llama-server only: how it's placed on Macs with more memory than the smallest it's for: the entry with the biggest
   * `minMemoryGB` this Mac reaches replaces `settings.cpuMoeLayers` and `gpuBytes` (`placed`).
   */
  byMemory?: ModelPlacement[];
  /**
   * ds4-server only: its vision encoder (a separate GGUF), loaded with --vision so the model reads images; downloaded
   * and checked like a part, and counted on the GPU on top of `gpuBytes`. Without one the model reads text only.
   */
  vision?: ModelPart;
}

/** A model's placement from some memory up: fewer expert layers on the CPU (0: all on the GPU), and what that puts on the GPU. */
export interface ModelPlacement {
  minMemoryGB: number;
  cpuMoeLayers: number;
  /** The weights' bytes in GPU memory at this placement; the files' when absent. */
  gpuBytes?: number;
}

/** One more file of a model split in parts. */
export interface ModelPart {
  file: string;
  sha256: string;
  sizeBytes: number;
  /** false: the engine keeps it off the GPU (an n-gram table in CPU memory, or read from the disk), so the fit check leaves it out. */
  gpu?: false;
}

/** An MTP draft model's file. */
export interface DraftModel extends ModelPart {
  /** Its KV cache per token of context at f16; the fit check scales it to `settings.draftCacheType`. */
  bytesPerToken: number;
}

/** Sampling and reasoning for llama-server: known keys only, each range-checked (manifest.ts), never raw flags. */
export interface ModelSettings {
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  presencePenalty?: number;
  /** Thinking before answering, on or off; llama-server's own choice (from the template) when absent. */
  reasoning?: "on" | "off";
  /** How hard it thinks, for templates that take a level. */
  reasoningEffort?: "low" | "medium" | "high";
  /**
   * Speculative decoding with the model's own MTP head, built into its file: ds4-server's --mtp, llama-server's
   * draft-mtp with no draft file (a `draft` takes its place when there is one).
   */
  mtp?: boolean;
  /** llama-server only, with a `draft` or `mtp`: the most tokens drafted at a time. */
  draftMax?: number;
  /** llama-server only, with a `draft` or `mtp`: the least probability a drafted token needs. */
  draftPMin?: number;
  /** llama-server only, with a `draft` or `mtp`: the type of the drafting KV cache (K and V); f16 when absent. */
  draftCacheType?: CacheType;
  /**
   * llama-server only: the type of the model's own KV cache (K and V, -ctk/-ctv); f16 when absent. A smaller one
   * fits a longer context in little memory (the list's bytesPerToken is measured at it).
   */
  cacheType?: CacheType;
  /** llama-server only: its physical batch (-ub); 2048 when absent. */
  ubatch?: number;
  /**
   * llama-server only: the MoE expert weights of the first this many layers stay in CPU memory (--n-cpu-moe), so a
   * model fits a smaller Mac's GPU; the list's `gpuBytes` then gives what's left on the GPU, for the fit check.
   */
  cpuMoeLayers?: number;
}

/** llama.cpp KV cache types a draft may use, with their bytes per value relative to f16 (a q block: 32 values plus a scale). */
export const CACHE_TYPES = { f16: 1, q8_0: 34 / 64, q4_0: 18 / 64 } as const;
export type CacheType = keyof typeof CACHE_TYPES;

/** The model as this Mac runs it: its `byMemory` placement for this Mac's memory, if any, in place of the default one. */
export function placed(m: LocalModelSpec, hw: Pick<Hardware, "memoryGB">): LocalModelSpec {
  const p = (m.byMemory ?? []).filter((e) => e.minMemoryGB <= hw.memoryGB).sort((a, b) => b.minMemoryGB - a.minMemoryGB)[0];
  if (!p) return m;
  const { cpuMoeLayers: _, ...settings } = m.settings ?? {};
  const { gpuBytes: __, ...rest } = m;
  return {
    ...rest,
    settings: { ...settings, ...(p.cpuMoeLayers > 0 ? { cpuMoeLayers: p.cpuMoeLayers } : {}) },
    ...(p.gpuBytes !== undefined ? { gpuBytes: p.gpuBytes } : {}),
  };
}

/** Every file of a model, in order: `file`, then its parts, then its draft, then its vision encoder. */
export const modelFiles = (m: LocalModelSpec): ModelPart[] => [
  { file: m.file, sha256: m.sha256, sizeBytes: m.sizeBytes },
  ...(m.parts ?? []),
  ...(m.draft ? [m.draft] : []),
  ...(m.vision ? [m.vision] : []),
];
/** All its files' bytes: what a download takes on disk. */
export const totalBytes = (m: LocalModelSpec) => modelFiles(m).reduce((n, f) => n + f.sizeBytes, 0);
/** The bytes of its files that go on the GPU: what the fit check counts. */
const gpuBytes = (m: LocalModelSpec) =>
  m.gpuBytes !== undefined
    ? m.gpuBytes + (m.vision?.sizeBytes ?? 0)
    : modelFiles(m).reduce((n, f) => n + (f.gpu === false ? 0 : f.sizeBytes), 0);

/**
 * llama-server's flags for a model's settings (and the older `reasoning`), and its MTP draft (`dir` is where its files
 * are).
 */
export function settingsArgs(m: LocalModelSpec, dir = "."): string[] {
  const s = m.settings ?? {};
  const reasoning = s.reasoning ?? m.reasoning;
  return [
    ...(reasoning ? ["--reasoning", reasoning] : []),
    ...(s.reasoningEffort ? ["--reasoning-effort", s.reasoningEffort] : []),
    ...(s.temperature !== undefined ? ["--temp", String(s.temperature)] : []),
    ...(s.topP !== undefined ? ["--top-p", String(s.topP)] : []),
    ...(s.topK !== undefined ? ["--top-k", String(s.topK)] : []),
    ...(s.minP !== undefined ? ["--min-p", String(s.minP)] : []),
    ...(s.presencePenalty !== undefined ? ["--presence-penalty", String(s.presencePenalty)] : []),
    ...(s.cacheType ? ["-ctk", s.cacheType, "-ctv", s.cacheType] : []),
    // With experts on the CPU the list says what stays there: llama-server's own fitting (on by default) is turned off.
    ...(s.cpuMoeLayers !== undefined ? ["--n-cpu-moe", String(s.cpuMoeLayers), "--fit", "off"] : []),
    ...(m.draft || s.mtp
      ? [
          "--spec-type",
          "draft-mtp",
          ...(m.draft ? ["--spec-draft-model", join(dir, m.draft.file)] : []),
          ...(s.draftMax !== undefined ? ["--spec-draft-n-max", String(s.draftMax)] : []),
          ...(s.draftPMin !== undefined ? ["--spec-draft-p-min", String(s.draftPMin)] : []),
          ...(s.draftCacheType ? ["-ctkd", s.draftCacheType, "-ctvd", s.draftCacheType] : []),
        ]
      : []),
  ];
}

/**
 * ds4-server's flags for a model: its context per conversation (each of its batched sessions), MTP and its vision
 * encoder (`dir` is where its files are). ds4-server takes no sampling flags: those go in each request (ds4Fields).
 */
export function ds4Args(m: LocalModelSpec, context: number, dir = "."): string[] {
  return [
    "--ctx",
    String(context),
    "--batched-session",
    String(m.slots),
    ...(m.settings?.mtp ? ["--mtp"] : []),
    ...(m.vision ? ["--vision", join(dir, m.vision.file)] : []),
  ];
}

/**
 * lamq's flags for a model's settings: it takes a temperature, a top-p and a reasoning effort (none for off) at start;
 * llama.cpp's other samplers have no lamq flag.
 */
export function lamqArgs(m: LocalModelSpec): string[] {
  const s = m.settings ?? {};
  const reasoning = s.reasoning ?? m.reasoning;
  return [
    ...(reasoning === "off" ? ["--reasoning-effort", "none"] : s.reasoningEffort ? ["--reasoning-effort", s.reasoningEffort] : []),
    ...(s.temperature !== undefined ? ["--temp", String(s.temperature)] : []),
    ...(s.topP !== undefined ? ["--top-p", String(s.topP)] : []),
  ];
}

/** A model's settings as ds4-server's request fields, sent under each call's own (which come first). */
export function ds4Fields(m: LocalModelSpec): Record<string, unknown> {
  const s = m.settings ?? {};
  const reasoning = s.reasoning ?? m.reasoning;
  return {
    ...(reasoning ? { think: reasoning === "on" } : {}),
    ...(s.reasoningEffort ? { reasoning_effort: s.reasoningEffort } : {}),
    ...(s.temperature !== undefined ? { temperature: s.temperature } : {}),
    ...(s.topP !== undefined ? { top_p: s.topP } : {}),
    ...(s.topK !== undefined ? { top_k: s.topK } : {}),
    ...(s.minP !== undefined ? { min_p: s.minP } : {}),
    ...(s.presencePenalty !== undefined ? { presence_penalty: s.presencePenalty } : {}),
  };
}

/** Where the weights are downloaded from; KREWBOT_LOCAL_MODEL_BASE_URL overrides it (testing, e.g. a Hugging Face resolve URL). */
export const MODEL_BASE_URL = "https://krewbot-updates.threenineosevenllc.workers.dev/models/llm/";
/**
 * The least memory "Run on this Mac" ever runs on: a smaller Mac doesn't, whatever the list's tiers say (macOS,
 * Chrome and KrewBot leave a model no room to work there). An 8 GB Mac runs one only when the list has a tier for it
 * (a small model at SMALL_CONTEXT, one conversation at a time).
 */
export const MIN_MEMORY_GB = 8;
/** The memory a Mac needs to run a model: the list's smallest tier, never under MIN_MEMORY_GB. */
export function minMemoryGB(list: Pick<ModelList, "tiers">): number {
  const smallest = Math.min(...list.tiers.map((t) => t.minMemoryGB));
  return Number.isFinite(smallest) ? Math.max(MIN_MEMORY_GB, smallest) : MIN_MEMORY_GB;
}
/** Why a Mac can't run a model (the apps grey "Run on this Mac" with it): too little memory, or not Apple silicon. */
export function unavailableReason(appleSilicon: boolean, minGB: number): string {
  return appleSilicon
    ? `This Mac needs at least ${minGB} GB of memory to run a model on it.`
    : `Running a model on this Mac needs Apple silicon and at least ${minGB} GB of memory.`;
}

/**
 * The models offered: `list`, or one test model when KREWBOT_LOCAL_MODEL_URL names a GGUF (with
 * KREWBOT_LOCAL_MODEL_SHA256, its hex SHA-256; KREWBOT_LOCAL_MODEL_SIZE its size in bytes, for the progress).
 */
export function localModels(list: ModelList, env = process.env): ModelList {
  const url = env.KREWBOT_LOCAL_MODEL_URL;
  if (!url) return list;
  return {
    models: [
      {
        id: "test",
        name: "Test model",
        file: new URL(url).pathname.split("/").pop() || "test.gguf",
        sha256: (env.KREWBOT_LOCAL_MODEL_SHA256 ?? "").toLowerCase(),
        sizeBytes: Number(env.KREWBOT_LOCAL_MODEL_SIZE ?? 0),
        minMemoryGB: MIN_MEMORY_GB,
        slots: 1,
      },
    ],
    tiers: [{ minMemoryGB: MIN_MEMORY_GB, model: "test" }],
  };
}

/** The most a local model writes in one call. */
const OUTPUT_TOKENS = 8192;
/**
 * Tokens per conversation (each slot) for a model the person runs, on this Mac or their server: settings.json
 * `localModel.context`. KrewBot's own start is ~27k and OpenCode compacts 16k before the end; at SMALL_CONTEXT and
 * below KrewBot lists only its core tools (the rest behind find_tools) to start at ~10k, for Macs with little memory.
 */
export const CONTEXT_CHOICES = [32_768, 49_152, 65_536, 131_072] as const;
/** The context at or below which a chat lists only KrewBot's core tools (mcp/endpoint.ts CORE_TOOLS). */
export const SMALL_CONTEXT = 32_768;
/** Under this much memory a Mac runs only a small model, slowly: Run on this Mac says so (LIMITED_MEMORY_NOTE). */
export const ADVISED_MEMORY_GB = 24;
/** Shown under Run on this Mac on a Mac with less than ADVISED_MEMORY_GB (the first-run card, Settings → Model). */
export const LIMITED_MEMORY_NOTE = "Limited memory: replies may be slow. We recommend 24 GB or more.";
export const DEFAULT_CONTEXT = 65_536;
/**
 * Memory per token of context, rough (KV cache and compute buffers), for a model whose entry doesn't say: Gemma 4 26B
 * at 2×64k took 18.1 GB with its 14.4 GB of weights.
 */
export const BYTES_PER_TOKEN = 28_000;

/** The limits OpenCode is told for a model the person runs: its real window, and the most it writes in one call. */
export function localModelLimits(context: number): { context: number; output: number } {
  return { context, output: context <= SMALL_CONTEXT ? SMALL_OUTPUT_TOKENS : OUTPUT_TOKENS };
}
/** The most a local model writes in one call on a small context. */
const SMALL_OUTPUT_TOKENS = 4096;
/** Kept free beyond a reply below 64K: OpenCode counts what came since the last reply as characters / 4, low for some text. */
export const COMPACTION_MARGIN = 2048;

/**
 * Under 64K, the room OpenCode keeps free below the window before it summarizes (its `compaction.buffer`): a reply and
 * COMPACTION_MARGIN. Its own rule keeps 16k back from a 32k window up (opencode-engine.ts opencodeCompactPoint), and
 * on a new session's first call it counts its whole tool list and its own instructions (about twice what is sent):
 * with KrewBot's start, a chat at 32K was summarized before its first call, and at 48K soon after. From 64K: its rule.
 */
export function localCompactionBuffer(context: number): number | undefined {
  return context < DEFAULT_CONTEXT ? localModelLimits(context).output + COMPACTION_MARGIN : undefined;
}

/** Where a model's file (or one of its parts, `file`) is downloaded from. */
export function modelUrl(m: LocalModelSpec, env = process.env, file = m.file): string {
  if (env.KREWBOT_LOCAL_MODEL_URL && m.id === "test") return env.KREWBOT_LOCAL_MODEL_URL;
  const base = env.KREWBOT_LOCAL_MODEL_BASE_URL ?? MODEL_BASE_URL;
  return `${base}${base.endsWith("/") ? "" : "/"}${file}`;
}

/** An Apple chip's class: the recommended picks can differ by it (a Max reads a prompt faster than a base chip). */
export type Chip = "base" | "pro" | "max" | "ultra";

export interface Hardware {
  /** An Apple Silicon Mac: only there does llama-server run on the GPU (Metal). */
  appleSilicon: boolean;
  /** Product version of the Mac running inference, independent of the connected client. */
  macOS?: string;
  memoryGB: number;
  /** How much memory macOS lets the GPU wire, in bytes. */
  gpuLimitBytes: number;
  /** None for a chip not known here or a virtual Mac: picked by memory alone. */
  chip?: Chip;
}

/** "Apple M4 Max" → max, "Apple M2" → base; anything else (another chip, a virtual Mac) → undefined. */
export function chipClass(brand: string): Chip | undefined {
  const m = brand.trim().match(/^Apple M\d+(?: (Pro|Max|Ultra))?$/);
  return m ? ((m[1]?.toLowerCase() ?? "base") as Chip) : undefined;
}

/**
 * This machine. macOS lets the GPU use about two thirds of memory up to 36 GB and three quarters above, unless
 * iogpu.wired_limit_mb is set.
 */
export function hardware(): Hardware {
  const bytes = totalmem();
  const appleSilicon = process.platform === "darwin" && process.arch === "arm64";
  const sysctl = (key: string) =>
    Bun.spawnSync([systemBin("sysctl"), "-n", key], { stdout: "pipe", stderr: "ignore" })
      .stdout.toString()
      .trim();
  const wiredMb = appleSilicon ? Number(sysctl("iogpu.wired_limit_mb")) || 0 : 0;
  const chip = appleSilicon ? chipClass(sysctl("machdep.cpu.brand_string")) : undefined;
  const macOS = appleSilicon ? sysctl("kern.osproductversion") : undefined;
  return { appleSilicon, macOS, memoryGB: Math.round(bytes / 2 ** 30), gpuLimitBytes: gpuLimit(bytes, wiredMb), ...(chip ? { chip } : {}) };
}

/** Order product versions numerically, including e.g. 15.10 after 15.9. */
export function macOSVersion(value: unknown): number | undefined {
  if (typeof value !== "string" || !/^[1-9]\d{0,2}\.\d{1,3}(?:\.\d{1,3})?$/.test(value)) return;
  const [major, minor, patch = 0] = value.split(".").map(Number);
  return major! * 1_000_000 + minor! * 1000 + patch;
}

/** The MLX wheel labelled 26.0 actually requires 26.2. Unknown versions fail closed. */
export function omlxTarget(hw: Hardware): 15 | 26 | undefined {
  const version = macOSVersion(hw.macOS);
  if (!hw.appleSilicon || !version) return;
  if (version >= macOSVersion("15.0")! && version < macOSVersion("16.0")!) return 15;
  if (version >= macOSVersion("26.2")!) return 26;
}

export function gpuLimit(memBytes: number, wiredLimitMb = 0): number {
  if (wiredLimitMb > 0) return wiredLimitMb * 2 ** 20;
  return Math.floor(memBytes * (memBytes <= 36 * 2 ** 30 ? 2 / 3 : 3 / 4));
}

/** What Recommended runs: a model and its context length. */
export interface Recommendation {
  model: LocalModelSpec;
  context: number;
}

/**
 * This Mac's pick: the list's `recommended` entry for the biggest memory tier this Mac reaches (one naming its chip
 * class before one that doesn't) whose model fits with its context; an entry whose model this app doesn't list
 * (skipped for a newer app), or no section at all, leaves it to `tiers`: the model of the biggest tier that fits with
 * the default context.
 */
export function recommended(list: ModelList, hw: Hardware): Recommendation | undefined {
  const version = macOSVersion(hw.macOS) ?? 0;
  const entries = (list.recommended ?? [])
    .filter((e) => e.minMemoryGB <= hw.memoryGB && (!e.chip || e.chip === hw.chip))
    .map((entry) => ({ entry, minimum: entry.minMacOS === undefined ? 0 : (macOSVersion(entry.minMacOS) ?? Infinity) }))
    .filter(({ minimum }) => minimum <= version)
    .sort((a, b) => b.entry.minMemoryGB - a.entry.minMemoryGB || Number(!!b.entry.chip) - Number(!!a.entry.chip) || b.minimum - a.minimum);
  for (const { entry: e } of entries) {
    const model = list.models.find((m) => m.id === e.model);
    if (!model) break;
    if (fits(model, hw, e.context)) return { model, context: e.context };
  }
  const model = list.tiers
    .filter((t) => t.minMemoryGB <= hw.memoryGB)
    .map((t) => list.models.find((m) => m.id === t.model))
    .filter((m) => !!m && fits(m, hw, DEFAULT_CONTEXT))
    .at(-1);
  return model && { model, context: DEFAULT_CONTEXT };
}

/** Resolve the signed count without changing the model record checked at launch. */
export function slotsFor(m: LocalModelSpec, hw: Pick<Hardware, "memoryGB">, context?: number) {
  const match = m.slotsByContext?.find((entry) => entry.context === context);
  if (match) return match.slots;
  let selected: NonNullable<LocalModelSpec["slotsByMemory"]>[number] | undefined;
  for (const tier of m.slotsByMemory ?? []) {
    if (tier.minMemoryGB <= hw.memoryGB && (!selected || tier.minMemoryGB > selected.minMemoryGB)) selected = tier;
  }
  return selected?.slots ?? m.slots;
}

/** The SSD profile was qualified with this exact signed DeepSeek V4.1 Flash oQ2e tree. */
export function deepSeekOffload(m: LocalModelSpec) {
  return m.engine === "omlx" && m.treeSha256 === "02f19650b9f29cb629699c0fe828cdabe2fb41eef925933a7fe5fd7c1f5afbb3";
}

/**
 * A model can be picked only when its weights (every part) and its context (each slot's) fit the GPU's limit: a
 * bigger one swaps and freezes the Mac.
 */
export const fits = (m: LocalModelSpec, hw: Hardware, context: number = DEFAULT_CONTEXT) =>
  (!deepSeekOffload(m) || ((hw.memoryGB === 96 || hw.memoryGB === 128) && slotsFor(m, hw, context) === 1 && context <= 65536)) &&
  (m.engine !== "omlx" || (omlxTarget(hw) !== undefined && hw.memoryGB >= m.minMemoryGB)) &&
  context <= (m.maxContext ?? (m.engine === "omlx" ? 65536 : Infinity)) &&
  gpuBytes(m) + context * slotsFor(m, hw, context) * ((m.bytesPerToken ?? BYTES_PER_TOKEN) + draftBytesPerToken(m)) <= hw.gpuLimitBytes;
/** The draft's KV cache per token, at its cache type: it holds as many tokens as the model's context. */
const draftBytesPerToken = (m: LocalModelSpec) =>
  m.draft ? Math.ceil(m.draft.bytesPerToken * CACHE_TYPES[m.settings?.draftCacheType ?? "f16"]) : 0;
/** The tier's pick or a smaller one; a bigger one that fits gets a warning. */
export const advised = (m: LocalModelSpec, hw: Hardware) => m.minMemoryGB <= hw.memoryGB;
