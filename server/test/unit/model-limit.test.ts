// A provider refusing for a limit, on any engine and provider, is told by its type or status
// (never the provider's English), and ends the turn at once with the `model_limit` code and when it lifts. The
// words are ours (limitMessage). The Claude engine's mapping of Claude Code's real output is test/e2e/model-limit.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  limitFromClaudeError,
  limitFromClaudeEvent,
  limitFromOpenCode,
  limitLiftsAt,
  limitMessage,
  LIMIT_PAUSE_MS,
} from "../../src/runtime/model-limit.ts";
import { OpenCodeEngine } from "../../src/runtime/opencode/opencode-engine.ts";
import type { TurnOutcome } from "../../src/runtime/types.ts";

const NOW = Date.UTC(2026, 10, 30, 0, 9, 14);
const RESET_S = Math.floor(NOW / 1000) + 3 * 3600;

/** What ChatGPT's Codex backend answers a plan over its limit (the message seen on a hosted assistant 2026-11-29). */
const CHATGPT_LIMIT = {
  type: "provider.rate-limit",
  message: "The usage limit has been reached",
  status: 429,
  response: {
    body: JSON.stringify({
      error: { type: "usage_limit_reached", message: "The usage limit has been reached", plan_type: "plus", resets_at: RESET_S },
    }),
  },
};

function engine() {
  const dir = mkdtempSync(join(tmpdir(), "lm-oc-"));
  const e = new OpenCodeEngine({
    stateDir: join(dir, "state"),
    runDir: join(dir, "run"),
    pluginDir: join(dir, "plugin"),
    configDir: join(dir, "opencode-config"),
    executable: "/usr/bin/false",
    provider: () => "chatgpt-subscription",
    fastModel: () => undefined,
    mcpCatalogToken: "t",
  } as never);
  let ended: TurnOutcome | undefined;
  let quietUntil: number | undefined;
  (e as any).turns.set("ses1", {
    sink: { quiet: (at: number) => (quietUntil = at) },
    end: (o: TurnOutcome) => (ended ??= o),
    steps: new Map(),
  });
  return {
    event: (type: string, data: object) => (e as any).onEvent({ type, created: 1, data: { sessionID: "ses1", ...data } }),
    ended: () => ended,
    quietUntil: () => quietUntil,
  };
}

describe("telling a limit", () => {
  test("ChatGPT's plan limit is a usage limit with its end, though OpenCode calls it a rate limit", () => {
    expect(limitFromOpenCode(CHATGPT_LIMIT, NOW)).toEqual({ kind: "usage", resetsAt: RESET_S * 1000 });
    expect(limitFromOpenCode({ type: "provider.chatgpt-limit", message: "x" }, NOW)).toEqual({ kind: "usage" });
  });

  test("an API account out of credit, by code or status", () => {
    const openai = {
      type: "provider.quota",
      status: 429,
      response: { body: '{"error":{"type":"insufficient_quota","code":"insufficient_quota"}}' },
    };
    expect(limitFromOpenCode(openai, NOW)).toEqual({ kind: "credit" });
    expect(limitFromOpenCode({ type: "provider.invalid-request", status: 402, response: { body: "{}" } }, NOW)).toEqual({ kind: "credit" });
    expect(limitFromOpenCode({ type: "provider.quota" }, NOW)).toEqual({ kind: "credit" });
  });

  test("a rate limit, with when OpenCode retries as its end", () => {
    const anthropic = {
      type: "provider.rate-limit",
      status: 429,
      response: { body: '{"type":"error","error":{"type":"rate_limit_error"}}' },
    };
    expect(limitFromOpenCode(anthropic, NOW, NOW + 20_000)).toEqual({ kind: "rate", resetsAt: NOW + 20_000 });
  });

  test("not a limit: the free models (their own refusal), other errors, and nothing told by the English alone", () => {
    expect(limitFromOpenCode({ type: "provider.free-limit", status: 429 }, NOW)).toBeUndefined();
    expect(
      limitFromOpenCode({ type: "provider.quota", response: { body: '{"error":{"type":"FreeUsageLimitError"}}' } }, NOW),
    ).toBeUndefined();
    expect(limitFromOpenCode({ type: "provider.auth", status: 401, message: "Invalid API key" }, NOW)).toBeUndefined();
    expect(limitFromOpenCode({ type: "unknown", message: "The usage limit has been reached" }, NOW)).toBeUndefined();
  });

  test("Claude Code: a rejected rate_limit_event is the plan's limit (unless extra usage carries on); its errors", () => {
    expect(limitFromClaudeEvent({ status: "rejected", resetsAt: RESET_S })).toEqual({ kind: "usage", resetsAt: RESET_S * 1000 });
    expect(limitFromClaudeEvent({ status: "allowed_warning", resetsAt: RESET_S })).toBeUndefined();
    expect(limitFromClaudeEvent({ status: "rejected", overageStatus: "allowed" })).toBeUndefined();
    expect(limitFromClaudeError("rate_limit")).toEqual({ kind: "rate" });
    expect(limitFromClaudeError("billing_error")).toEqual({ kind: "credit" });
    expect(limitFromClaudeError("server_error")).toBeUndefined();
  });
});

