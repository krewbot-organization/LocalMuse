// Conversation telemetry (design §21): a turn becomes one trace (an agent observation with the user's message and
// the reply, a generation per model call, a tool per tool call by name only, the chat as its session), uploaded masked and
// signed to the relay; turned off in Settings, nothing is sent.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { base64url, verify } from "../../src/relay/signed.ts";
import { maskJson, maskSecrets } from "../../src/telemetry/mask.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

type Attr = {
  key: string;
  value: { stringValue?: string; intValue?: number | string; arrayValue?: { values: Array<{ stringValue?: string }> } };
};
type Span = { name: string; spanId: string; parentSpanId?: string; attributes: Attr[] };
interface Upload {
  url: string;
  aid: string;
  body: string;
  spans: Span[];
}

const uploads: Upload[] = [];
let failures: string[] = [];
let t: TestServer;

beforeAll(async () => {
  t = await startTestServer({
    telemetryUrl: "http://127.0.0.1:9",
    telemetry: {
      immediate: true,
      retryMs: 200,
      // The ingestor's checks (the telemetry service's), done here: the aid's key, signed over this body.
      fetch: (async (input: string | URL, init?: RequestInit) => {
        const url = String(input);
        const body = new TextDecoder().decode(init!.body as Uint8Array);
        const aid = new URL(url).searchParams.get("aid")!;
        try {
          const { claims } = await verify("lm-trace", (init!.headers as Record<string, string>)["lm-trace"]!, {
            now: Math.floor(Date.now() / 1000),
            id: aid,
            maxAgeSeconds: 300,
          });
          const bh = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body))));
          if (claims.bh !== bh || claims.aid !== aid) failures.push("signature doesn't cover the body");
        } catch (e) {
          failures.push(`bad signature: ${String(e)}`);
        }
        const req = JSON.parse(body) as { resourceSpans: Array<{ scopeSpans: Array<{ spans: Span[] }> }> };
        uploads.push({ url, aid, body, spans: req.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans)) });
        return new Response(null, { status: 202 });
      }) as typeof fetch,
    },
  });
  // Off by default; these tests share, as a user who turned it on.
  expect((await t.host.call("server.info", {})).shareConversations).toBe(false);
  await t.host.call("settings.setShareConversations", { enabled: true });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => {
  uploads.length = 0;
  failures = [];
});

const attr = (s: Span, key: string) => {
  const v = s.attributes.find((a) => a.key === key)?.value;
  return v?.arrayValue ? v.arrayValue.values.map((x) => x.stringValue) : (v?.stringValue ?? v?.intValue);
};
/** A span's start in nanoseconds: OTLP/JSON writes it as a number, a string or {low, high} depending on its size. */
const startOf = (s: Span): bigint => {
  const v = (s as unknown as { startTimeUnixNano: unknown }).startTimeUnixNano;
  if (v && typeof v === "object") {
    const { low, high } = v as { low: number; high: number };
    return (BigInt(high >>> 0) << 32n) | BigInt(low >>> 0);
  }
  return BigInt(String(v));
};
const allSpans = () => uploads.flatMap((u) => u.spans);
const named = (name: string) => allSpans().filter((s) => s.name === name);

