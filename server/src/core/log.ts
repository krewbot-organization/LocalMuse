// Minimal structured logger. Quiet in tests unless KREWBOT_LOG is set.
import { maskSecrets } from "../telemetry/mask.ts";

type Level = "debug" | "info" | "warn" | "error";
const order: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };
/** Read at each line: a test can turn a level on for a while. */
const threshold = (): Level => (process.env.KREWBOT_LOG as Level) ?? (process.env.NODE_ENV === "test" ? "error" : "info");

/** The last warnings and errors, whatever the log level, for the agent's status tool (secrets redacted). */
const recent: string[] = [];
const KEEP = 200;

/** Token-like strings (API keys, OAuth tokens, long hex or base64): never shown to the agent. */
export function redact(text: string): string {
  return text
    .replace(/\b(sk|pk|rk|tvly|ghp|gho|xox[abp]|ya29|tskey)[-_A-Za-z0-9.]{8,}/g, "[redacted]")
    .replace(/\b[A-Za-z0-9+/_-]{32,}={0,2}/g, "[redacted]");
}

/** What the printed log goes through (design §21): masked from the start; the app then follows `logs.mask`. */
const defaultMask = (text: string) => maskSecrets(text);
let printMask = defaultMask;
/** Sets the printed log's mask; the function returned puts the default back, unless another mask replaced it since. */
export function setPrintMask(mask: (text: string) => string): () => void {
  printMask = mask;
  return () => {
    if (printMask === mask) printMask = defaultMask;
  };
}

/** The line masked; a mask that fails (an app stopping, its database closed) falls back to the default: never unmasked. */
function masked(text: string): string {
  try {
    return printMask(text);
  } catch {
    return defaultMask(text);
  }
}

export function recentProblems(limit = 50): string[] {
  return recent.slice(-limit);
}

function emit(level: Level, scope: string, msg: string, extra?: Record<string, unknown>) {
  const line = `${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${msg}`;
  const rest = extra && Object.keys(extra).length ? " " + JSON.stringify(extra) : "";
  if (order[level] >= order.warn) {
    recent.push(redact(line + rest).slice(0, 1000));
    if (recent.length > KEEP) recent.shift();
  }
  if (order[level] < order[threshold()]) return;
  (level === "error" || level === "warn" ? console.error : console.log)(masked(line + rest));
}

export function logger(scope: string) {
  return {
    debug: (m: string, e?: Record<string, unknown>) => emit("debug", scope, m, e),
    info: (m: string, e?: Record<string, unknown>) => emit("info", scope, m, e),
    warn: (m: string, e?: Record<string, unknown>) => emit("warn", scope, m, e),
    error: (m: string, e?: Record<string, unknown>) => emit("error", scope, m, e),
  };
}
export type Logger = ReturnType<typeof logger>;
