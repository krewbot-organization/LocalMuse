import { logger } from "./log.ts";
import { systemBin } from "./system-bin.ts";

const log = logger("flush");

/** How long a flush may take before the hand-over (or the shutdown) goes on without it. */
export const FLUSH_TIMEOUT_MS = 10_000;

/**
 * Writes every file's unwritten pages to disk (sync(2), through `sync`). Before a cloud Machine's idle hand-over and
 * on a graceful shutdown: a suspended Machine may be stopped (an image rollout, a restart) without its memory ever
 * being written back, and staging found a wiki's git refs broken after that. Never throws.
 */
export async function flushAll(timeoutMs = FLUSH_TIMEOUT_MS, cmd: string[] = [systemBin("sync")]): Promise<boolean> {
  try {
    const p = Bun.spawn(cmd, { stdout: "ignore", stderr: "ignore" });
    const timer = setTimeout(() => p.kill(), timeoutMs);
    const code = await p.exited;
    clearTimeout(timer);
    if (code !== 0) log.warn("couldn't flush the files to disk", { code });
    return code === 0;
  } catch (err) {
    log.warn("couldn't flush the files to disk", { error: String(err) });
    return false;
  }
}