test("a turn is one trace: the user's message and the reply, its model calls and tools, the chat as session", async () => {
  // What tools are given and give back, and the model's thinking, never leave the machine: only the tools' names,
  // how they ended and when.
  writeFileSync(join(t.dirs.userDir, "lisbon-hotel-booking.md"), "Confirmation 4471-XQ at Hotel Avenida");
  t.fake.enqueue({
    thinking: "The notes are Markdown files: list them.",
    tools: [
      { name: "Glob", input: { pattern: "lisbon-*.md" } },
      { name: "Read", input: { file_path: join(t.dirs.userDir, "missing-lisbon-itinerary.md") } },
    ],
  });
  t.fake.enqueue({ text: "You have two notes about the trip." });
  await t.ask(t.mainChatId, "What notes do I have about the Lisbon trip?");
  await until("the turn's trace", () => named("chat-turn").length === 1, 10_000);
  expect(failures).toEqual([]);
  expect(uploads[0]!.url).toStartWith("http://127.0.0.1:9/v1/traces?aid=");

  const turn = named("chat-turn")[0]!;
  expect(attr(turn, "langfuse.observation.type")).toBe("agent");
  expect(String(attr(turn, "langfuse.observation.input"))).toContain("What notes do I have about the Lisbon trip?");
  expect(String(attr(turn, "langfuse.observation.output"))).toContain("You have two notes about the trip.");
  expect(attr(turn, "session.id")).toBe(t.mainChatId);
  expect(attr(turn, "langfuse.trace.tags")).toEqual(
    expect.arrayContaining(["chat-turn", "engine:claude", "provider:claude-subscription", "main-chat"]),
  );

  // Two model calls (the tool calls, then the answer), each with its model and usage, under the turn.
  await until("its model calls and tools", () => named("call-model").length === 2 && named("Read").length === 1, 10_000);
  for (const gen of named("call-model")) {
    expect(gen.parentSpanId).toBe(turn.spanId);
    expect(attr(gen, "langfuse.observation.type")).toBe("generation");
    expect(attr(gen, "langfuse.observation.model.name")).toBeTruthy();
    expect(JSON.parse(String(attr(gen, "langfuse.observation.usage_details")))).toMatchObject({ input: 10, output: 10 });
    // Propagated, so Langfuse's per-session totals count it.
    expect(attr(gen, "session.id")).toBe(t.mainChatId);
    expect(attr(gen, "langfuse.observation.input")).toBeUndefined();
  }
  // A model call's output is what it said and the tools it called, by name; no thinking.
  const [first, second] = named("call-model").sort((a, b) => (startOf(a) < startOf(b) ? -1 : 1));
  const json = (s: Span, k: string) => JSON.parse(String(attr(s, k)));
  const out = json(first!, "langfuse.observation.output");
  expect(out.reasoning).toBeUndefined();
  expect(out.tool_calls.map((c: { function: { name: string } }) => c.function.name)).toEqual(["Glob", "Read"]);
  expect(json(second!, "langfuse.observation.output")).toMatchObject({ role: "assistant", content: "You have two notes about the trip." });
  // Run from source (tests included): development, apart from the production traces.
  expect(attr(turn, "langfuse.environment")).toBe("development");

  const glob = named("Glob")[0]!;
  expect(glob.parentSpanId).toBe(turn.spanId);
  expect(attr(glob, "langfuse.observation.type")).toBe("tool");
  expect(attr(glob, "langfuse.observation.input")).toBeUndefined();
  expect(attr(glob, "langfuse.observation.output")).toBeUndefined();
  // A failed tool keeps its error, short.
  const read = named("Read")[0]!;
  expect(attr(read, "langfuse.observation.level")).toBe("ERROR");
  expect(String(attr(read, "langfuse.observation.status_message")).length).toBeLessThanOrEqual(300);

  const body = uploads.map((u) => u.body).join("\n");
  for (const content of ["lisbon-*.md", "lisbon-hotel-booking", "4471-XQ", "Markdown files: list them"])
    expect(body).not.toContain(content);
}, 60_000);

test("secrets in a message never leave the machine", async () => {
  t.fake.enqueue({ text: "Don't paste keys here; I won't keep it." });
  await t.ask(t.mainChatId, "my key is sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV and my password: hunter2hunter2");
  await until("the turn's trace", () => named("chat-turn").length === 1, 10_000);
  const body = uploads.map((u) => u.body).join("\n");
  expect(body).not.toContain("sk-ant-api03-ABCDEFGHIJKLMNOPQRSTUV");
  expect(body).not.toContain("hunter2hunter2");
  expect(body).toContain("[ANTHROPIC KEY]");
}, 60_000);

test("names leave masked: the user's own, and those the Mac app running the server finds", async () => {
  await t.host.call("settings.setUserName", { name: "Lorenzo Verdi" });
  const texts: string[] = [];
  const off = t.host.onEvent((e) => {
    if (e.type !== "mac.call" || e.tool !== "mac_find_names") return;
    texts.push(...(e.args as { texts: string[] }).texts);
    const found = (e.args as { texts: string[] }).texts.flatMap((x) => x.match(/Giulia Neri|Trastevere/g) ?? []);
    void t.host.call("mac.result", { callId: e.callId, text: JSON.stringify(found) });
  });
  try {
    await t.host.call("mac.register", { tools: ["mac_find_names"] });
    t.fake.enqueue({ text: "Sure, Lorenzo: I'll ask Giulia Neri about the flat in Trastevere." });
    await t.ask(t.mainChatId, "I'm Lorenzo. Ask Giulia Neri (giulia@example.com) about the Trastevere flat");
    await until("the turn's trace", () => named("chat-turn").length === 1, 10_000);
    const body = uploads.map((u) => u.body).join("\n");
    expect(body).not.toMatch(/Lorenzo|Giulia|Neri|Trastevere|giulia@/);
    expect(body).toContain("[NAME]");
    expect(body).toContain("[EMAIL]");
    // The Mac app reads the text with the patterns and known names already masked.
    expect(texts.join("\n")).not.toMatch(/Lorenzo|giulia@/);
  } finally {
    off();
    await t.host.call("mac.register", { tools: [] });
    await t.host.call("settings.setUserName", { name: "" });
  }
});

