// A model provider refusing because of a limit: a plan's usage limit (ChatGPT, Claude),
// an API account out of credit, or a rate limit. Every engine reports one in its own terms; each is told here by
// its type or status, never by the provider's English text, and the chat says it in our words with when it ends.

/** `usage`: a plan's usage limit; `credit`: an API account out of credit or over its budget; `rate`: too many requests. */
export type ModelLimitKind = "usage" | "credit" | "rate";

export interface ModelLimit {
  kind: ModelLimitKind;
  /** When the provider says it lifts (ms since the epoch). */
  resetsAt?: number;
  /** The free models: refused again after the time they gave had passed (theirs is a longer window, maybe a day). */
  overdue?: boolean;
}

/** A provider's limit lasting longer than this ends the turn at once rather than waiting on the engine's retries. */
export const LIMIT_WAIT_MS = 2 * 60_000;

/** Background passes wait this long after a limit that gave no end time. */
export const LIMIT_PAUSE_MS = 30 * 60_000;

/** Seconds or milliseconds since the epoch, as ms. */
export function epochMs(t: number): number {
  return t < 1e12 ? t * 1000 : t;
}

function bodyJson(body: string | undefined): Record<string, any> | undefined {
  if (!body) return undefined;
  try {
    const v = JSON.parse(body);
    return v && typeof v === "object" ? v : undefined;
  } catch {
    return undefined;
  }
}

/** The error object a provider's body carries (`{error: {...}}` on OpenAI, Anthropic and most others). */
function errorOf(body: string | undefined): Record<string, any> {
  const j = bodyJson(body);
  return (j?.error && typeof j.error === "object" ? j.error : j) ?? {};
}

/** Error codes (OpenAI's `type`/`code`, Anthropic's `type`, OpenRouter's) that mean out of credit or budget. */
const CREDIT_CODES = new Set([
  "insufficient_quota",
  "billing_error",
  "billing_hard_limit_reached",
  "credit_limit_exceeded",
  "creditlimitexceeded",
  "budgetlimiterror",
  "payment_required",
]);
/** Codes that mean a plan's usage limit. */
const USAGE_CODES = new Set(["usage_limit_reached", "usage_not_included", "gousagelimiterror"]);

function codesOf(body: string | undefined): string[] {
  const e = errorOf(body);
  return [e.type, e.code, e.error_type].filter((c): c is string => typeof c === "string").map((c) => c.toLowerCase());
}

/** When a body says the limit lifts: ChatGPT's `resets_at` / `resets_in_seconds`. */
function resetOf(body: string | undefined, now: number): number | undefined {
  const e = errorOf(body);
  if (typeof e.resets_at === "number") return epochMs(e.resets_at);
  if (typeof e.resets_in_seconds === "number") return now + e.resets_in_seconds * 1000;
  return undefined;
}

/** An OpenCode error (its own classification, `provider.*`, with the provider's status and body). */
export interface OpenCodeError {
  type?: string;
  message?: string;
  status?: number;
  retryAfterMs?: number;
  response?: { body?: string };
}

/**
 * What OpenCode's error says, when it's a limit. Its free models' limit is its own (`free_limit`) and isn't one
 * of these. `retryAt`: when OpenCode schedules its next try (a retried error).
 */
export function limitFromOpenCode(error: OpenCodeError | undefined, now = Date.now(), retryAt?: number): ModelLimit | undefined {
  if (!error) return undefined;
  const type = error.type ?? "";
  if (type === "provider.free-limit") return undefined;
  const body = error.response?.body;
  if (/\bFreeUsageLimitError\b/.test(body ?? "")) return undefined;
  const codes = codesOf(body);
  const resetsAt =
    resetOf(body, now) ??
    (error.retryAfterMs !== undefined ? now + error.retryAfterMs : undefined) ??
    (retryAt !== undefined ? epochMs(retryAt) : undefined);
  const at = resetsAt !== undefined ? { resetsAt } : {};
  if (codes.some((c) => CREDIT_CODES.has(c)) || error.status === 402) return { kind: "credit", ...at };
  if (codes.some((c) => USAGE_CODES.has(c)) || type === "provider.chatgpt-limit" || type === "provider.go-limit")
    return { kind: "usage", ...at };
  if (type === "provider.quota") return { kind: "credit", ...at };
  if (type === "provider.rate-limit" || error.status === 429) return { kind: "rate", ...at };
  return undefined;
}

/** Claude Code's `rate_limit_event` info (a Claude plan). */
export interface ClaudeRateLimitInfo {
  status?: string;
  resetsAt?: number;
  overageStatus?: string;
  overageResetsAt?: number;
}

