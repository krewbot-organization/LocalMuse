// OpenCode Zen refusing the free models (HTTP 429 FreeUsageLimitError) is told by its error type, never by
// the English text, and ends the turn with our own words (no OpenCode Go upsell) and the `free_limit` code. A
// hosted assistant's next heartbeat then says `freeLimit: true`, once per refusal.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { freeLimitMessage } from "../../src/runtime/model-limit.ts";
import { FREE_MODELS_USED_UP, isFreeLimit, OpenCodeEngine } from "../../src/runtime/opencode/opencode-engine.ts";
import type { TurnOutcome } from "../../src/runtime/types.ts";
import { Gateway } from "../../src/relay/gateway.ts";
import { generateIdentity, verify } from "../../src/relay/signed.ts";

/** What OpenCode 2.3 sends when Zen refuses a free model (its own classification and Zen's body). */
const ZEN_429 = {
  type: "provider.free-limit",
  message: "Free usage limit reached. Connect a provider or subscribe to OpenCode Go to keep going, or switch models.",
  status: 429,
  response: { body: '{"type":"error","error":{"type":"FreeUsageLimitError","message":"Free usage limit reached"}}' },
};

function failTurn(error: object): TurnOutcome | undefined {
  const dir = mkdtempSync(join(tmpdir(), "lm-oc-"));
  const engine = new OpenCodeEngine({
    stateDir: join(dir, "state"),
    runDir: join(dir, "run"),
    pluginDir: join(dir, "plugin"),
    configDir: join(dir, "opencode-config"),
    executable: "/usr/bin/false",
    provider: () => "opencode-free",
    fastModel: () => undefined,
    mcpCatalogToken: "t",
  } as never);
  let ended: TurnOutcome | undefined;
  (engine as any).turns.set("ses1", { sink: {}, end: (e: TurnOutcome) => (ended = e), steps: new Map() });
  (engine as any).onEvent({ type: "session.execution.failed", created: 1, data: { sessionID: "ses1", error } });
  return ended;
}

describe("the engine", () => {
  test("Zen's free limit ends the turn with our words and the free_limit code", () => {
    expect(failTurn(ZEN_429)).toEqual({
      ok: false,
      cancelled: false,
      error: FREE_MODELS_USED_UP,
      code: "free_limit",
      limit: { kind: "usage" },
    });
    expect(FREE_MODELS_USED_UP).not.toMatch(/OpenCode Go|subscri|busy/i);
  });

  test("with Zen's retry-after (OpenCode's retryAfterMs): when the quota comes back", () => {
    const before = Date.now();
    const o = failTurn({ ...ZEN_429, retryAfterMs: 3_736_000 }) as Extract<TurnOutcome, { ok: false }>;
    expect(o.code).toBe("free_limit");
    expect(o.limit!.resetsAt! - before).toBeGreaterThanOrEqual(3_736_000);
    expect(o.limit!.resetsAt! - Date.now()).toBeLessThanOrEqual(3_736_000);
  });

  test("the words: used up (not busy), when it comes back in the assistant's time zone, the message kept", () => {
    const now = Date.UTC(2026, 11, 22, 14, 3);
    const text = freeLimitMessage(now + 3_736_000, now, "America/New_York");
    expect(text).toBe(
      "The free models' messages are used up for now, so I can't answer. They should come back around 10:05 AM (in about 1 hour); if not, try again later. Your message is kept: once they're back, send anything and I'll answer it too. Or keep going now with one of the options below.",
    );
    expect(freeLimitMessage(undefined, now)).toBe(
      "The free models' messages are used up for now, so I can't answer. Try again later. Your message is kept: once they're back, send anything and I'll answer it too. Or keep going now with one of the options below.",
    );
    // A worker's or scheduled run's failure: no card below it.
    expect(freeLimitMessage(undefined, now, undefined, false)).toEndWith("Or switch models in Settings → Model.");
    // A time already past: no time to give.
    expect(freeLimitMessage(now - 1, now)).toContain("Try again later");
  });

  test("told by type: OpenCode's own, or Zen's in the body when OpenCode didn't classify it; not by the text", () => {
    expect(isFreeLimit({ type: "provider.quota", response: ZEN_429.response })).toBe(true);
    expect(isFreeLimit({ type: "provider.rate-limit", response: { body: '{"error":{"type":"RateLimitError"}}' } })).toBe(false);
    expect(isFreeLimit({ type: "unknown", message: ZEN_429.message } as never)).toBe(false);
    expect(isFreeLimit({ type: "provider.go-limit", response: { body: '{"error":{"type":"GoUsageLimitError"}}' } })).toBe(false);
  });

  test("other failures keep OpenCode's message and carry no code", () => {
    expect(failTurn({ type: "provider.auth", message: "Invalid API key", status: 401 })).toEqual({
      ok: false,
      cancelled: false,
      error: "Invalid API key",
    });
  });
});

describe("the heartbeat", () => {
  async function setup(hosted = true) {
    const identity = await generateIdentity();
    const now = 1_800_000_000;
    let t = now;
    const beats: Array<Record<string, unknown>> = [];
    let answer: () => Response = () => Response.json({});
    const gateway = new Gateway({
      identity,
      url: () => (hosted ? "http://gateway.internal" : undefined),
      generation: 1,
      now: () => t++,
      fetch: (async (_url: string, init: RequestInit) => {
        const { claims } = await verify("lm-heartbeat", JSON.parse(String(init.body)).jws, { now: now + 100, id: identity.id });
        beats.push(claims);
        return answer();
      }) as unknown as typeof fetch,
    });
    return { gateway, beats, fail: (r: () => Response) => (answer = r) };
  }

  test("says freeLimit on the next heartbeat only; a heartbeat the gateway didn't take says it again", async () => {
    const { gateway, beats, fail } = await setup();
    await gateway.send("lm-heartbeat");
    gateway.freeLimit();
    gateway.freeLimit(); // two refusals before a heartbeat: one report
    fail(() => Response.json({ error: "internal" }, { status: 500 }));
    await gateway.send("lm-heartbeat");
    fail(() => Response.json({}));
    await gateway.send("lm-heartbeat");
    await gateway.send("lm-heartbeat");
    expect(beats.map((b) => b.freeLimit)).toEqual([undefined, true, true, undefined]);
  });

  test("only heartbeats carry it, and nothing is kept when not hosted", async () => {
    const hosted = await setup();
    hosted.gateway.freeLimit();
    await hosted.gateway.send("lm-goodbye").catch(() => {});
    await hosted.gateway.send("lm-heartbeat");
    expect(hosted.beats.at(-1)!.freeLimit).toBe(true);

    const mac = await setup(false);
    mac.gateway.freeLimit();
    expect(await mac.gateway.send("lm-heartbeat")).toEqual({ ok: false, error: "not_hosted" });
    expect(mac.beats).toEqual([]);
  });
});
