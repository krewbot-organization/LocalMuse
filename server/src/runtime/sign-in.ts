// "Sign in with Claude" and "Sign in with ChatGPT" (Settings → Model, the first run): connecting a subscription
// without a Terminal and without copying a token.
//
// - Claude: the bundled Claude Code's `setup-token`, in a terminal of its own. It opens claude.com in the browser
//   of the Mac it runs on; the person approves, and Claude Code prints a long-lived token, which we read from its
//   screen and save as the model token (never logged). Started from another device (an iPhone), the browser can't
//   come back to this Mac: the person opens the link there and pastes the code the page shows, which we type in.
// - ChatGPT: the bundled OpenCode's own ChatGPT Plus/Pro sign-in (OpenCodeEngine.startSignIn). On this Mac, its
//   "Sign in with ChatGPT" (the browser; its older browser one if that's missing); from another device, the device
//   code one (a code to enter on OpenAI's page). OpenCode keeps the sign-in; we save the provider and the model it offers.
// - Any other OpenCode integration with a sign-in (SuperGrok, GitHub Copilot, Poe…): the same, with the method asked
//   for (its first by default); a page that shows a code to paste back takes it (settings.signIn.code).
//
// One sign-in at a time. The client polls `status` until it's done or failed.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomToken } from "../core/ids.ts";
import { logger } from "../core/log.ts";
import { lowPriority } from "../core/low-priority.ts";
import type { ProviderId } from "./providers.ts";
import { pickModels } from "./integrations.ts";
import type { IntegrationModel } from "./opencode/opencode-engine.ts";

const log = logger("sign-in");

export type SignInProvider = "claude-subscription" | "chatgpt-subscription" | "opencode-integration";

export type SignInState =
  | {
      phase: "waiting";
      /** The page to sign in on. On this Mac it's already open in the browser. */
      url: string;
      /** A code to type on that page (ChatGPT, signing in from another device). */
      userCode?: string;
      /** The page will show a code to paste back here (Claude, from another device, or if the browser can't return). */
      canPasteCode: boolean;
    }
  | { phase: "done"; provider: SignInProvider; model?: string }
  | { phase: "failed"; error: string };

export interface SignInDeps {
  claudeExecutable: string;
  /** OpenCode's sign-in for an integration (`openai`: a ChatGPT plan), by the first method that matches (none: its first). */
  opencode: {
    start(
      integration: string,
      methods: RegExp[],
    ): Promise<{
      url: string;
      instructions: string;
      /** Its page shows a code to paste back (`paste`). */
      canPaste?: boolean;
      paste?(code: string): Promise<void>;
      finished: Promise<{ models: IntegrationModel[] }>;
      stop(): void;
    }>;
    reload(): Promise<void>;
  };
  /** Saves the subscription as the model (the Claude token goes to the secrets store). */
  save(provider: ProviderId, token: string | undefined, model?: string, integration?: string): Promise<void>;
  /** Opens a link in this Mac's browser. */
  open(url: string): void;
  /** How long a sign-in may wait for the person. */
  timeoutMs?: number;
  /**
   * Keeps a hosted machine awake while a sign-in waits (the wake clock's hold; returns its release): the person is
   * away on the sign-in page, with no device connected, and the waiting Claude Code or OpenCode must still be there
   * when they come back with the code.
   */
  hold?: (reason: string) => () => void;
}

