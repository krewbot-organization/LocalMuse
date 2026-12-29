// Conversation telemetry (design §21, decisions of 2026-11-14): what users ask and how the assistant answers,
// sent to the KrewBot team's Langfuse project so it can be improved. Off unless the user turns it on (Settings,
// `telemetry.shareConversations`).
//
// The path: Langfuse's span processor (batching) → TraceUploader here, which redacts (secrets and personal data,
// design §21 "Redaction"), signs the upload with
// this assistant's identity key (lm-trace) and posts it to the telemetry ingestor (KrewBot's own service, apart
// from the relay so a problem there only stops telemetry). The ingestor holds the Langfuse keys and stamps the
// sender (the aid becomes Langfuse's user ID): an install never carries a key that could read anyone's traces.
import { context, ROOT_CONTEXT, type AttributeValue } from "@opentelemetry/api";
import { AsyncLocalStorageContextManager } from "@opentelemetry/context-async-hooks";
import { ExportResultCode, type ExportResult } from "@opentelemetry/core";
import { JsonTraceSerializer } from "@opentelemetry/otlp-transformer";
import { BasicTracerProvider, SimpleSpanProcessor, type ReadableSpan, type SpanExporter } from "@opentelemetry/sdk-trace-base";
import { LangfuseSpanProcessor } from "@langfuse/otel";
import { setLangfuseTracerProvider } from "@langfuse/tracing";
import { logger } from "../core/log.ts";
import { base64url, sign, type Identity } from "../relay/signed.ts";
import { jsonStrings, maskJson, maskSecrets } from "./mask.ts";

const log = logger("telemetry");

export interface TelemetryOptions {
  identity: Identity;
  /** The telemetry ingestor (https://…), or undefined (settings.json telemetry.url ""): then nothing is sent. */
  url: () => string | undefined;
  /** settings.json's telemetry.shareConversations (default off). Read at every export. */
  enabled: () => boolean;
  /** This server's version, as Langfuse's release. */
  release: string;
  /** Langfuse's environment: "production" for a built server, "development" from source (tests too). */
  environment: string;
  /**
   * The assistant's lm-attest while it holds a good one (design §21): sent as LM-Attest, so the ingestor counts
   * this upload as from an admitted assistant; without it the upload goes as unverified.
   */
  attest?: () => string | undefined;
  /** The names of people the assistant knows (the user, friends): masked in every upload and printed log line. */
  names?: () => Iterable<string>;
  /** What finds the other names in an upload's text, where this server has one (design §21, "Redaction"). */
  finder?: () => NameFinder | undefined;
  /** A chat turn is running: names aren't looked for then (the upload waits), so the assistant never slows down. */
  busy?: () => boolean;
  /** Tests: how uploads are sent. */
  fetch?: typeof fetch;
  /** Tests: send each span at once instead of in batches. */
  immediate?: boolean;
  /** Tests: how soon spans that waited for redaction are tried again (default 30 s). */
  retryMs?: number;
}

/**
 * The names in these texts (people, places, organisations), or undefined when it can't look now (too little free
 * memory, the Mac app busy): the upload then waits, and is never sent with only the patterns masked.
 */
export type NameFinder = (texts: string[]) => Promise<string[] | undefined>;

/** The secret values to mask that the vault used this run, at most this many (the newest kept). */
const MAX_KNOWN = 500;

export class Telemetry {
  private provider?: BasicTracerProvider;
  private readonly known = new Set<string>();

  constructor(private readonly o: TelemetryOptions) {}

  /** Starts the tracer Langfuse's tracing functions use (an isolated provider: nothing else of ours traces). */
  start(): void {
    if (this.provider) return;
    // Trace context follows async work (a turn's tools and generations nest under its observation).
    context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
    const exporter = new TraceUploader({ ...this.o, redact: (v) => this.redact(v) });
    this.provider = new BasicTracerProvider({
      spanProcessors: [
        new LangfuseSpanProcessor({
          exporter,
          release: this.o.release,
          environment: this.o.environment,
          // Media would go straight to Langfuse with keys this install doesn't have, and isn't wanted.
          mediaUploadEnabled: false,
          exportMode: this.o.immediate ? "immediate" : "batched",
        }),
      ],
    });
    setLangfuseTracerProvider(this.provider);
  }

  get enabled(): boolean {
    return this.o.enabled();
  }

  /** A printed log line masked like an upload, the vault's values included (settings.json `logs.mask`). */
  mask(text: string): string {
    return maskSecrets(text, this.known, this.o.names?.() ?? []);
  }

  /** Secret values a command used (the vault's): masked in every later upload. */
  addSecrets(values: string[]): void {
    for (const v of values) {
      this.known.delete(v);
      this.known.add(v);
    }
    while (this.known.size > MAX_KNOWN) this.known.delete(this.known.values().next().value!);
  }

