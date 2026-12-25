// Usage and metrics (design §21), the cases the 2026-11-22 reviews found: stale chats in the pushes, reasoning
// tokens, a compaction before any call, a stop held up by an endpoint that doesn't answer, archived chats listed.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../src/db/database.ts";
import type { Generation } from "../../src/runtime/types.ts";
import { Metrics } from "../../src/telemetry/metrics.ts";
import { localCompactPoint, localCompaction, opencodeCompactPoint } from "../../src/runtime/opencode/opencode-engine.ts";
import { COMPACTION_MARGIN, localCompactionBuffer, localModelLimits } from "../../src/runtime/local/models.ts";
import { modelName, tokensOf, Usage } from "../../src/telemetry/usage.ts";

function setup(chats: string[]) {
  const db = openDatabase(join(mkdtempSync(join(tmpdir(), "krewbot-usage-")), "db.sqlite"));
  for (const id of chats)
    db.query("INSERT INTO chats (id, kind, title, created_at, last_activity_at) VALUES (?, 'side', ?, 0, 0)").run(id, `Chat ${id}`);
  let now = Date.UTC(2026, 10, 22, 12);
  const usage = new Usage(
    db,
    () => "UTC",
    () => now,
  );
  return { db, usage, advance: (ms: number) => (now += ms), now: () => now };
}

const gen = (usage: Record<string, number>): Generation => ({
  model: "m",
  startedAt: new Date(0),
  endedAt: new Date(0),
  usage,
  text: "",
  toolCalls: [],
});

test("a chat no longer recent drops out of the pushes (gauges report only this push's chats)", async () => {
  const { usage, advance, now } = setup(["chatA", "chatB"]);
  const bodies: string[] = [];
  const fetchFn = (async (_u: string, init: RequestInit) => {
    bodies.push(Buffer.from(await (init.body as Blob).arrayBuffer()).toString("latin1"));
    return new Response("{}");
  }) as unknown as typeof fetch;
  const metrics = new Metrics(usage, {
    assistant: "a1",
    release: "t",
    url: () => "http://127.0.0.1:9/m",
    token: async () => undefined,
    fetch: fetchFn,
    intervalMs: 3_600_000,
    now,
  });
  usage.generation("claude", gen({ input: 10 }), "chatA");
  await metrics.flush();
  expect(bodies.at(-1)).toContain("chatA");
  advance(2 * 3_600_000);
  usage.generation("claude", gen({ input: 10 }), "chatB");
  await metrics.flush();
  expect(bodies.at(-1)).toContain("chatB");
  expect(bodies.at(-1)).not.toContain("chatA");
  await metrics.shutdown();
});

test("onboarding steps are pushed by step, result and what (names only)", async () => {
  const { usage, now } = setup([]);
  const bodies: string[] = [];
  const fetchFn = (async (_u: string, init: RequestInit) => {
    bodies.push(Buffer.from(await (init.body as Blob).arrayBuffer()).toString("latin1"));
    return new Response("{}");
  }) as unknown as typeof fetch;
  const metrics = new Metrics(usage, {
    assistant: "a1",
    release: "t",
    url: () => "http://127.0.0.1:9/m",
    token: async () => undefined,
    fetch: fetchFn,
    intervalMs: 3_600_000,
    now,
  });
  metrics.onboarding("sign_in", "started", "claude-subscription");
  metrics.onboarding("permission", "granted", "screen-recording");
  await metrics.flush();
  for (const s of ["krewbot.onboarding", "sign_in", "started", "claude-subscription", "permission", "screen-recording"])
    expect(bodies.at(-1)).toContain(s);
  await metrics.shutdown();
});

test("OpenCode's reasoning tokens count as output", () => {
  expect(tokensOf(gen({ input: 100, output: 20, reasoning: 800 }))).toEqual({ input: 100, output: 820, cacheRead: 0, cacheWrite: 0 });
});

test("a compaction before the chat's first recorded call is still counted", () => {
  const { usage } = setup(["c1"]);
  usage.compacted("c1", "claude");
  usage.generation("claude", gen({ input: 50, output: 5 }), "c1");
  expect(usage.context("c1")).toMatchObject({ compactions: 1, tokens: 55, model: "m" });
});