describe("the words", () => {
  test("who refused, why, and when it lifts, in the user's time zone", () => {
    expect(limitMessage("ChatGPT plan", { kind: "usage", resetsAt: RESET_S * 1000 }, NOW, "America/Denver")).toBe(
      "Your ChatGPT plan has reached its usage limit, so I can't answer right now. It resets at 8:09 PM (in about 3 hours).",
    );
    expect(limitMessage("OpenAI", { kind: "credit" }, NOW)).toBe(
      "Your OpenAI account is out of credit, so I can't answer right now. Add credit with the provider, or switch models in Settings → Model.",
    );
    expect(limitMessage("Anthropic", { kind: "rate" }, NOW)).toMatch(/^Anthropic is refusing requests for now .*Try again later/);
  });

  test("background passes wait until the end, else half an hour", () => {
    expect(limitLiftsAt({ kind: "usage", resetsAt: NOW + 5000 }, NOW)).toBe(NOW + 5000);
    expect(limitLiftsAt({ kind: "rate" }, NOW)).toBe(NOW + LIMIT_PAUSE_MS);
  });
});

describe("the OpenCode engine", () => {
  test("a failed run for a limit ends with model_limit and the limit", () => {
    const e = engine();
    e.event("session.execution.failed", { error: CHATGPT_LIMIT });
    expect(e.ended()).toMatchObject({
      ok: false,
      cancelled: false,
      code: "model_limit",
      limit: { kind: "usage", resetsAt: RESET_S * 1000 },
    });
  });

  test("a retry scheduled for a plan's limit isn't waited out: the turn ends at once", () => {
    const e = engine();
    e.event("session.retry.scheduled", { attempt: 1, at: Date.now() + 10_000, error: CHATGPT_LIMIT });
    expect(e.ended()).toMatchObject({ code: "model_limit", limit: { kind: "usage" } });
    // OpenCode's own end of the interrupted run comes after: the turn's end stays the limit.
    e.event("session.execution.interrupted", {});
    expect(e.ended()).toMatchObject({ code: "model_limit" });
  });

  test("a short rate limit is retried quietly; a long one ends the turn", () => {
    const rate = { type: "provider.rate-limit", status: 429, response: { body: '{"error":{"type":"rate_limit_error"}}' } };
    const short = engine();
    const at = Date.now() + 20_000;
    short.event("session.retry.scheduled", { attempt: 1, at, error: rate });
    expect(short.ended()).toBeUndefined();
    expect(short.quietUntil()).toBe(at);
    const long = engine();
    long.event("session.retry.scheduled", { attempt: 3, at: Date.now() + 10 * 60_000, error: rate });
    expect(long.ended()).toMatchObject({ code: "model_limit", limit: { kind: "rate" } });
  });

  test("another error a retry is scheduled for is still retried", () => {
    const e = engine();
    e.event("session.retry.scheduled", { attempt: 1, at: Date.now() + 5000, error: { type: "provider.internal", status: 500 } });
    expect(e.ended()).toBeUndefined();
  });
});

describe("an OpenCode worker", () => {
  test("refused for a limit, its result says so in our words", () => {
    const dir = mkdtempSync(join(tmpdir(), "lm-oc-"));
    const e = new OpenCodeEngine({
      stateDir: join(dir, "state"),
      runDir: join(dir, "run"),
      pluginDir: join(dir, "plugin"),
      configDir: join(dir, "opencode-config"),
      executable: "/usr/bin/false",
      provider: () => "chatgpt-subscription",
      fastModel: () => undefined,
      mcpCatalogToken: "t",
    } as never);
    let result: [string, string] | undefined;
    const chat = { chatId: "c1", sessionId: "main", req: {}, briefs: [] };
    (e as any).workers.set("w1", { chat, worker: { end: (status: string, text: string) => (result = [status, text]) } });
    (e as any).turns.set("w1", { sink: {}, end: () => {}, steps: new Map(), worker: true });
    // The engine reads the real clock: a reset 3 hours from now, not from NOW.
    const error = structuredClone(CHATGPT_LIMIT);
    error.response.body = CHATGPT_LIMIT.response.body.replace(String(RESET_S), String(Math.floor(Date.now() / 1000) + 3 * 3600));
    (e as any).onEvent({ type: "session.execution.failed", created: 1, data: { sessionID: "w1", error } });
    expect(result?.[0]).toBe("failed");
    expect(result?.[1]).toMatch(/^Your ChatGPT plan has reached its usage limit, so I can't answer right now\. It resets at /);
  });
});