  /**
   * One bug report the user chose to send (design §21): a trace of its own tagged `bug-report`, sent now and
   * whatever `shareConversations` says (the user said yes to this one). `input(drop)` gives the report with `drop`
   * of its oldest parts left out (undefined: nothing left to leave out); the first that fits the upload after
   * masking is sent. Returns its trace id; throws when there's no ingestor or the upload fails, so the card can
   * say so and offer Send again.
   */
  async report(r: BugReportUpload): Promise<string> {
    const url = this.o.url();
    if (!url) throw new Error("This server doesn't send anything to the KrewBot team (telemetry is off in settings.json).");
    const { body, traceId, attest, uploader } = await this.fit(r);
    await uploader.postNow(url, body, attest);
    return traceId;
  }

  /** What `report` would send now, masked and fitted the same way: the card's "See what's sent". */
  async preview(r: BugReportUpload): Promise<unknown> {
    return this.redactNow((await this.fit(r)).input);
  }

  /**
   * A JSON upload redacted in place (design §21, "Redaction"): secrets, shapes and the known names, then the names
   * the finder sees in what's left. Undefined when the finder can't look now: then it isn't sent.
   */
  async redact<T>(value: T): Promise<T | undefined> {
    const masked = maskJson(value, this.known, this.o.names?.() ?? [], true);
    const finder = this.o.finder?.();
    if (!finder) return masked;
    if (this.o.busy?.()) return undefined;
    const found = await finder(jsonStrings(masked)).catch((err: unknown) => {
      log.debug("finding names failed", { error: String(err) });
      return undefined;
    });
    return (
      found &&
      maskJson(
        masked,
        [],
        found.filter((n) => !n.includes("[")),
      )
    );
  }

  /** A bug report redacted now (the user is waiting): when names can't be looked for, it says to try again. */
  private async redactNow<T>(value: T): Promise<T> {
    const r = await this.redact(value);
    if (r === undefined) throw new Error("KrewBot is busy right now and can't prepare the report. Try again in a minute.");
    return r;
  }

  /** The report with as few parts left out as fits one upload once masked. */
  private async fit(r: BugReportUpload) {
    const attest = this.o.attest?.();
    const uploader = new TraceUploader({ ...this.o, redact: (v) => this.redactNow(v) });
    for (let drop = 0; ; drop++) {
      const input = r.input(drop);
      if (input === undefined) throw new Error("The report is too large to send.");
      const spans: ReadableSpan[] = [];
      const collect: SpanExporter = {
        export: (s, done) => (spans.push(...s), done({ code: ExportResultCode.SUCCESS })),
        shutdown: async () => {},
      };
      const provider = new BasicTracerProvider({ spanProcessors: [new SimpleSpanProcessor(collect)] });
      const attributes: Record<string, AttributeValue> = {
        "langfuse.trace.name": r.name,
        "langfuse.trace.tags": ["bug-report"],
        // The report itself, as the root observation's input: since Langfuse v4 a trace's input is its root
        // observation's, and langfuse.trace.input is kept only for old evaluators. With that attribute every
        // report reached the team with an empty input (2026-11-26).
        "langfuse.observation.input": JSON.stringify(input),
        "langfuse.release": this.o.release,
        "langfuse.environment": this.o.environment,
      };
      for (const [k, v] of Object.entries(r.metadata)) attributes[`langfuse.trace.metadata.${k}`] = v;
      const span = provider.getTracer("krewbot-bug-report").startSpan(r.name, { attributes }, ROOT_CONTEXT);
      const traceId = span.spanContext().traceId;
      // So the team finds the report by the reference the person quotes.
      span.setAttribute("langfuse.trace.metadata.reference", r.reference(traceId));
      span.end();
      await provider.shutdown();
      const body = await uploader.encode(spans, attest);
      if (body) return { body, traceId, attest, uploader, input };
    }
  }

  async flush(): Promise<void> {
    await this.provider?.forceFlush().catch(() => {});
  }

  async shutdown(): Promise<void> {
    setLangfuseTracerProvider(null);
    await this.provider?.shutdown().catch(() => {});
    this.provider = undefined;
  }
}

/** A bug report to upload: `input(drop)` is the report with `drop` of its oldest parts left out (undefined: none left). */
export interface BugReportUpload {
  name: string;
  input: (drop: number) => unknown;
  metadata: Record<string, string>;
  reference: (traceId: string) => string;
}

/** Statuses the ingestor won't take another time (bad signature, blocked, too big): dropped, not retried. */
const FINAL = new Set([400, 401, 403, 413, 415]);

/** The most the ingestor takes in one upload (the ingestor's own limit)… */
export const MAX_UPLOAD_BYTES = 256 * 1024;
/** An upload that takes longer has failed (a bug report's Send then says so). */
const POST_TIMEOUT_MS = 30_000;
/** …and without an lm-attest (MAX_UNVERIFIED_TRACE_BYTES). Larger batches are split to fit. */
export const MAX_UNVERIFIED_UPLOAD_BYTES = 64 * 1024;

/** OTLP/JSON spans, masked and signed, to the telemetry ingestor's /v1/traces. */
/** Spans waiting for their names to be looked for (low memory), at most this many: the oldest are dropped, unsent. */
const MAX_WAITING = 500;

export class TraceUploader implements SpanExporter {
  private warned = false;
  private waiting: ReadableSpan[] = [];
  private retry?: ReturnType<typeof setTimeout>;

