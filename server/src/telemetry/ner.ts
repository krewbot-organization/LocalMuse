// The NER model (design §21, "Redaction"): where no Mac app runs the server (a container, a hosted assistant), the
// names in an upload are found by a small token-classification model, loaded only while redacting and released
// after. With too little free memory it isn't loaded: the upload waits for the next round, never sent without it.
import { existsSync, readFileSync } from "node:fs";
import { freemem } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "../core/log.ts";
import { lowPriority } from "../core/low-priority.ts";
import { systemBin } from "../core/system-bin.ts";
import type { NameFinder } from "./telemetry.ts";

const log = logger("ner");

/** Where the image puts the model (container/Dockerfile); KREWBOT_NER_MODEL elsewhere. */
export const NER_MODEL_DIR = process.env.KREWBOT_NER_MODEL ?? "/opt/krewbot/ner";
/**
 * The model, as a folder under NER_MODEL_DIR (its config, tokenizer and onnx/model_quantized.onnx): multilingual
 * DistilBERT NER, int8, 129 MB. Measured 2026-12-05 (Linux x64, Bun): ~290 MB over the server's own at its peak
 * (loading); the English-only model, smaller, missed and cut Italian names.
 */
export const NER_MODEL = "distilbert-base-multilingual-cased-ner-hrl";
/** Free memory before it loads: its peak and a 200 MB margin (99% of hosted Base samples had this, 2026-12-05). */
export const NER_MIN_FREE_BYTES = 512 * 1024 * 1024;
/** Text per classification, one at a time: a batch of chunks peaks higher. */
const CHUNK_CHARS = 600;

/** Memory free for a new allocation: MemAvailable on Linux (page cache counts), else the OS's free memory. */
export function availableBytes(): number {
  try {
    const kb = /^MemAvailable:\s+(\d+) kB/m.exec(readFileSync("/proc/meminfo", "utf8"))?.[1];
    if (kb) return Number(kb) * 1024;
  } catch {
    // Not Linux: no /proc.
  }
  return freemem();
}

/** A run longer than this is given up (killed): the upload waits for the next round. */
const RUN_TIMEOUT_MS = 120_000;

/**
 * The finder when the model is installed here; undefined otherwise (patterns and known names only). Each run is
 * its own process at the lowest CPU priority (nice 19) on one thread, so the assistant's own work always goes
 * first and every byte comes back when it exits (in the server's process ~70 MB stayed after each run).
 */
export function nerFinder(dir = NER_MODEL_DIR, free = availableBytes): NameFinder | undefined {
  if (!existsSync(join(dir, NER_MODEL, "config.json"))) return undefined;
  // One run at a time: two uploads redacting together would hold the model twice.
  let queue: Promise<unknown> = Promise.resolve();
  return (texts) => {
    const run = queue.then(() => find(dir, texts, free));
    queue = run.catch(() => {});
    return run;
  };
}

interface Token {
  entity: string;
  word: string;
  index: number;
}

async function find(dir: string, texts: string[], free: () => number): Promise<string[] | undefined> {
  if (free() < NER_MIN_FREE_BYTES) {
    log.debug("too little free memory to look for names: the upload waits", { free: free() });
    return undefined;
  }
  // Work like the rest (lowPriority: below the server on Linux, killed first when memory runs out), and lower still.
  const argv = [systemBin("nice"), "-n", "19", process.execPath, fileURLToPath(new URL("./ner-run.ts", import.meta.url)), dir];
  const p = Bun.spawn(lowPriority(argv), {
    stdin: new Blob([JSON.stringify(texts)]),
    stdout: "pipe",
    stderr: "ignore",
  });
  const timer = setTimeout(() => p.kill(), RUN_TIMEOUT_MS);
  try {
    const out = await new Response(p.stdout).text();
    if ((await p.exited) !== 0) return undefined;
    return JSON.parse(out) as string[];
  } finally {
    clearTimeout(timer);
  }
}

/** One run, in the process `find` starts: the texts' names, from the model loaded here. */
export async function run(dir: string, texts: string[]): Promise<string[]> {
  // Out of the compiled server's bundle: only a server run from its folder (the image's) has the package.
  const transformers = "@huggingface/transformers";
  const { pipeline, env } = (await import(transformers)) as typeof import("@huggingface/transformers");
  env.allowRemoteModels = false;
  env.localModelPath = dir;
  // Threads set: by default onnxruntime starts one per host core, and on a 2-CPU machine 4,000 characters took
  // up to 30 s instead of 0.7 on one thread.
  const ner = await pipeline("token-classification", NER_MODEL, {
    dtype: "q8",
    session_options: { intraOpNumThreads: 1, interOpNumThreads: 1 },
  });
  const found = new Set<string>();
  for (const text of texts)
    for (const chunk of chunks(text))
      for (const name of names((await ner(chunk, { ignore_labels: [] })) as unknown as Token[])) found.add(name);
  return [...found];
}

/** A text in pieces of at most CHUNK_CHARS, cut at whitespace where there is some. */
function chunks(text: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < text.length;) {
    let end = Math.min(text.length, i + CHUNK_CHARS);
    if (end < text.length) end = Math.max(text.lastIndexOf(" ", end), i + CHUNK_CHARS / 2);
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}

/**
 * The model's tokens (all of them, "O" too) joined into names: word pieces ("##") into their word, labelled as its
 * first piece is, and following words of the same kind ("I-") into one name.
 */
export function names(tokens: Token[]): string[] {
  const words: Array<{ kind: string; inside: boolean; text: string }> = [];
  for (const t of tokens) {
    if (t.word.startsWith("##") && words.length) words.at(-1)!.text += t.word.slice(2);
    else words.push({ kind: t.entity.replace(/^[BI]-/, ""), inside: t.entity.startsWith("I-"), text: t.word });
  }
  const out: string[] = [];
  let prev: (typeof words)[number] | undefined;
  for (const w of words) {
    // PER, ORG and LOC: a person's name sometimes comes out as ORG.
    if (w.kind === "O" || w.kind === "MISC") prev = undefined;
    else if (prev && w.inside && w.kind === prev.kind) out[out.length - 1] += ` ${w.text}`;
    else out.push(w.text);
    if (w.kind !== "O" && w.kind !== "MISC") prev = w;
  }
  return out.filter((n) => n.length >= 2);
}
