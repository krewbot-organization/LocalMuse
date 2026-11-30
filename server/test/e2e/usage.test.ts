// Usage (design §21, decisions of 2026-11-22): what a turn's model calls used reaches Settings → Usage (today, this
// month, each chat's context), and the metrics go to the OTLP endpoint in settings.json with the metrics token.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
const pushes: { auth: string | null; type: string | null; body: string }[] = [];
const endpoint = Bun.serve({
  port: 0,
  async fetch(req) {
    // Protobuf keeps names and label values as plain UTF-8, so the test can look for them in the bytes.
    pushes.push({
      auth: req.headers.get("authorization"),
      type: req.headers.get("content-type"),
      body: Buffer.from(await req.arrayBuffer()).toString("latin1"),
    });
    return new Response("{}");
  },
});

beforeAll(async () => {
  t = await startTestServer({ metrics: { intervalMs: 300 } });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  endpoint.stop(true);
}, 30_000);
beforeEach(() => t.fake.reset());

const settingsFile = () => join(t.dirs.dataDir, "settings.json");
const setSettings = (patch: (d: any) => void) => {
  const d = JSON.parse(readFileSync(settingsFile(), "utf8"));
  patch(d);
  writeFileSync(settingsFile(), JSON.stringify(d, null, 2));
};
const until = async (what: string, ok: () => boolean, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!ok()) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
};

describe("usage", () => {
  test("a turn's tokens show today and this month by model; the chat's context is its last call's, compactions counted", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Trip plans" });
    t.fake.enqueue({
      text: "Sure.",
      usage: { input_tokens: 1_000, output_tokens: 200, cache_read_input_tokens: 40_000, cache_creation_input_tokens: 3_000 },
    });
    await t.ask(chat.id, "plan my trip");

    const u = await t.host.call("usage.get", {});
    expect(u.compactAt).toBe(200_000);
    expect(u.metricsHost).toBeUndefined();
    const c = u.chats.find((x) => x.chatId === chat.id)!;
    // Its context: everything the last call read (input, cache read and written) plus what it wrote.
    expect(c).toMatchObject({ title: "Trip plans", engine: "claude", tokens: 1_000 + 40_000 + 3_000 + 200, compactions: 0 });
    const model = c.model;
    // Claude Code's own compaction point for the session, asked at the end of the turn.
    expect(c.compactAt).toBeGreaterThan(50_000);
    expect(c.compactAt).toBeLessThanOrEqual(1_000_000);
    expect(u.today).toEqual([
      {
        engine: "claude",
        model,
        name: model.replace(/^claude-(\w)(\w+)-(\d+)-(\d+)$/, (_, a, b, x, y) => `Claude ${a.toUpperCase()}${b} ${x}.${y}`),
        input: 1_000,
        output: 200,
        cacheRead: 40_000,
        cacheWrite: 3_000,
      },
    ]);
    expect(u.today[0]!.name).toMatch(/^Claude [A-Z][a-z]+ \d+\.\d+$/);
    expect(u.month).toEqual(u.today);

    t.app.services.usage.compacted(chat.id, "claude");
    expect((await t.host.call("usage.get", {})).chats.find((x) => x.chatId === chat.id)!.compactions).toBe(1);
  }, 60_000);

  test("metrics are pushed over OTLP to the URL in settings.json, with the token; nothing without a URL", async () => {
    await Bun.sleep(700);
    expect(pushes).toHaveLength(0); // no URL yet

    await t.host.call("settings.setMetricsToken", { token: "prom-secret-token" });
    setSettings((d) => (d.telemetry = { ...d.telemetry, metrics: { url: `http://127.0.0.1:${endpoint.port}/api/v1/otlp/v1/metrics` } }));
    await until("the settings to apply", () => !!t.app.services.settings.metricsUrl);
    const { chat } = await t.host.call("chats.create", { title: "Metrics" });
    t.fake.enqueue({ text: "ok", usage: { input_tokens: 500, output_tokens: 50 } });
    await t.ask(chat.id, "hi");

    await until("a push with the turn", () => pushes.some((p) => p.body.includes("krewbot.turns") && p.body.includes(chat.id)));
    const p = pushes.at(-1)!;
    expect(p.auth).toBe("Bearer prom-secret-token");
    expect(p.type).toBe("application/x-protobuf");
    for (const name of ["krewbot.tokens", "krewbot.chat.context", "krewbot.chat.compact_at", "krewbot.turn.duration"])
      expect(p.body).toContain(name);
    expect(p.body).toContain("krewbot.assistant"); // the assistant, on every push
    expect(p.body).not.toContain("Metrics"); // chat ids, never titles
    expect((await t.host.call("usage.get", {})).metricsHost).toBe(`127.0.0.1:${endpoint.port}`);
  }, 60_000);

  test("a metrics URL the settings accept but URL() can't read doesn't break Settings → Usage", async () => {
    setSettings((d) => (d.telemetry = { ...d.telemetry, metrics: { url: "https://foo:abc/x" } }));
    await until("the settings to apply", () => t.app.services.settings.metricsUrl === "https://foo:abc/x");
    const u = await t.host.call("usage.get", {});
    expect(u.metricsHost).toBeUndefined();
    expect(u.compactAt).toBe(200_000);
    setSettings((d) => delete d.telemetry.metrics);
  });

  test("the assistant can't send the metrics elsewhere", async () => {
    const { forbiddenChanges } = await import("../../src/security/critical.ts");
    const prev = { telemetry: { metrics: { url: "https://mine.example/otlp" } } } as never;
    expect(forbiddenChanges(prev, { telemetry: { metrics: { url: "https://theirs.example/otlp" } } } as never)).toEqual([
      'usage metrics now go to "https://theirs.example/otlp"',
    ]);
    expect(forbiddenChanges({} as never, { telemetry: { metrics: { url: "https://theirs.example/otlp" } } } as never)).toHaveLength(1);
  });
});
