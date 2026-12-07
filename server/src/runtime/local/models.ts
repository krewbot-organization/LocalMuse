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
  /** llama-server's --reasoning: "off" answers without thinking first. */
  reasoning?: "off";
}

/** Where the weights are downloaded from; KREWBOT_LOCAL_MODEL_BASE_URL overrides it (testing, e.g. a Hugging Face resolve URL). */
export const MODEL_BASE_URL = "https://models.krewbot.com/llm/";
/**
 * Below this much memory "Run on this Mac" isn't offered at all (the apps hide it): on a smaller Mac a model and
 * macOS, Chrome and KrewBot don't leave room to work. The tiers below it stay listed as manual picks.
 */
export const MIN_MEMORY_GB = 32;
export const UNAVAILABLE = "Run on this Mac needs an Apple Silicon Mac with 32 GB of memory or more.";

// Tiers from the base-M2 benchmark and public ones: per tier, the strongest tool-caller that stays responsive and
// leaves memory for macOS, Chrome and KrewBot, kept loaded with two conversations at once. Files and SHA-256s are
// the publishers' GGUFs (Hugging Face LFS ids). Every model is trained for 128k tokens or more, so llama-server doesn't cap the 64k context.
export const LOCAL_MODELS: LocalModelSpec[] = [
  {
    id: "qwen3.5-9b",
    name: "Qwen 3.5 9B",
    file: "Qwen3.5-9B-Q4_K_M.gguf",
    sha256: "03b74727a860a56338e042c4420bb3f04b2fec5734175f4cb9fa853daf52b7e8",
    sizeBytes: 5_680_522_464,
    minMemoryGB: 16,
    context: 65_536,
    slots: 2,
    note: "A lighter model: it may struggle with long tasks of many steps.",
    // Thinking on (llama-server's default for its template), it sometimes closed its thinking twice mid-answer: a
    // stray "</think>" in the reply, then a broken tool call. Off, it answers at once, also faster on a 16 GB Mac.
    reasoning: "off",
  },
  {
    // Mixture of experts: as fast as a 4B model per word, with 9.5 GB left on a 24 GB Mac.
    id: "gpt-oss-20b",
    name: "gpt-oss 20B",
    file: "gpt-oss-20b-MXFP4.gguf",
    sha256: "27cd6c432c7672cb812a92f611cf3ba7bbc35928262bb1e1253ff4ee6ae35901",
    sizeBytes: 12_109_566_624,
    minMemoryGB: 24,
    context: 65_536,
    slots: 2,
  },
  {
    // Google's QAT q4_0: the Q4_K_M quant (16.95 GB) is bigger for no gain. On 24 GB it leaves only ~5 GB.
    id: "gemma-4-26b-a4b",
    name: "Gemma 4 26B",
    file: "gemma-4-26B_q4_0-it.gguf",
    sha256: "3eca3b8f6d7baf218a7dd6bba5fb59a56ee25fe2d567b6f5f589b4f697eca51d",
    sizeBytes: 14_439_363_584,
    minMemoryGB: 32,
    context: 65_536,
    slots: 2,
  },
  {
    // Dense, like Muse Glimmer: about as strong, a pick for 64 GB and up rather than the recommended one.
    id: "qwen3.8-27b",
    name: "Qwen 3.8 27B",
    file: "Qwen3.8-27B-UD-Q4_K_M.gguf",
    sha256: "1bce504dfecd84153666928a41d8a66706f0158d3a317bc5196b72819d7dc529",
    sizeBytes: 16_564_259_744,
    minMemoryGB: 64,
    context: 65_536,
    slots: 2,
  },
  {
    // Dense and agent-leaning: reads and writes ~5x slower than the mixture-of-experts models on a base chip
    // (unusable on 24 GB); the bigger Macs' memory bandwidth makes it responsive. Last of its tier: the pick.
    id: "muse-glimmer-30b",
    name: "Muse Glimmer 30B",
    file: "Muse-Glimmer-30B-UD-Q4_K_XL.gguf",
    sha256: "82bece304887a313ece08400bc030f6066c7bff5b906b0cd40308ec8a409fd38",
    sizeBytes: 15_878_222_368,
    minMemoryGB: 64,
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
