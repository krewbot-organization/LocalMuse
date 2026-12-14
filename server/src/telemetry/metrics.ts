// Usage metrics pushed to Prometheus (design §21, decisions of 2026-11-22): OTLP/HTTP (protobuf) every minute to the
// endpoint in settings.json's telemetry.metrics.url (Prometheus's OTLP receiver, or any OTLP backend), with the
// `metrics-token` secret as a bearer token when set. Off while there's no URL. Pushed, not scraped: a server on a
// Mac at home can't be reached. Numbers, engines, models and chat ids only.
import type { Counter } from "@opentelemetry/api";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { ProtobufMetricsSerializer } from "@opentelemetry/otlp-transformer";
import { resourceFromAttributes } from "@opentelemetry/resources";
import {
  AggregationTemporality,
  InstrumentType,
  MeterProvider,
  PeriodicExportingMetricReader,
  type PushMetricExporter,
  type ResourceMetrics,
} from "@opentelemetry/sdk-metrics";
import { logger } from "../core/log.ts";
import { COMPACT_AT, type Usage } from "./usage.ts";

const log = logger("metrics");

/** A chat's context gauge is reported while it was used this recently. */
const RECENT_MS = 60 * 60_000;
/** At most this many chats' context per push. */
const MAX_CHAT_SERIES = 100;
/** Stopping waits at most this long for the last push (an endpoint that doesn't answer mustn't hold up the stop). */
const LAST_PUSH_MS = 2_000;

export interface MetricsOptions {
  /** This assistant's id (every series carries it). */
  assistant: string;
  release: string;
  /** settings.json's telemetry.metrics.url; undefined: nothing is sent. Read at every push. */
  url: () => string | undefined;
  /** The `metrics-token` secret. */
  token: () => Promise<string | undefined>;
  intervalMs?: number;
  fetch?: typeof fetch;
  now?: () => number;
  /** A hosted assistant: browser-machine starts that failed (the session ran locally), and sessions it lost. */
  browserMachineFailures?: () => number;
}

export class Metrics {
  private readonly provider: MeterProvider;
  private readonly pusher: Pusher;
  private readonly funnel: Counter;
  private readonly attrs: { assistant: string };

  constructor(usage: Usage, o: MetricsOptions) {
    const now = o.now ?? Date.now;
    this.pusher = new Pusher(o);
    this.provider = new MeterProvider({
      resource: resourceFromAttributes({ "service.name": "krewbot", "service.version": o.release, "krewbot.assistant": o.assistant }),
      readers: [new PeriodicExportingMetricReader({ exporter: this.pusher, exportIntervalMillis: o.intervalMs ?? 60_000 })],
    });
    const meter = this.provider.getMeter("krewbot");
    const a = { assistant: o.assistant };
    const tokens = meter.createCounter("krewbot.tokens", { unit: "{token}", description: "Tokens used by model calls, by kind" });
    const compactions = meter.createCounter("krewbot.compactions", { description: "Times an engine compacted a chat's context" });
    const before = meter.createHistogram("krewbot.compaction.context", {
      unit: "{token}",
      description: "A chat's context just before it was compacted",
      advice: { explicitBucketBoundaries: [25_000, 50_000, 100_000, 150_000, 175_000, 200_000, 250_000] },
    });
    this.funnel = meter.createCounter("krewbot.onboarding", { description: "First-run and permission steps, by how they ended" });
    this.attrs = a;
    const turns = meter.createCounter("krewbot.turns", { description: "Turns, by how they ended" });
    const duration = meter.createHistogram("krewbot.turn.duration", {
      unit: "s",
      description: "How long turns took",
      advice: { explicitBucketBoundaries: [1, 2, 5, 10, 20, 30, 60, 120, 300, 600] },
    });
    if (o.browserMachineFailures)
      meter
        .createObservableCounter("krewbot.browser_machine.failures", {
          description: "Browser-machine starts that failed (the session ran on the assistant) and sessions it lost",
        })
        .addCallback((r) => r.observe(o.browserMachineFailures!(), a));
    meter
      .createObservableGauge("krewbot.chat.context", {
        unit: "{token}",
        description: "Tokens in a chat's context after its last model call",
      })
      .addCallback((r) => {
        if (!o.url()) return; // nothing goes out: don't read the table
        for (const c of usage.contexts({ since: now() - RECENT_MS, limit: MAX_CHAT_SERIES, withWorkers: true }))
          r.observe(c.tokens, { ...a, chat: c.chatId, engine: c.engine, model: c.model });
      });
    meter
      .createObservableGauge("krewbot.chat.compact_at", {
        unit: "{token}",
        description: "Where a chat's engine compacts its context",
      })
      .addCallback((r) => {
        if (!o.url()) return;
        for (const c of usage.contexts({ since: now() - RECENT_MS, limit: MAX_CHAT_SERIES, withWorkers: true }))
          r.observe(c.compactAt ?? COMPACT_AT, { ...a, chat: c.chatId, engine: c.engine, model: c.model });
      });
    usage.listen({
      generation: (engine, model, t, source) => {
        for (const [kind, n] of [
          ["input", t.input],
          ["output", t.output],
          ["cache_read", t.cacheRead],
          ["cache_write", t.cacheWrite],
        ] as const)
          if (n > 0) tokens.add(n, { ...a, engine, model, kind, ...(source ? { source } : {}) });
      },
      compacted: (_chat, engine, tokensBefore) => {
        compactions.add(1, { ...a, engine });
        if (tokensBefore > 0) before.record(tokensBefore, { ...a, engine });
      },
      turn: (engine, result, seconds, source) => {
        const by = { ...a, engine, result, ...(source ? { source } : {}) };
        turns.add(1, by);
        duration.record(seconds, by);
      },
    });
  }

