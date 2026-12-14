// What the first run's "Choose your AI" list says under Claude and ChatGPT: the sign-ins KrewBot already holds, and,
// on the Mac running KrewBot, whether Claude Code or Codex is signed in there. Only a hint: tapping a row still runs
// KrewBot's own sign-in (runtime/sign-in.ts). Read with the tools' own status commands, never from their Keychain
// items or credential files; the email is shown to the person and never logged.
import type { SignInProvider } from "./sign-in.ts";
import { lowPriority } from "../core/low-priority.ts";

export interface DetectedSignIns {
  /** Claude Code on this Mac is signed in with a Claude plan. */
  claudeCode?: { email?: string; plan?: string };
  /** Codex on this Mac is signed in with ChatGPT. */
  codex?: boolean;
  /** The plans KrewBot already holds a sign-in for. */
  connected: SignInProvider[];
}

/** Runs a command and gives its output (stdout and stderr), or undefined when it can't run or takes too long. */
export type RunCommand = (argv: string[], env: Record<string, string>) => Promise<string | undefined>;

export interface DetectDeps {
  claudeExecutable: string;
  /** False on a hosted or headless server: there's no Mac of the person's to look at. */
  onPersonsMac: boolean;
  connected(): Promise<SignInProvider[]>;
  run?: RunCommand;
  findCodex?: () => string | null;
  now?: () => number;
}

const TIMEOUT_MS = 5_000;
const CACHE_MS = 30_000;

/** `claude auth status --json`: signed in with a Claude plan (not an API key), its email and plan. */
export function parseClaudeStatus(out: string | undefined): DetectedSignIns["claudeCode"] {
  try {
    const s = JSON.parse(out ?? "") as { loggedIn?: unknown; authMethod?: unknown; email?: unknown; subscriptionType?: unknown };
    if (s.loggedIn !== true || (s.authMethod !== "claude.ai" && typeof s.subscriptionType !== "string")) return undefined;
    const plan = typeof s.subscriptionType === "string" && s.subscriptionType ? s.subscriptionType : undefined;
    return {
      ...(typeof s.email === "string" && s.email ? { email: s.email } : {}),
      ...(plan ? { plan: plan[0]!.toUpperCase() + plan.slice(1) } : {}),
    };
  } catch {
    return undefined;
  }
}

/** `codex login status`: "Logged in using ChatGPT" (an API key login says "using an API key"). */
export function parseCodexStatus(out: string | undefined): boolean {
  return /logged in using chatgpt/i.test(out ?? "");
}

/** Where a `codex` installed by hand or by Homebrew is, besides the server's PATH. */
function findCodex(): string | null {
  const home = process.env.HOME ?? "";
  const path = [process.env.PATH ?? "", `${home}/.local/bin`, "/opt/homebrew/bin", "/usr/local/bin"].join(":");
  return Bun.which("codex", { PATH: path });
}

const runCommand: RunCommand = async (argv, env) => {
  try {
    const proc = Bun.spawn(lowPriority(argv), { env, stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => proc.kill(), TIMEOUT_MS);
    const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    clearTimeout(timer);
    return proc.signalCode ? undefined : out + err;
  } catch {
    return undefined;
  }
};

export class SignInDetector {
  private cached: { at: number; found: Omit<DetectedSignIns, "connected"> } | undefined;

  constructor(private readonly d: DetectDeps) {}

  async detect(): Promise<DetectedSignIns> {
    const [found, connected] = await Promise.all([this.onThisMac(), this.d.connected().catch(() => [])]);
    return { ...found, connected };
  }

  /** Claude Code and Codex on this Mac, asked at most every 30 seconds. */
  private async onThisMac(): Promise<Omit<DetectedSignIns, "connected">> {
    if (!this.d.onPersonsMac) return {};
    const now = (this.d.now ?? Date.now)();
    if (this.cached && now - this.cached.at < CACHE_MS) return this.cached.found;
    const run = this.d.run ?? runCommand;
    // The person's own Claude Code settings (no CLAUDE_CONFIG_DIR): what `claude` in their Terminal would say.
    const env = pick("PATH", "HOME", "LANG", "TMPDIR", "USER", "SHELL");
    const codex = (this.d.findCodex ?? findCodex)();
    const [claudeOut, codexOut] = await Promise.all([
      run([this.d.claudeExecutable, "auth", "status", "--json"], env),
      codex ? run([codex, "login", "status"], env) : undefined,
    ]);
    const claudeCode = parseClaudeStatus(claudeOut);
    const found = { ...(claudeCode ? { claudeCode } : {}), ...(parseCodexStatus(codexOut) ? { codex: true } : {}) };
    this.cached = { at: now, found };
    return found;
  }
}

function pick(...keys: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) if (process.env[k]) out[k] = process.env[k]!;
  return out;
}
