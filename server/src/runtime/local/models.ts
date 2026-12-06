// "Run on this Mac": the tested models, picked by the Mac's memory (Settings → Model can pick another listed one
// that fits). Weights come from KrewBot's own copy, SHA-256 pinned here and checked on every load.
import { totalmem } from "node:os";
import { systemBin } from "../../core/system-bin.ts";

export interface LocalModelSpec {
  id: string;
  name: string;
  /** The GGUF file, under MODEL_BASE_URL and in the models folder. */
  file: string;
  /** Hex; checked when the download ends and before every load. */
  sha256: string;
  sizeBytes: number;
  /** The smallest Mac (GB of memory) it's this tier's pick for. */
  minMemoryGB: number;
  /** Tokens per conversation (each slot). KrewBot's own start is ~27k and OpenCode compacts 16k before the end: 64k at least. */
  context: number;
  /** Conversations llama-server keeps at once (its slots). */
  slots: number;
  note?: string;
}

/** Where the weights are downloaded from; KREWBOT_LOCAL_MODEL_BASE_URL overrides it (testing, e.g. a Hugging Face resolve URL). */
export const MODEL_BASE_URL = "https://models.krewbot.com/llm/";
/** Below this much memory "Run on this Mac" isn't offered. */
export const MIN_MEMORY_GB = 16;
export const UNAVAILABLE = "Needs an Apple Silicon Mac with 16 GB of memory or more";

// TODO(release): sha256 and sizeBytes from the files copied to our bucket; context and slots per tier from the M2 benchmark.
// Tiers: 16, 24, 32–48, 64–96, 128 GB+. The 64–96 and 128 GB tiers get the 32 GB pick until their own are tested.
export const LOCAL_MODELS: LocalModelSpec[] = [
  {
    id: "qwen3.5-9b",
    name: "Qwen 3.5 9B",
    file: "qwen3.5-9b-q4_k_m.gguf",
    sha256: "TODO",
    sizeBytes: 5_900_000_000,
    minMemoryGB: 16,
    context: 65_536,
    slots: 1,
  },
  {
    id: "gemma-4-26b-a4b",
    name: "Gemma 4 26B",
    // Google's QAT q4_0 (14.44 GB): the Q4_K_M quant (16.95 GB) leaves no headroom on a 24 GB Mac.
    file: "gemma-4-26b-a4b-it-qat-q4_0.gguf",
    sha256: "TODO",
    sizeBytes: 14_440_000_000,
    minMemoryGB: 24,
    context: 65_536,
    slots: 1,
  },
  {
    id: "muse-glimmer-30b",
    name: "Muse Glimmer 30B",
    file: "muse-glimmer-30b-q4_k_m.gguf",
    sha256: "TODO",
    sizeBytes: 18_000_000_000,
    minMemoryGB: 32,
    context: 65_536,
    slots: 2,
  },
];

/**
 * The models offered: the tested list, or one test model when KREWBOT_LOCAL_MODEL_URL names a GGUF (with
 * KREWBOT_LOCAL_MODEL_SHA256, its hex SHA-256; KREWBOT_LOCAL_MODEL_SIZE its size in bytes, for the progress).
 */
export function localModels(env = process.env): LocalModelSpec[] {
  const url = env.KREWBOT_LOCAL_MODEL_URL;
  if (!url) return LOCAL_MODELS;
  return [
    {
      id: "test",
      name: "Test model",
      file: new URL(url).pathname.split("/").pop() || "test.gguf",
      sha256: (env.KREWBOT_LOCAL_MODEL_SHA256 ?? "").toLowerCase(),
      sizeBytes: Number(env.KREWBOT_LOCAL_MODEL_SIZE ?? 0),
      minMemoryGB: MIN_MEMORY_GB,
      context: Number(env.KREWBOT_LOCAL_MODEL_CONTEXT ?? 65_536),
      slots: 1,
    },
  ];
}

/** The most a local model writes in one call. */
const OUTPUT_TOKENS = 8192;
/**
 * The limits OpenCode is told for a model the person runs: a listed one's context; a model server's is unknown
 * (shortcut: 64k for every model server's model; read it from the server when one reports it).
 */
export function localModelLimits(provider: string, model: string): { context: number; output: number } {
  const listed = provider === "mac-local" ? localModels().find((m) => m.id === model) : undefined;
  return { context: listed?.context ?? 65_536, output: OUTPUT_TOKENS };
}

/** Where a model's file is downloaded from. */
export function modelUrl(m: LocalModelSpec, env = process.env): string {
  if (env.KREWBOT_LOCAL_MODEL_URL && m.id === "test") return env.KREWBOT_LOCAL_MODEL_URL;
  const base = env.KREWBOT_LOCAL_MODEL_BASE_URL ?? MODEL_BASE_URL;
  return `${base}${base.endsWith("/") ? "" : "/"}${m.file}`;
}

export interface Hardware {
  /** An Apple Silicon Mac: only there does llama-server run on the GPU (Metal). */
  appleSilicon: boolean;
  memoryGB: number;
  /** How much memory macOS lets the GPU wire, in bytes. */
  gpuLimitBytes: number;
}

/**
 * This machine. macOS lets the GPU use about two thirds of memory up to 36 GB and three quarters above, unless
 * iogpu.wired_limit_mb is set.
 */
export function hardware(): Hardware {
  const bytes = totalmem();
  const appleSilicon = process.platform === "darwin" && process.arch === "arm64";
  let wiredMb = 0;
  if (appleSilicon) {
    const r = Bun.spawnSync([systemBin("sysctl"), "-n", "iogpu.wired_limit_mb"], { stdout: "pipe", stderr: "ignore" });
    wiredMb = Number(r.stdout.toString().trim()) || 0;
  }
  return { appleSilicon, memoryGB: Math.round(bytes / 2 ** 30), gpuLimitBytes: gpuLimit(bytes, wiredMb) };
}

export function gpuLimit(memBytes: number, wiredLimitMb = 0): number {
  if (wiredLimitMb > 0) return wiredLimitMb * 2 ** 20;
  return Math.floor(memBytes * (memBytes <= 36 * 2 ** 30 ? 2 / 3 : 3 / 4));
}

/** This Mac's tier pick: the biggest listed model whose tier this Mac reaches and whose weights fit. */
export function recommended(models: LocalModelSpec[], hw: Hardware): LocalModelSpec | undefined {
  return models.filter((m) => m.minMemoryGB <= hw.memoryGB && m.sizeBytes <= hw.gpuLimitBytes).at(-1);
}

/** A model can be picked only when its weights fit the GPU's limit (a bigger one swaps and freezes the Mac). */
export const fits = (m: LocalModelSpec, hw: Hardware) => m.sizeBytes <= hw.gpuLimitBytes;
/** The tier's pick or a smaller one; a bigger one that fits gets a warning. */
export const advised = (m: LocalModelSpec, hw: Hardware) => m.minMemoryGB <= hw.memoryGB;