  /**
   * One onboarding step: a sign-in (`sign_in`, by provider: started, done, failed), setup's model check (`setup`), a
   * macOS permission card (`permission`, by kind: asked, granted). Names and results only.
   */
  onboarding(step: "sign_in" | "setup" | "permission", result: string, what?: string): void {
    this.funnel.add(1, { ...this.attrs, step, result, ...(what ? { what } : {}) });
  }

  /** Pushes what's left, waiting at most LAST_PUSH_MS. */
  async shutdown(): Promise<void> {
    this.pusher.stopping();
    await Promise.race([this.provider.shutdown(), Bun.sleep(LAST_PUSH_MS)]);
  }

  /** Tests: push what's recorded now. */
  flush(): Promise<void> {
    return this.provider.forceFlush();
  }
}

/** Posts each batch to the configured endpoint; drops it while there is none. */
class Pusher implements PushMetricExporter {
  /** Whether the last push failed: a failure is logged when it starts, and when it ends. */
  private failing = false;
  private timeoutMs = 15_000;

  constructor(private readonly o: MetricsOptions) {}

  stopping() {
    this.timeoutMs = LAST_PUSH_MS;
  }

  /**
   * Gauges report only what was observed this time (a chat no longer recent drops out); counters and histograms
   * are cumulative, as Prometheus's OTLP receiver wants.
   */
  selectAggregationTemporality(type: InstrumentType): AggregationTemporality {
    return type === InstrumentType.OBSERVABLE_GAUGE ? AggregationTemporality.DELTA : AggregationTemporality.CUMULATIVE;
  }

  export(metrics: ResourceMetrics, done: (r: ExportResult) => void): void {
    void this.send(metrics).then(
      () => {
        if (this.failing) log.info("metrics push works again");
        this.failing = false;
        done({ code: ExportResultCode.SUCCESS });
      },
      (error: Error) => {
        if (!this.failing) log.warn("metrics push failed; retrying every minute", { error: String(error) });
        this.failing = true;
        done({ code: ExportResultCode.FAILED, error });
      },
    );
  }

  private async send(metrics: ResourceMetrics) {
    const url = this.o.url();
    if (!url) return;
    const body = ProtobufMetricsSerializer.serializeRequest(metrics);
    if (!body) return;
    const token = await this.o.token();
    const res = await (this.o.fetch ?? fetch)(url, {
      method: "POST",
      headers: { "content-type": "application/x-protobuf", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: new Blob([body as Uint8Array<ArrayBuffer>]),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  }

  forceFlush(): Promise<void> {
    return Promise.resolve();
  }

  shutdown(): Promise<void> {
    return Promise.resolve();
  }
}