/** The token `claude setup-token` prints when it's done. */
export const CLAUDE_TOKEN = /sk-ant-oat01-[A-Za-z0-9_-]{20,}/;
/** Claude Code refusing a pasted code: "OAuth error: <why>" then "Press Enter to retry". */
const CLAUDE_CODE_REFUSED = /OAuth error:\s*([^\r\n]*?\.)\s*(?:Press\s*Enter|\r|\n)/;
/** The pause between a pasted code and its Enter. */
const ENTER_AFTER_MS = 300;
/** The sign-in link it prints (claude.com or claude.ai). */
const CLAUDE_URL = /https:\/\/claude\.(?:com|ai)\/[^\s"'<>]*oauth\/authorize\?[^\s"'<>]+/;

/** Terminal output as plain text: no colors, cursor moves or titles. */
export function plainText(s: string): string {
  // Escape sequences are what's being removed, so the patterns name the escape character on purpose.
  /* eslint-disable no-control-regex */
  return s
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
    .replace(/\x1b\[[0-9;?<>=]*[ -/]*[@-~]/g, "")
    .replace(/\x1b[()][0-9A-Za-z]/g, "")
    .replace(/\x1b[=>78]/g, "");
  /* eslint-enable no-control-regex */
}

interface Running {
  id: string;
  provider: SignInProvider;
  state: SignInState;
  /** Settles once the sign-in is over (done, failed, timed out or stopped). */
  ended: Promise<void>;
  submitCode(code: string): void;
  stop(): void;
}

export class SubscriptionSignIn {
  private current: Running | undefined;

  constructor(private readonly d: SignInDeps) {}

  /**
   * Starts signing in; any sign-in still running is stopped. `here`: the person is at this Mac (its browser opens);
   * otherwise they finish on their own device with the link and a code.
   */
  async start(provider: SignInProvider, here: boolean, integration?: string, method?: string): Promise<{ id: string; state: SignInState }> {
    if (provider === "opencode-integration" && !integration) throw new Error("Name the provider to sign in to.");
    this.current?.stop();
    const run =
      provider === "claude-subscription"
        ? await this.claude(here)
        : provider === "chatgpt-subscription"
          ? // On this Mac, OpenCode's own ChatGPT sign-in; its older browser one where that's missing.
            await this.opencode(provider, "openai", here ? [/^Sign in with ChatGPT$/i, /browser/i] : [/headless|device/i], here)
          : await this.opencode(provider, integration!, method ? [new RegExp(`^${RegExp.escape(method)}$`)] : [], here);
    this.current = run;
    if (run.state.phase === "waiting" && this.d.hold) void run.ended.then(this.d.hold(`signing in (${provider})`));
    return { id: run.id, state: run.state };
  }

  /**
   * How the sign-in `id` ended, once it has (immediately when it isn't the running one): the model changed only
   * when it's `done`, so that's when the change is announced, once (not on every start).
   */
  async ended(id: string): Promise<SignInState> {
    const r = this.current?.id === id ? this.current : undefined;
    if (!r) return { phase: "failed", error: "No such sign-in." };
    await r.ended;
    return r.state;
  }

  status(id: string): SignInState {
    const r = this.find(id);
    return r.state;
  }

  /** The code the sign-in page showed (Claude), typed into Claude Code. */
  submitCode(id: string, code: string) {
    const r = this.find(id);
    if (r.state.phase !== "waiting" || !r.state.canPasteCode) throw new Error("This sign-in doesn't take a code.");
    r.submitCode(code.replace(/\s+/g, ""));
  }

  cancel(id: string) {
    const r = this.current;
    if (r?.id !== id) return;
    r.stop();
    if (r.state.phase === "waiting") r.state = { phase: "failed", error: "Cancelled." };
  }

  private find(id: string): Running {
    if (this.current?.id !== id) throw new Error("No such sign-in: start again.");
    return this.current;
  }

  // ---- Claude ----

  private async claude(here: boolean): Promise<Running> {
    const id = randomToken(12);
    // Its own config folder: setup-token saves nothing there, and it keeps the person's ~/.claude out of it.
    const configDir = mkdtempSync(join(tmpdir(), "krewbot-claude-sign-in-"));
    let screen = "";
    let done = false;
    let saving = false;
    let submitted = false;
    let resolveFirst!: () => void;
    const first = new Promise<void>((r) => (resolveFirst = r));
    let resolveEnded!: () => void;
    const run: Running = {
      id,
      provider: "claude-subscription",
      state: { phase: "failed", error: "Claude Code didn't show a sign-in link." },
      ended: new Promise<void>((r) => (resolveEnded = r)),
      submitCode: (code) => {
        // What Claude Code shows from here on is about this code (an error to say, or the token).
        screen = "";
        submitted = true;
        // The code, then Enter on its own: Claude Code's input (Ink, raw mode) takes a chunk of several
        // characters as a paste, Enter included, so "code\r" in one write sits typed in the field, never sent
        // (2026-11-24: Continue did nothing).
        proc.terminal?.write(code);
        setTimeout(() => {
          if (!done) proc.terminal?.write("\r");
        }, ENTER_AFTER_MS);
      },
      stop: () => finish(),
    };
    const finish = (state?: SignInState) => {
      if (done) return;
      done = true;
      if (state) run.state = state;
      clearTimeout(timer);
      try {
        proc.kill();
      } catch {
        // already gone
      }
      rmSync(configDir, { recursive: true, force: true });
      resolveFirst();
      resolveEnded();
    };
    const proc = Bun.spawn(lowPriority([this.d.claudeExecutable, "setup-token"]), {
      env: {
        ...pick("PATH", "HOME", "LANG", "TMPDIR", "USER", "SHELL"),
        CLAUDE_CONFIG_DIR: configDir,
        TERM: "xterm-256color",
        // From another device, nothing opens here: the person opens the link where they are.
        ...(here ? {} : { BROWSER: "/usr/bin/true" }),
      },
      // Wide, so the link and the token are never wrapped across lines.
      terminal: {
        cols: 2000,
        rows: 50,
        data: (_t, bytes) => {
          screen = (screen + new TextDecoder().decode(bytes)).slice(-200_000);
          const text = plainText(screen);
          const token = text.match(CLAUDE_TOKEN)?.[0];
          if (token && !done && !saving) {
            saving = true;
            // Saved before anything else; the token itself is never logged or returned.
            void this.d.save("claude-subscription", token).then(
              () => finish({ phase: "done", provider: "claude-subscription" }),
              (err) => finish({ phase: "failed", error: `Signed in, but the token couldn't be saved: ${String(err)}` }),
            );
            return;
          }
          // The code was refused (wrong, expired, from an earlier sign-in): Claude Code says so and waits for Enter
          // to start over with a new link, which this sign-in can't use. Said, so the person starts again.
          const refused = submitted && !done ? text.match(CLAUDE_CODE_REFUSED)?.[1]?.trim() : undefined;
          if (refused) {
            log.warn("claude setup-token refused the code");
            finish({ phase: "failed", error: refused });
            return;
          }
          const url = text.match(CLAUDE_URL)?.[0];
          if (url && run.state.phase !== "waiting" && !done) {
            run.state = { phase: "waiting", url, canPasteCode: true };
            resolveFirst();
          }
        },
      },
    } as Parameters<typeof Bun.spawn>[1] & { terminal: unknown });
    const timer = setTimeout(
      () => finish({ phase: "failed", error: "The sign-in timed out. Start again." }),
      this.d.timeoutMs ?? 15 * 60_000,
    );
    void proc.exited.then((code) => {
      if (!done) {
        const last =
          plainText(screen)
            .split(/\r?\n/)
            .map((l) => l.trim())
            .filter(Boolean)
            .pop() ?? "";
        log.warn("claude setup-token ended without a token", { code });
        finish({ phase: "failed", error: `Claude Code stopped before the sign-in finished${last ? `: ${last.slice(0, 200)}` : "."}` });
      }
    });
    // The link appears within seconds; past that, say so rather than wait.
    await Promise.race([first, Bun.sleep(30_000)]);
    if (run.state.phase === "failed" && !done) finish();
    return run;
  }

  // ---- OpenCode: a ChatGPT plan, any other integration ----

  private async opencode(provider: SignInProvider, integration: string, methods: RegExp[], here: boolean): Promise<Running> {
    const id = randomToken(12);
    const s = await this.d.opencode.start(integration, methods);
    const userCode = s.instructions.match(/code:?\s*([A-Z0-9]{4,}-[A-Z0-9]{4,})/i)?.[1];
    // A ChatGPT plan's page always comes back (its browser one here, a device code elsewhere): no code field, as before.
    const canPasteCode = provider !== "chatgpt-subscription" && !!s.canPaste && !!s.paste;
    let resolveEnded!: () => void;
    const ended = new Promise<void>((r) => (resolveEnded = r));
    const run: Running = {
      id,
      provider,
      state: { phase: "waiting", url: s.url, ...(userCode ? { userCode } : {}), canPasteCode },
      ended,
      submitCode: (code) =>
        void s.paste?.(code).catch((err: unknown) => {
          if (run.state.phase === "waiting") run.state = { phase: "failed", error: String(err instanceof Error ? err.message : err) };
        }),
      stop: () => {
        s.stop();
        resolveEnded();
      },
    };
    if (here) this.d.open(s.url);
    const timer = setTimeout(
      () => {
        run.stop();
        if (run.state.phase === "waiting") run.state = { phase: "failed", error: "The sign-in timed out. Start again." };
      },
      this.d.timeoutMs ?? 15 * 60_000,
    );
    void s.finished
      .then(
        async ({ models }) => {
          clearTimeout(timer);
          // A ChatGPT plan: the model OpenCode offers first; another provider: its newest that isn't a small one.
          const model = provider === "chatgpt-subscription" ? models[0]?.id : pickModels(models).model;
          await this.d.save(provider, undefined, model, provider === "opencode-integration" ? integration : undefined);
          await this.d.opencode.reload();
          run.state = { phase: "done", provider, ...(model ? { model } : {}) };
        },
        (err) => {
          clearTimeout(timer);
          if (run.state.phase === "waiting") run.state = { phase: "failed", error: String(err instanceof Error ? err.message : err) };
        },
      )
      .finally(resolveEnded);
    return run;
  }
}

function pick(...keys: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const k of keys) if (process.env[k]) out[k] = process.env[k]!;
  return out;
}