  constructor(private readonly o: TelemetryOptions & { redact: (value: unknown) => Promise<unknown> }) {}

  export(spans: ReadableSpan[], done: (r: ExportResult) => void): void {
    this.send(spans).then(done, (err) => {
      log.debug("trace upload failed", { error: String(err) });
      done({ code: ExportResultCode.FAILED });
    });
  }

  private async send(spans: ReadableSpan[]): Promise<ExportResult> {
    const ok: ExportResult = { code: ExportResultCode.SUCCESS };
    // Turned off, or no ingestor: the spans (and any waiting) are dropped here, never sent.
    if (!this.o.enabled() || !this.o.url()) this.waiting = [];
    if (!spans.length && !this.waiting.length) return ok;
    const url = this.o.url();
    if (!url || !this.o.enabled()) return ok;
    // Spans that waited go first, with this batch (the next round: design §21, "Redaction").
    const all = [...this.waiting, ...spans];
    this.waiting = [];
    return this.upload(url, all, this.o.attest?.());
  }

  /**
   * One upload, or, when the batch is over the ingestor's limit (smaller without an lm-attest), its halves in turn
   * (item 10 of the review of 2026-11-16). A single span still over it is dropped. Failed if any part failed.
   */
  private async upload(url: string, spans: ReadableSpan[], attest: string | undefined): Promise<ExportResult> {
    const ok: ExportResult = { code: ExportResultCode.SUCCESS };
    const raw = JsonTraceSerializer.serializeRequest(spans);
    if (!raw) return ok;
    const request = await this.o.redact(JSON.parse(new TextDecoder().decode(raw)) as unknown);
    if (request === undefined) {
      this.waiting = [...this.waiting, ...spans].slice(-MAX_WAITING);
      // Tried again on its own, not only with the next batch: a turn's spans end while it's still running.
      this.retry ??= setTimeout(() => {
        this.retry = undefined;
        this.send([]).catch(() => {});
      }, this.o.retryMs ?? 30_000);
      this.retry.unref?.();
      return ok;
    }
    const body = new TextEncoder().encode(JSON.stringify(request));
    if (body.byteLength > (attest ? MAX_UPLOAD_BYTES : MAX_UNVERIFIED_UPLOAD_BYTES)) {
      if (spans.length === 1) {
        log.debug("a span too large to upload was dropped", { bytes: body.byteLength });
        return ok;
      }
      const half = Math.ceil(spans.length / 2);
      const first = await this.upload(url, spans.slice(0, half), attest);
      const second = await this.upload(url, spans.slice(half), attest);
      return first.code === ExportResultCode.SUCCESS ? second : first;
    }
    const res = await this.post(url, body, attest);
    if (res.ok) return ok;
    if (FINAL.has(res.status)) {
      // Once per run: the relay keeps refusing for the same reason, and a log line per batch is noise.
      if (!this.warned) log.warn("the telemetry ingestor refused traces", { status: res.status, body: (await res.text()).slice(0, 200) });
      this.warned = true;
      return ok;
    }
    return { code: ExportResultCode.FAILED, error: new Error(`the ingestor answered ${res.status}`) };
  }

  /** These spans as one redacted upload, or undefined when that's too large. */
  async encode(spans: ReadableSpan[], attest: string | undefined): Promise<Uint8Array<ArrayBuffer> | undefined> {
    const raw = JsonTraceSerializer.serializeRequest(spans);
    if (!raw) throw new Error("Nothing to send.");
    const body = new TextEncoder().encode(JSON.stringify(await this.o.redact(JSON.parse(new TextDecoder().decode(raw)) as unknown)));
    return body.byteLength > (attest ? MAX_UPLOAD_BYTES : MAX_UNVERIFIED_UPLOAD_BYTES) ? undefined : body;
  }

  /** Posts an encoded upload now, whatever the sharing setting (a bug report: the user waits on it); throws on failure. */
  async postNow(url: string, body: Uint8Array<ArrayBuffer>, attest: string | undefined): Promise<void> {
    const res = await this.post(url, body, attest).catch(() => {
      throw new Error("Couldn't reach the KrewBot team's server. Check the connection and try again.");
    });
    if (!res.ok) throw new Error(`The KrewBot team's server answered ${res.status}. Try again later.`);
  }

  private async post(url: string, body: Uint8Array<ArrayBuffer>, attest: string | undefined): Promise<Response> {
    const bh = base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", body)));
    const proof = await sign("lm-trace", { aid: this.o.identity.id, iat: Math.floor(Date.now() / 1000), bh }, this.o.identity);
    return (this.o.fetch ?? fetch)(`${url.replace(/\/+$/, "")}/v1/traces?aid=${this.o.identity.id}`, {
      method: "POST",
      headers: { "content-type": "application/json", "lm-trace": proof, ...(attest ? { "lm-attest": attest } : {}) },
      body,
      signal: AbortSignal.timeout(POST_TIMEOUT_MS),
    });
  }

  async shutdown(): Promise<void> {
    clearTimeout(this.retry);
  }
  async forceFlush(): Promise<void> {}
}
