// A minimal Chrome DevTools Protocol client (design §14), in the spirit of browser-harness: one WebSocket
// (or, for KrewBot's own Chromium on Linux, a pipe) to the browser, flattened sessions for the tabs we attach to, and nothing else. New tabs are caught
// only to guard the popups the assistant's pages open (tab.ts); any other tab is let go at once, never
// read or changed, so a user's own Chrome stays untouched apart from the assistant's windows.
import { readFileSync } from "node:fs";
import type { Readable, Writable } from "node:stream";
import { logger } from "../core/log.ts";

const log = logger("cdp");

type Params = Record<string, unknown>;
type Listener = (params: any, sessionId?: string) => void;

/**
 * How long a call may go unanswered. Chrome answers in milliseconds; a page blocked on something (a
 * dialog nobody answered, a hung renderer) would otherwise hold the agent's turn forever.
 */
export const CALL_TIMEOUT_MS = 60_000;

/** The other end of a reconnecting connection is gone for good (no use trying again). */
export class GoneError extends Error {}

export class CdpError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
  ) {
    super(`${method}: ${message}`);
  }
}

/** One connection to a browser's DevTools endpoint: a WebSocket, or the pipe of a browser started here. */
export class Cdp {
  private next = 0;
  private pending = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: Error) => void; method: string; timer: ReturnType<typeof setTimeout> }
  >();
  private listeners = new Map<string, Set<Listener>>();
  private closedHandlers = new Set<() => void>();
  private taps = new Set<(method: string, params: unknown, sessionId?: string) => void>();
  closed = false;

  /** Why the connection ended, for the calls it fails (default: it closed). */
  private closedReason = "the browser connection closed";
  /** Each call as it's sent (the browser machine's activity). */
  onSend?: (method: string) => void;

  private constructor(private readonly out: { send(text: string): void; close(): void }) {}

  /**
   * A connection that outlives its WebSocket (the browser machine, design §14): when the socket closes under it, a
   * new one is opened (`open`), and calls made meanwhile wait for it; in-flight calls stay pending, since the other
   * end keeps their answers. Only when no socket could be opened for `graceMs` (or `open` says the other end is gone
   * for good, `GoneError`) does the connection count as closed. `park()` closes the socket on purpose (the machine is
   * about to be suspended): the next call opens a new one.
   */
  static reconnecting(
    open: () => Promise<WebSocket>,
    o: { graceMs?: number; retryMs?: number; closedReason?: string } = {},
  ): Cdp & { park(): void } {
    let ws: WebSocket | undefined;
    let queue: string[] = [];
    let opening: Promise<void> | undefined;
    let parked = false;
    let ended = false;
    const grace = o.graceMs ?? 30_000;
    const flush = () => {
      for (const t of queue) ws!.send(t);
      queue = [];
    };
    const connect = (): Promise<void> =>
      (opening ??= (async () => {
        const deadline = Date.now() + grace;
        while (!ended) {
          try {
            const sock = await open();
            if (ended) return void sock.close();
            ws = sock;
            parked = false;
            sock.onmessage = (e) => cdp.receive(String(e.data));
            sock.onclose = () => {
              if (ws !== sock) return;
              ws = undefined;
              if (!parked && !ended) void connect();
            };
            sock.onerror = () => {};
            flush();
            return;
          } catch (err) {
            const lastError = err instanceof Error ? err.message : String(err);
            if (err instanceof GoneError || Date.now() >= deadline) {
              cdp.shutdown(o.closedReason ? `${o.closedReason} (${lastError})` : undefined);
              return;
            }
            await Bun.sleep(Math.min(o.retryMs ?? 1000, Math.max(0, deadline - Date.now())));
          }
        }
      })().finally(() => (opening = undefined)));
    const cdp = new Cdp({
      send: (text) => {
        if (ws && ws.readyState === WebSocket.OPEN) return ws.send(text);
        queue.push(text);
        void connect();
      },
      close: () => {
        ended = true;
        const s = ws;
        ws = undefined;
        s?.close();
      },
    }) as Cdp & { park(): void };
    cdp.park = () => {
      parked = true;
      const s = ws;
      ws = undefined;
      s?.close();
    };
    return cdp;
  }

  private static overWebSocket(ws: WebSocket): Cdp {
    const cdp = new Cdp(ws);
    ws.onmessage = (e) => cdp.receive(String(e.data));
    ws.onclose = () => cdp.shutdown();
    ws.onerror = () => cdp.shutdown();
    return cdp;
  }

  /**
   * A browser started with --remote-debugging-pipe: commands go in on its fd 3, answers and events come out on
   * its fd 4, each message a JSON text ended by a NUL. No port, so nothing else on the machine can reach it.
   */
  static overPipe(toBrowser: Writable, fromBrowser: Readable): Cdp {
    const cdp = new Cdp({ send: (text) => void toBrowser.write(`${text}\0`), close: () => toBrowser.end() });
    let partial = "";
    fromBrowser.setEncoding("utf8");
    fromBrowser.on("data", (chunk: string) => {
      const parts = chunk.split("\0");
      partial += parts[0];
      for (const part of parts.slice(1)) {
        cdp.receive(partial);
        partial = part;
      }
    });
    fromBrowser.on("close", () => cdp.shutdown());
    fromBrowser.on("error", () => cdp.shutdown());
    toBrowser.on("error", () => cdp.shutdown());
    return cdp;
  }

  /**
   * Connects to a ws://…/devtools/browser/… endpoint. On a user's own Chrome, the WebSocket opens only
   * once they click Allow; `timeoutMs` bounds that wait.
   */
  static connect(url: string, timeoutMs = 60_000): Promise<Cdp> {
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url);
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("timeout"));
      }, timeoutMs);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(Cdp.overWebSocket(ws));
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("refused"));
      };
      ws.onclose = () => {
        clearTimeout(timer);
        reject(new Error("refused"));
      };
    });
  }

  send<T = any>(method: string, params: Params = {}, sessionId?: string): Promise<T> {
    if (this.closed) return Promise.reject(new CdpError(method, -1, this.closedReason));
    const id = ++this.next;
    this.onSend?.(method);
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new CdpError(method, -2, `the browser didn't answer within ${CALL_TIMEOUT_MS / 1000} s`));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, method, timer });
      this.out.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }

  /** Listens for an event; with `sessionId`, only that session's. Returns a function that stops. */
  on(event: string, fn: Listener, sessionId?: string): () => void {
    const key = sessionId ? `${sessionId}:${event}` : event;
    let set = this.listeners.get(key);
    if (!set) this.listeners.set(key, (set = new Set()));
    set.add(fn);
    return () => void set!.delete(fn);
  }

  /** Every event, whatever its session (the browser-harness gate forwards its own sessions' events). */
  tap(fn: (method: string, params: unknown, sessionId?: string) => void): () => void {
    this.taps.add(fn);
    return () => void this.taps.delete(fn);
  }

  onClose(fn: () => void): () => void {
    this.closedHandlers.add(fn);
    return () => void this.closedHandlers.delete(fn);
  }

  close(): void {
    this.out.close();
    this.shutdown();
  }

  private receive(text: string) {
    let m: {
      id?: number;
      result?: unknown;
      error?: { code: number; message: string };
      method?: string;
      params?: unknown;
      sessionId?: string;
    };
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (m.id !== undefined) {
      const p = this.pending.get(m.id);
      if (!p) return;
      this.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new CdpError(p.method, m.error.code, m.error.message));
      else p.resolve(m.result ?? {});
      return;
    }
    if (!m.method) return;
    for (const fn of this.taps) fn(m.method, m.params, m.sessionId);
    for (const key of m.sessionId ? [`${m.sessionId}:${m.method}`, m.method] : [m.method]) {
      for (const fn of this.listeners.get(key) ?? []) {
        try {
          fn(m.params, m.sessionId);
        } catch (err) {
          log.warn("event handler failed", { event: m.method, error: String(err) });
        }
      }
    }
  }

  /** Ends the connection with this reason for the calls it fails, and for later ones. */
  end(reason: string): void {
    this.closedReason = reason;
    this.close();
  }

  private shutdown(reason?: string) {
    if (this.closed) return;
    this.closed = true;
    if (reason) this.closedReason = reason;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new CdpError(p.method, -1, this.closedReason));
    }
    this.pending.clear();
    for (const fn of this.closedHandlers) fn();
  }
}

/** The DevTools endpoint a running Chrome advertises in its user-data folder (DevToolsActivePort). */
export function endpointFrom(file: string): string | undefined {
  try {
    const [port, path] = readFileSync(file, "utf8").trim().split("\n");
    if (!Number(port) || !path) return undefined;
    return `ws://127.0.0.1:${Number(port)}${path}`;
  } catch {
    return undefined;
  }
}
