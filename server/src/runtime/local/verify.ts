import { Worker } from "node:worker_threads";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import source from "./verify.worker.mjs" with { type: "text" };

// No filenames or model data are interpolated into the embedded worker source.
function verify<T>(workerData: { paths: string[] } | { runtime: string }, signal?: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const worker = new Worker(source, { eval: true, workerData });
    const stop = () => {
      void worker.terminate();
    };
    signal?.addEventListener("abort", stop, { once: true });
    let result: T | undefined;
    worker.on("message", (value: T) => {
      result = value;
    });
    worker.on("error", reject);
    worker.on("exit", (code) => {
      signal?.removeEventListener("abort", stop);
      if (signal?.aborted) reject(signal.reason);
      else if (code !== 0 || result === undefined) reject(new Error("File verification failed"));
      else resolve(result);
    });
  });
}

export const runtimeDigest = (runtime: string, signal?: AbortSignal) => verify<string>({ runtime }, signal);

export async function hashShards(dir: string, names: string[], signal?: AbortSignal) {
  const count = Math.min(6, availableParallelism(), names.length);
  const batches = Array.from({ length: count }, () => [] as string[]);
  names.forEach((name, i) => batches[i % count]!.push(join(dir, name)));
  const done = await Promise.allSettled(batches.map((paths) => verify<string[]>({ paths }, signal)));
  const groups = done.map((r) => {
    if (r.status === "rejected") throw r.reason;
    return r.value;
  });
  return names.map((name, i) => [name, groups[i % count]![Math.floor(i / count)]!]);
}
