import { mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../core/log.ts";

const log = logger("mcp");

/**
 * The most of one tool result the agent gets in its reply: with the note, under the engines' own cut (Claude Code's
 * 50,000 characters, OpenCode's 50 KB), so the agent gets our start and note, not only their short preview of it.
 */
export const MAX_OUTPUT = 40_000;
/** The full results that were too long, newest kept. */
const KEPT_RESULTS = 20;

/**
 * A result as the agent gets it: whole, or its start and where the whole of it is kept (`dir`, the workspace's
 * .tool-results), so the agent can search it with its file tools instead of losing what comes after the cut.
 */
export function fitResult(out: string, tool: string, dir: string | undefined, now = Date.now()): string {
  if (out.length <= MAX_OUTPUT) return out;
  const head = out.slice(0, MAX_OUTPUT);
  if (!dir) return `${head}\n… (cut)`;
  try {
    mkdirSync(dir, { recursive: true });
    const path = join(dir, `${new Date(now).toISOString().replace(/[:.]/g, "-")}-${tool.replace(/[^\w-]/g, "_").slice(0, 60)}.txt`);
    writeFileSync(path, out);
    const old = readdirSync(dir).sort().slice(0, -KEPT_RESULTS);
    for (const f of old) rmSync(join(dir, f), { force: true });
    // The note first: an engine may show only the start of a long result (Claude Code's preview).
    return `(Cut at ${MAX_OUTPUT.toLocaleString("en-US")} of ${out.length.toLocaleString("en-US")} characters. The whole result is in ${path}: search it with your file tools, e.g. for links.)\n${head}\n… (cut)`;
  } catch (err) {
    log.warn("couldn't keep a long result", { tool, error: err instanceof Error ? err.message : String(err) });
    return `${head}\n… (cut)`;
  }
}