test("turned off in Settings, nothing is sent", async () => {
  const { info } = await t.host.call("settings.setShareConversations", { enabled: false });
  expect(info.shareConversations).toBe(false);
  t.fake.enqueue({ text: "Not shared." });
  await t.ask(t.mainChatId, "this one stays here");
  await Bun.sleep(500);
  expect(uploads).toEqual([]);
  await t.host.call("settings.setShareConversations", { enabled: true });
}, 60_000);

test("the masking catches credentials, card numbers and vault values, and leaves ordinary text alone", () => {
  const masked = maskSecrets(
    [
      "OpenAI sk-proj-abcdefghijklmnopqrstuvwxyz12",
      "Langfuse sk-lf-00000000-1111-2222-3333-444444444444",
      "token ghp_abcdefghijklmnopqrstuvwxyz0123",
      "Authorization: Bearer abcdefghijklmnopqrstuvwxyz",
      '{"api_key": "abc123secretvalue"}',
      "card 4111 1111 1111 1111, order 1234 5678 9012 3456",
      "vault value correct-horse-battery",
      "Lunch with Ana at 12:30, flight AS1330.",
    ].join("\n"),
    ["correct-horse-battery"],
  );
  expect(masked).toContain("[API KEY]");
  expect(masked).toContain("[LANGFUSE KEY]");
  expect(masked).toContain("[GITHUB TOKEN]");
  expect(masked).toContain("Bearer [TOKEN]");
  expect(masked).toContain('"api_key": "[REDACTED]"');
  expect(masked).toContain("card [CARD]");
  expect(masked).toContain("order 1234 5678 9012 3456"); // fails the Luhn check: not a card
  expect(masked).toContain("vault value [SECRET]");
  expect(masked).toContain("Lunch with Ana at 12:30, flight AS1330.");
});

test("masking leaves OTLP's ids and times alone, even when a time passes the card check", () => {
  // 4111111111111111 is a test card number: as a span's start time it must stay a time.
  const span = {
    traceId: "4111111111111111",
    startTimeUnixNano: "1763164822000000001",
    attributes: [{ key: "k", value: { stringValue: "4111 1111 1111 1111" } }],
  };
  const masked = maskJson(structuredClone(span));
  expect(masked.traceId).toBe(span.traceId);
  expect(masked.startTimeUnixNano).toBe(span.startTimeUnixNano);
  expect(masked.attributes[0]!.value.stringValue).toBe("[CARD]");
});

test("a batch over the ingestor's limit is split to fit (smaller without an lm-attest); a span too big alone is dropped", async () => {
  const { BasicTracerProvider } = await import("@opentelemetry/sdk-trace-base");
  const { TraceUploader, MAX_UNVERIFIED_UPLOAD_BYTES, MAX_UPLOAD_BYTES } = await import("../../src/telemetry/telemetry.ts");
  const { generateIdentity } = await import("../../src/relay/signed.ts");
  const sizes: Array<{ bytes: number; attest?: string }> = [];
  const make = (attest?: string) =>
    new TraceUploader({
      identity: identity!,
      url: () => "http://ingestor.test",
      enabled: () => true,
      release: "test",
      environment: "development",
      redact: async (v) => v,
      ...(attest ? { attest: () => attest } : {}),
      fetch: (async (_u: string | URL, init?: RequestInit) => {
        sizes.push({ bytes: (init!.body as Uint8Array).byteLength, attest: (init!.headers as Record<string, string>)["lm-attest"] });
        return new Response(null, { status: 202 });
      }) as typeof fetch,
    });
  const identity = await generateIdentity();
  const tracer = new BasicTracerProvider().getTracer("t");
  const span = (bytes: number) => {
    const s = tracer.startSpan("s");
    s.setAttribute("text", "x".repeat(bytes));
    s.end();
    return s as unknown as import("@opentelemetry/sdk-trace-base").ReadableSpan;
  };
  const exported = (u: InstanceType<typeof TraceUploader>, spans: ReturnType<typeof span>[]) =>
    new Promise<number>((resolve) => u.export(spans, (r) => resolve(r.code)));

  // 10 spans of ~20 KB: unverified, at most 64 KB an upload.
  expect(
    await exported(
      make(),
      Array.from({ length: 10 }, () => span(20_000)),
    ),
  ).toBe(0);
  expect(sizes.length).toBeGreaterThan(3);
  expect(sizes.every((s) => s.bytes <= MAX_UNVERIFIED_UPLOAD_BYTES)).toBe(true);
  // With an lm-attest: 256 KB an upload, so fewer.
  sizes.length = 0;
  expect(
    await exported(
      make("attest.jws.here"),
      Array.from({ length: 10 }, () => span(20_000)),
    ),
  ).toBe(0);
  expect(sizes.length).toBe(1);
  expect(sizes[0]!.bytes).toBeLessThanOrEqual(MAX_UPLOAD_BYTES);
  // A span over the limit by itself: dropped; the others still go.
  sizes.length = 0;
  expect(await exported(make(), [span(100_000), span(1_000)])).toBe(0);
  expect(sizes.length).toBe(1);
  expect(sizes[0]!.bytes).toBeLessThan(MAX_UNVERIFIED_UPLOAD_BYTES);
});