/** A Claude plan's limit, when Claude Code says the request was refused. */
export function limitFromClaudeEvent(info: ClaudeRateLimitInfo | undefined): ModelLimit | undefined {
  if (info?.status !== "rejected") return undefined;
  // With extra usage on, the plan's own limit isn't the end: only both refused is.
  if (info.overageStatus && info.overageStatus !== "rejected") return undefined;
  const reset = info.resetsAt ?? info.overageResetsAt;
  return { kind: "usage", ...(reset ? { resetsAt: epochMs(reset) } : {}) };
}

/** Claude Code's error on an assistant message or a retry: `rate_limit` and `billing_error` are limits. */
export function limitFromClaudeError(error: string | undefined): ModelLimit | undefined {
  if (error === "rate_limit") return { kind: "rate" };
  if (error === "billing_error") return { kind: "credit" };
  return undefined;
}

/** "9:40 PM" today, "Tue 9:40 PM" within a week, else the date. In the assistant's time zone (`tz`, IANA). */
function when(at: number, now: number, tz?: string): string {
  const opts: Intl.DateTimeFormatOptions = { hour: "numeric", minute: "2-digit", ...(tz ? { timeZone: tz } : {}) };
  const day = (t: number) => new Date(t).toLocaleDateString("en-US", tz ? { timeZone: tz } : {});
  if (day(at) === day(now)) return new Date(at).toLocaleTimeString("en-US", opts);
  if (at - now < 6 * 86_400_000) return new Date(at).toLocaleString("en-US", { weekday: "short", ...opts });
  return new Date(at).toLocaleDateString("en-US", { month: "short", day: "numeric", ...(tz ? { timeZone: tz } : {}) });
}

/** "in 25 minutes", "in about 3 hours". */
function within(ms: number): string {
  const min = Math.max(1, Math.round(ms / 60_000));
  if (min < 60) return `in ${min} minute${min === 1 ? "" : "s"}`;
  const h = Math.round(min / 60);
  if (h < 48) return `in about ${h} hour${h === 1 ? "" : "s"}`;
  return `in about ${Math.round(h / 24)} days`;
}

/**
 * The reply's words: who refused, why, and when it lifts. `provider` is Settings → Model's name for it
 * ("ChatGPT plan", "Claude subscription", "OpenAI").
 */
export function limitMessage(provider: string, limit: ModelLimit, now = Date.now(), tz?: string): string {
  const what =
    limit.kind === "usage"
      ? `Your ${provider} has reached its usage limit`
      : limit.kind === "credit"
        ? `Your ${provider} account is out of credit`
        : `${provider} is refusing requests for now (too many at once)`;
  const end =
    limit.resetsAt && limit.resetsAt > now
      ? ` ${limit.kind === "rate" ? "Try again at" : "It resets at"} ${when(limit.resetsAt, now, tz)} (${within(limit.resetsAt - now)}).`
      : limit.kind === "credit"
        ? " Add credit with the provider, or switch models in Settings → Model."
        : " Try again later, or switch models in Settings → Model.";
  return `${what}, so I can't answer right now.${end}`;
}

/**
 * The free models' quota used up (OpenCode Zen's FreeUsageLimitError, not an overload): when it comes back, in the
 * assistant's time zone, when Zen said; that the message is kept (the next turn gets it too); what works now.
 */
export function freeLimitMessage(resetsAt?: number, now = Date.now(), tz?: string, card = true, overdue = false): string {
  const back = overdue
    ? // Refused again after the time they gave: it isn't when they come back.
      "They may not be back until tomorrow, so try again later."
    : resetsAt && resetsAt > now
      ? // Zen's own time, which has moved on before (a rolling window): "should", and what to do if not.
        `They should come back around ${when(resetsAt, now, tz)} (${within(resetsAt - now)}); if not, try again later.`
      : "Try again later.";
  // The refused message stays in the engine's session: the next message gets it answered too (sending it again
  // would put it in twice).
  const kept = "Your message is kept: once they're back, send anything and I'll answer it too.";
  const now_ = card ? "Or keep going now with one of the options below." : "Or switch models in Settings → Model.";
  return `The free models' messages are used up for now, so I can't answer. ${back} ${kept} ${now_}`;
}

/** When background passes may call the model again: the provider's end time, else LIMIT_PAUSE_MS from now. */
export function limitLiftsAt(limit: ModelLimit, now: number): number {
  return limit.resetsAt && limit.resetsAt > now ? limit.resetsAt : now + LIMIT_PAUSE_MS;
}
