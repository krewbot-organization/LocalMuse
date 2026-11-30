// A small KrewBot protocol client: used by the CLI and by the end-to-end tests. It speaks exactly the
// protocol the Swift apps speak, so tests exercise the real wire format.
import { Value } from "@sinclair/typebox/value";
import type { TSchema } from "@sinclair/typebox";
import { EventEnvelope } from "../protocol/events.ts";
import { Methods, type MethodName, type ParamsOf, type Results } from "../protocol/methods.ts";
import { decodePairingLink, type PairRequest, type PairResponse, type PublicJwk } from "../protocol/http.ts";
import type { Platform } from "../protocol/models.ts";

export class RpcCallError extends Error {
  constructor(
    readonly code: number,
    message: string,
    readonly data?: unknown,
  ) {
    super(message);
  }
}

export interface ConnectOptions {
  /** Accept the server's self-signed certificate (the Swift apps pin its fingerprint instead). */
  insecureTls?: boolean;
  /**
   * Check every result and event against the protocol schemas. A result that breaks the contract fails
   * its call; every violation is also kept in `contractViolations`. The tests turn this on.
   */
  checkContract?: boolean;
}

export class LocalMuseClient {
  readonly events: EventEnvelope[] = [];
  lastSeq = 0;
  closeCode: number | undefined;
  /** The server said it's going to sleep (a hosted machine about to be suspended) before closing. */
  sleeping = false;
  private nextId = 1;
  readonly contractViolations: string[] = [];
  private pending = new Map<number, { method: MethodName; resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private listeners = new Set<(e: EventEnvelope) => void>();
  /** Pending waitFor timers: a closed client's waits end quietly, never "timed out" later. */
  private waits = new Set<ReturnType<typeof setTimeout>>();

  private constructor(
    private readonly ws: WebSocket,
    private readonly checkContract: boolean,
  ) {
    ws.addEventListener("message", (ev) => this.onFrame(String(ev.data)));
    ws.addEventListener("close", (ev) => {
      this.closeCode = ev.code;
      for (const p of this.pending.values()) p.reject(new Error(`Connection closed (${ev.code})`));
      this.pending.clear();
    });
  }

  /** A client on a connection that's already open and acts like a WebSocket (a WebRTC data channel). */
  static over(socket: WebSocket, opts: ConnectOptions = {}): LocalMuseClient {
    return new LocalMuseClient(socket, !!opts.checkContract);
  }

  static async connect(baseUrl: string, token: string, opts: ConnectOptions = {}): Promise<LocalMuseClient> {
    const url = baseUrl.replace(/^http/, "ws").replace(/\/$/, "") + "/ws";
    const ws = new WebSocket(url, {
      headers: { Authorization: `Bearer ${token}` },
      ...(opts.insecureTls ? { tls: { rejectUnauthorized: false } } : {}),
    } as unknown as string[]);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => resolve(), { once: true });
      ws.addEventListener("error", () => reject(new Error(`Could not connect to ${url}`)), { once: true });
      ws.addEventListener("close", (ev) => reject(new Error(`Connection refused (${ev.code} ${ev.reason})`)), { once: true });
    });
    return new LocalMuseClient(ws, !!opts.checkContract);
  }

  call<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<Results[M]> {
    const id = this.nextId++;
    // A closed connection never answers: fail now instead of waiting forever.
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`Connection closed (${this.closeCode ?? "not open"})`));
    return new Promise((resolve, reject) => {
      this.pending.set(id, { method, resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
  }

  /** Catch up on events missed while disconnected (design §3). */
  async sync(): Promise<{ resync: boolean }> {
    const r = await this.call("sync.since", { seq: this.lastSeq });
    for (const e of r.events) this.accept(e);
    if (r.resync) this.lastSeq = r.seq;
    return { resync: r.resync };
  }

  onEvent(l: (e: EventEnvelope) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** Wait for an event matching `pred` (including ones already received). */
  waitFor<T extends EventEnvelope>(pred: (e: EventEnvelope) => e is T, timeoutMs?: number): Promise<T>;
  waitFor(pred: (e: EventEnvelope) => boolean, timeoutMs?: number): Promise<EventEnvelope>;
  waitFor(pred: (e: EventEnvelope) => boolean, timeoutMs = 30_000): Promise<EventEnvelope> {
    const seen = this.events.find(pred);
    if (seen) return Promise.resolve(seen);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waits.delete(timer);
        off();
        reject(new Error("Timed out waiting for event"));
      }, timeoutMs);
      this.waits.add(timer);
      const off = this.onEvent((e) => {
        if (pred(e)) {
          clearTimeout(timer);
          this.waits.delete(timer);
          off();
          resolve(e);
        }
      });
    });
  }

  close(): void {
    for (const timer of this.waits) clearTimeout(timer);
    this.waits.clear();
    this.ws.close();
  }

  private onFrame(raw: string) {
    const msg = JSON.parse(raw);
    if (msg.t === "sleeping") {
      this.sleeping = true;
      return;
    }
    if (msg.method === "event") {
      this.violates(EventEnvelope, msg.params, `event ${msg.params?.type}`);
      this.accept(msg.params);
      return;
    }
    const p = this.pending.get(msg.id);
    if (!p) return;
    this.pending.delete(msg.id);
    if (msg.error) return p.reject(new RpcCallError(msg.error.code, msg.error.message, msg.error.data));
    const broken = this.violates(Methods[p.method].result, msg.result, `${p.method} result`);
    if (broken) p.reject(new Error(broken));
    else p.resolve(msg.result);
  }

  /** The contract violation, if checking is on and `value` doesn't match `schema`. */
  private violates(schema: TSchema, value: unknown, what: string): string | undefined {
    if (!this.checkContract || Value.Check(schema, value)) return undefined;
    const errors = [...Value.Errors(schema, value)].slice(0, 3).map((e) => `${e.path || "/"} ${e.message}`);
    const v = `${what} breaks the protocol: ${errors.join("; ")} in ${JSON.stringify(value).slice(0, 300)}`;
    this.contractViolations.push(v);
    return v;
  }

  private accept(e: EventEnvelope) {
    if ("seq" in e) {
      if (e.seq <= this.lastSeq) return; // duplicate from catch-up overlapping live events
      this.lastSeq = e.seq;
    }
    this.events.push(e);
    for (const l of this.listeners) l(e);
  }
}

/** Exchange a pairing code for a device token (`POST /pair`). */
export async function pairDevice(
  baseUrl: string,
  code: string,
  name: string,
  platform: Platform,
  /**
   * `deviceKey`: the device's relay key, to get the relay route too (when the server has one), with `proof`
   * (an lm-proof by that key, nonce "pair:" + sha256hex(code)).
   */
  opts: ConnectOptions & { deviceKey?: PublicJwk; proof?: string } = {},
): Promise<PairResponse> {
  const res = await fetch(`${baseUrl.replace(/^ws/, "http")}/pair`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code,
      name,
      platform,
      ...(opts.deviceKey ? { deviceKey: opts.deviceKey } : {}),
      ...(opts.proof ? { proof: opts.proof } : {}),
    } satisfies PairRequest),
    ...(opts.insecureTls ? { tls: { rejectUnauthorized: false } } : {}),
  } as RequestInit);
  const body = (await res.json()) as PairResponse & { error?: string };
  if (!res.ok) throw new Error(body.error ?? `Pairing failed (${res.status})`);
  return body;
}

export { decodePairingLink };