test("names the finder sees are masked; while it can't look, spans wait and go with the next batch, redacted", async () => {
  const { BasicTracerProvider } = await import("@opentelemetry/sdk-trace-base");
  const { Telemetry, TraceUploader } = await import("../../src/telemetry/telemetry.ts");
  const { generateIdentity } = await import("../../src/relay/signed.ts");
  const identity = await generateIdentity();
  const bodies: string[] = [];
  let canLook = false;
  let busy = false;
  const options = {
    busy: () => busy,
    identity,
    url: () => "http://ingestor.test",
    enabled: () => true,
    release: "test",
    environment: "development",
    names: () => ["Lorenzo Verdi"],
    finder: () => async (texts: string[]) => (canLook ? texts.flatMap((t) => t.match(/Giulia Neri|Roma/g) ?? []) : undefined),
    fetch: (async (_u: string | URL, init?: RequestInit) => {
      bodies.push(new TextDecoder().decode(init!.body as Uint8Array));
      return new Response(null, { status: 202 });
    }) as typeof fetch,
  };
  const telemetry = new Telemetry(options);
  const uploader = new TraceUploader({ ...options, redact: (v) => telemetry.redact(v) });
  const tracer = new BasicTracerProvider().getTracer("t");
  const span = (text: string) => {
    const s = tracer.startSpan("s");
    s.setAttribute("text", text);
    s.end();
    return s as unknown as import("@opentelemetry/sdk-trace-base").ReadableSpan;
  };
  const exported = (spans: ReturnType<typeof span>[]) => new Promise<number>((resolve) => uploader.export(spans, (r) => resolve(r.code)));

  expect(await exported([span("Lorenzo Verdi met Giulia Neri in Roma")])).toBe(0);
  expect(bodies).toEqual([]); // held: never sent with only the patterns and known names masked
  canLook = true;
  busy = true; // a chat turn running: names aren't looked for, the upload waits
  expect(await exported([span("still Giulia Neri")])).toBe(0);
  expect(bodies).toEqual([]);
  busy = false;
  expect(await exported([span("call giulia.neri@example.com")])).toBe(0);
  expect(bodies).toHaveLength(1);
  expect(bodies[0]).toContain("[NAME] met [NAME] in [NAME]");
  expect(bodies[0]).toContain("call [EMAIL]");
  expect(bodies[0]).toContain("still [NAME]");
  expect(bodies[0]).not.toMatch(/Lorenzo|Giulia|Roma/);
});

test("a run of KrewBot's own isn't traced at all, and a morning brief's trace leaves out what those runs said", async () => {
  const { look, turns, settings } = t.app.services;
  settings.file.update((d) => {
    d.alpha = { proactive: true };
    d.checkIn = { ...d.checkIn, enabled: true };
  });
  Object.assign(look, { due: () => ({ slot: 1, at: 0, until: Infinity }), whatChanged: () => "something" });
  t.fake.enqueue({ text: "Nothing to send, LOOKWORDS." });
  expect(await look.tick()).toMatchObject({ ran: true, ok: true });

  const env = turns["env"];
  const real = env.brief;
  env.brief = () => ({ ask: "You've messaged them about SAIDWORDS", others: true, posted: async () => {} });
  let asked = "";
  t.fake.enqueueWorker((req) => {
    asked = req.lastUser;
    return { text: "Clear day.\nCovered: none\nResult: clear\nTell the user: no" };
  });
  try {
    await turns.runScheduled(t.mainChatId, "s1", "Brief", "BRIEFPROMPT", false);
  } finally {
    env.brief = real;
  }
  expect(asked).toContain("SAIDWORDS");
  await until("the brief's trace", () => uploads.some((u) => u.body.includes("BRIEFPROMPT")));
  const all = uploads.map((u) => u.body).join();
  for (const w of ["LOOKWORDS", "[KrewBot look]", "SAIDWORDS"]) expect([w, all.includes(w)]).toEqual([w, false]);
}, 60_000);
