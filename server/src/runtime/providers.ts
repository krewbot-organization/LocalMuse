// Model providers (design §6, Settings → Model). The Claude subscription runs on the Claude engine; any
// API-key provider runs on OpenCode. Every provider is reached through our key proxy, so engines only
// ever hold a dummy credential.

import type { EngineId } from "./types.ts";

import { PROVIDER_IDS, type ProviderId } from "../protocol/models.ts";

export { PROVIDER_IDS, type ProviderId };

export interface ProviderSpec {
  id: ProviderId;
  label: string;
  engine: EngineId;
  /** The provider's API origin; proxied paths are appended to it. */
  upstream: string;
  /** The path prefix the engine's base URL ends with (e.g. "/v1"). */
  basePath: string;
  /** How the real credential is sent upstream. */
  authHeader(token: string): [name: string, value: string];
  /** The app's own headers the provider wants on every request (OpenRouter's app attribution). */
  extraHeaders?: Record<string, string>;
  /** OpenCode's provider id (its bundled AI SDK provider). */
  opencodeProvider?: string;
  /**
   * Needs no key: the engine talks to the provider itself, without our key proxy (there's nothing to keep
   * from it). OpenCode's free models.
   */
  keyless?: boolean;
  /**
   * Connected by signing in rather than by pasting a key (Settings → Model, "Sign in with …"): `claude` runs the
   * bundled Claude Code's `setup-token`, `chatgpt` the bundled OpenCode's ChatGPT sign-in (runtime/sign-in.ts);
   * `opencode`: any OpenCode integration, connected with its sign-in or a key OpenCode keeps.
   */
  signIn?: "claude" | "chatgpt" | "opencode";
  /** Used when Settings doesn't name a model. Undefined means one must be given. */
  defaultModel?: string;
  defaultFastModel?: string;
  /** The memory pass's model (design §7, decided 2026-12-02); undefined: the fast model. */
  memoryModel?: string;
  /**
   * A model the person runs, OpenAI-compatible, picked without a key: `mac` is "Run on this Mac" (llama-server, which
   * KrewBot runs and queues calls to: runtime/local), `server` is "Your model server" (settings.json localModel.url).
   * Their calls still go through our proxy; their instructions are kept cache-friendly (memory/instructions.ts).
   */
  local?: "mac" | "server";
}

const bearer = (token: string): [string, string] => ["authorization", `Bearer ${token}`];

export const PROVIDERS: Record<ProviderId, ProviderSpec> = {
  "claude-subscription": {
    id: "claude-subscription",
    label: "Claude subscription",
    signIn: "claude",
    engine: "claude",
    upstream: "https://api.anthropic.com",
    basePath: "",
    authHeader: bearer,
    defaultFastModel: "claude-haiku-5-5",
    memoryModel: "claude-sonnet-5-5",
  },
  // A ChatGPT Plus or Pro plan, through OpenCode's own ChatGPT sign-in (the one Codex uses). OpenCode keeps that
  // sign-in and talks to OpenAI itself, like the free models: there's no key for our proxy to hold. The model
  // is the one OpenCode offers by default for the plan, picked when the sign-in finishes.
  "chatgpt-subscription": {
    id: "chatgpt-subscription",
    label: "ChatGPT plan",
    engine: "opencode",
    upstream: "https://chatgpt.com",
    basePath: "",
    authHeader: bearer,
    opencodeProvider: "openai",
    keyless: true,
    signIn: "chatgpt",
  },
  anthropic: {
    id: "anthropic",
    label: "Anthropic API",
    engine: "opencode",
    upstream: "https://api.anthropic.com",
    basePath: "/v1",
    authHeader: (t) => ["x-api-key", t],
    opencodeProvider: "anthropic",
    defaultModel: "claude-opus-5-5",
    defaultFastModel: "claude-haiku-5-5",
    memoryModel: "claude-sonnet-5-5",
  },
  openai: {
    id: "openai",
    label: "OpenAI",
    engine: "opencode",
    upstream: "https://api.openai.com",
    basePath: "/v1",
    authHeader: bearer,
    opencodeProvider: "openai",
  },
  openrouter: {
    id: "openrouter",
    label: "OpenRouter",
    engine: "opencode",
    upstream: "https://openrouter.ai/api",
    basePath: "/v1",
    authHeader: bearer,
    // Names the app and its website (no user data), so KrewBot has an OpenRouter app page and a place in its rankings.
    extraHeaders: { "HTTP-Referer": "https://www.krewbot.com", "X-OpenRouter-Title": "KrewBot" },
    opencodeProvider: "openrouter",
  },
  google: {
    id: "google",
    label: "Google Gemini",
    engine: "opencode",
    upstream: "https://generativelanguage.googleapis.com",
    basePath: "/v1beta",
    authHeader: (t) => ["x-goog-api-key", t],
    opencodeProvider: "google",
  },
  // OpenCode's free models: no account and no key; OpenCode reaches its own service. DeepSeek V4.1
  // Flash is one whose provider keeps nothing and doesn't train on it (opencode.ai/docs/zen); others may.
  // (GLM-5.3 Flash, the first default, was retired on 2026-11-18.)
  "opencode-free": {
    id: "opencode-free",
    label: "Free models (OpenCode)",
    engine: "opencode",
    upstream: "https://opencode.ai",
    basePath: "",
    authHeader: bearer,
    opencodeProvider: "opencode",
    keyless: true,
    defaultModel: "deepseek-v4.1-flash-free",
    defaultFastModel: "deepseek-v4.1-flash-free",
  },
  // Upstream: the llama-server KrewBot runs (runtime/local), or the person's model server (settings.json localModel.url).
  "mac-local": {
    id: "mac-local",
    label: "Run on this Mac",
    engine: "opencode",
    upstream: "",
    basePath: "/v1",
    authHeader: bearer,
    opencodeProvider: "mac-local",
    // Recommended (no model named): OpenCode's name for whichever model KrewBot runs; llama-server serves one.
    defaultModel: "recommended",
    local: "mac",
  },
  "model-server": {
    id: "model-server",
    label: "Your model server",
    engine: "opencode",
    upstream: "",
    basePath: "/v1",
    authHeader: bearer,
    opencodeProvider: "model-server",
    local: "server",
  },
  // Any other provider OpenCode offers (settings.json model.integration: its integration id, which is also OpenCode's
  // provider id): a plan signed in through OpenCode (SuperGrok, GitHub Copilot…) or an API key OpenCode keeps (DeepSeek,
  // a coding plan's key…). OpenCode holds the credential and talks to the provider itself, as for a ChatGPT plan.
  "opencode-integration": {
    id: "opencode-integration",
    label: "Other provider",
    engine: "opencode",
    upstream: "",
    basePath: "",
    authHeader: bearer,
    keyless: true,
    signIn: "opencode",
  },
};

/** OpenCode's id for the provider in use: an integration's own, or the built-in provider's. */
export const opencodeProviderOf = (provider: ProviderId, integration: string | undefined): string | undefined =>
  provider === "opencode-integration" ? integration : PROVIDERS[provider].opencodeProvider;

/** A provider whose model the person runs: a cache-friendly prompt, no key to pick it. */
export const isLocal = (provider: ProviderId | undefined): boolean => !!provider && !!PROVIDERS[provider]?.local;

/** Headers an engine may carry the dummy credential in, depending on its provider SDK. */
export const CREDENTIAL_HEADERS = ["authorization", "x-api-key", "x-goog-api-key"];
