import { TypeCompiler, type TypeCheck } from "@sinclair/typebox/compiler";
import type { TSchema } from "@sinclair/typebox";
import { isNetworkFailure, NETWORK_FAILURE_MESSAGE, RpcError } from "../core/errors.ts";
import { logger } from "../core/log.ts";
import { ErrorCodes, Methods, type MethodName, type ParamsOf, type Results } from "../protocol/methods.ts";
import type { EventEnvelope } from "../protocol/events.ts";
import type { Device } from "../protocol/models.ts";
import type { VideoTrack } from "../relay/video-track.ts";

const log = logger("rpc");

export interface RpcContext {
  device: Device;
  /** Sends an event to this connection only (e.g. browser frames it's watching). */
  notify?: (event: EventEnvelope) => void;
  /** Runs when this connection closes. */
  onClose?: (fn: () => void) => void;
  /** Identifies this connection. */
  connectionId?: string;
  /** This connection's send queue is backed up (live data like browser frames should skip a beat). */
  backedUp?: () => boolean;
  /** This connection's live video track (a relay session that offered one): the browser goes on it as video. */
  video?: VideoTrack;
}

export type Handler<M extends MethodName> = (params: ParamsOf<M>, ctx: RpcContext) => Promise<Results[M]> | Results[M];

type JsonRpcRequest = { jsonrpc: "2.0"; id?: string | number | null; method: string; params?: unknown };

/** JSON-RPC 2.0 dispatch with TypeBox validation of every request's params (design §3). */
export class RpcRouter {
  private handlers = new Map<string, Handler<any>>();
  private validators = new Map<string, TypeCheck<TSchema>>();
  private observers: ((method: MethodName, params: unknown, ctx: RpcContext) => void)[] = [];
  private guards: ((method: MethodName) => void)[] = [];

  constructor() {
    for (const [name, def] of Object.entries(Methods)) this.validators.set(name, TypeCompiler.Compile(def.params));
  }

  on<M extends MethodName>(method: M, handler: Handler<M>): this {
    this.handlers.set(method, handler);
    return this;
  }

  /** Told of every valid request before its handler runs (the wake clock's user actions). Never fails a call. */
  observe(fn: (method: MethodName, params: unknown, ctx: RpcContext) => void): this {
    this.observers.push(fn);
    return this;
  }

  /** Runs before every valid request's handler; throwing (an RpcError) refuses it (an alpha feature that's off). */
  guard(fn: (method: MethodName) => void): this {
    this.guards.push(fn);
    return this;
  }

  /** Every method in the protocol must have a handler; called at startup. */
  assertComplete(): void {
    const missing = Object.keys(Methods).filter((m) => !this.handlers.has(m));
    if (missing.length) throw new Error(`RPC methods without handlers: ${missing.join(", ")}`);
  }

  /** Handle one incoming frame. Returns the response frame, or undefined for notifications. */
  async dispatch(raw: string, ctx: RpcContext): Promise<string | undefined> {
    let req: JsonRpcRequest;
    try {
      req = JSON.parse(raw);
    } catch {
      return frame(null, undefined, { code: ErrorCodes.ParseError, message: "Parse error" });
    }
    const id = req?.id ?? null;
    if (req?.jsonrpc !== "2.0" || typeof req.method !== "string") {
      return frame(id, undefined, { code: ErrorCodes.InvalidRequest, message: "Invalid request" });
    }
    const handler = this.handlers.get(req.method);
    const check = this.validators.get(req.method);
    if (!handler || !check) return frame(id, undefined, { code: ErrorCodes.MethodNotFound, message: `Unknown method ${req.method}` });
    const params = req.params ?? {};
    if (!check.Check(params)) {
      const first = [...check.Errors(params)][0];
      return frame(id, undefined, {
        code: ErrorCodes.InvalidParams,
        message: `Invalid params${first ? `: ${first.path || "/"} ${first.message}` : ""}`,
      });
    }
    for (const fn of this.observers) {
      try {
        fn(req.method as MethodName, params, ctx);
      } catch (err) {
        log.warn("an observer failed", { method: req.method, error: String(err) });
      }
    }
    try {
      for (const g of this.guards) g(req.method as MethodName);
      const result = await handler(params, ctx);
      return req.id === undefined ? undefined : frame(id, result);
    } catch (err) {
      if (err instanceof RpcError) return frame(id, undefined, { code: err.code, message: err.message, data: err.data });
      log.error("handler failed", { method: req.method, error: String(err), stack: (err as Error)?.stack });
      // A dropped connection reads as one to the person, never as the socket's own words (Bun's ECONNRESET text).
      const message = isNetworkFailure(err) ? NETWORK_FAILURE_MESSAGE : err instanceof Error ? err.message : "Internal error";
      return frame(id, undefined, { code: ErrorCodes.Internal, message });
    }
  }
}

function frame(id: unknown, result?: unknown, error?: { code: number; message: string; data?: unknown }): string {
  return JSON.stringify(error ? { jsonrpc: "2.0", id, error } : { jsonrpc: "2.0", id, result });
}

export function notification(method: string, params: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", method, params });
}