test("stopping doesn't wait long on a metrics endpoint that never answers", async () => {
  const { usage } = setup([]);
  const hang = ((_u: string, init: RequestInit) =>
    new Promise((_r, reject) => init.signal?.addEventListener("abort", () => reject(new Error("aborted"))))) as unknown as typeof fetch;
  const metrics = new Metrics(usage, {
    assistant: "a1",
    release: "t",
    url: () => "http://127.0.0.1:9/m",
    token: async () => undefined,
    fetch: hang,
    intervalMs: 3_600_000,
  });
  usage.turn("claude", "complete", 1);
  const start = Date.now();
  await metrics.shutdown();
  expect(Date.now() - start).toBeLessThan(3_000);
});

test("Settings → Usage lists chats not archived, the most recent first, at most 50", () => {
  const ids = Array.from({ length: 60 }, (_, i) => `c${i}`);
  const { db, usage, advance } = setup(ids);
  for (const id of ids) {
    usage.generation("claude", gen({ input: 1 }), id);
    advance(1000);
  }
  db.query("UPDATE chats SET archived = 1 WHERE id = 'c59'").run();
  const listed = usage.contexts().map((c) => c.chatId);
  expect(listed).toHaveLength(50);
  expect(listed[0]).toBe("c58");
  expect(listed).not.toContain("c59");
  expect(usage.contexts()[0]!.title).toBe("Chat c58");
});

test("OpenCode's compaction point follows its own rule", () => {
  expect(opencodeCompactPoint({ context: 200_000, input: 200_000, output: 131_072 })).toBe(170_000); // less 15%
  expect(opencodeCompactPoint({ context: 128_000, output: 16_000 })).toBe(108_800); // no input limit: the context
  expect(opencodeCompactPoint({ context: 400_000, input: 150_000, output: 8_000 })).toBe(127_500); // the input limit
  expect(opencodeCompactPoint({ context: 80_000, output: 8_000 })).toBe(64_000); // at least 16k
  expect(opencodeCompactPoint({ context: 20_000, output: 4_000 })).toBe(17_000); // under 32k: just 15%
  expect(opencodeCompactPoint({ context: 0, output: 0 })).toBeUndefined(); // unknown model: never compacts
  // A buffer (its compaction.buffer, in tokens) replaces the rule when it's smaller than the window.
  expect(opencodeCompactPoint({ context: 32_768, output: 4096 }, 6144)).toBe(26_624);
  expect(opencodeCompactPoint({ context: 32_768, output: 4096 }, 40_000)).toBe(16_768); // too big: the rule
});

test("under 64K OpenCode is told a local model's real window, and keeps a reply and a margin free", () => {
  // 32K (an 8 GB Mac): the real window, a 4K reply, summarized at 26,624; the reply and the margin still fit after it.
  expect([localModelLimits(32_768), localCompactionBuffer(32_768), localCompactPoint(32_768)]).toEqual([
    { context: 32_768, output: 4096 },
    4096 + COMPACTION_MARGIN,
    26_624,
  ]);
  expect(localCompactPoint(32_768)! + 4096 + COMPACTION_MARGIN).toBe(32_768);
  // 48K: an 8K reply, summarized at 38,912 (OpenCode's own rule said 33,152).
  expect([localModelLimits(49_152), localCompactPoint(49_152)]).toEqual([{ context: 49_152, output: 8192 }, 38_912]);
  // From 64K nothing changes: no buffer, the same limits and points as before.
  expect([localCompactPoint(65_536), localCompactPoint(131_072)]).toEqual([49_536, 111_412]);
  for (const context of [65_536, 131_072]) {
    expect(localModelLimits(context)).toEqual({ context, output: 8192 });
    expect(localCompactionBuffer(context)).toBeUndefined();
    expect(localCompaction(context)).toEqual({});
    expect(localCompactPoint(context)).toBe(opencodeCompactPoint({ context, output: 8192 })!);
  }
  expect(localCompaction(32_768)).toEqual({ buffer: 6144 });
  expect(localCompaction(49_152)).toEqual({ keep: { tokens: 7971 }, buffer: 10_240 });
  expect(localCompaction(undefined)).toEqual({});
});

test("Anthropic model ids read as names; others don't guess", () => {
  expect(modelName("claude-opus-5-5")).toBe("Claude Opus 5.5");
  expect(modelName("claude-fable-5")).toBe("Claude Fable 5");
  expect(modelName("gpt-5.6-luna")).toBeUndefined();
  expect(modelName("claude-opus-5-5-20260101")).toBeUndefined();
});
