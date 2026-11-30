// A minimal Chrome DevTools Protocol client (design §14), in the spirit of browser-harness: one WebSocket
// to the browser, flattened sessions for the tabs we attach to, and nothing else. New tabs are caught
// only to guard the popups the assistant's pages open (tab.ts); any other tab is let go at once, never
// read or changed, so a user's own Chrome stays untouched apart from the assistant's windows.
import { readFileSync } from "node:fs";
import { logger } from "../core/log.ts";

const log = logger("cdp");

type Params = Record<string, unknown>;
type Listener = (params: any, sessionId?: string) => void;

/**
 * How long a call may go unanswered. Chrome answers in milliseconds; a page blocked on something (a
 * dialog nobody answered, a hung renderer) would otherwise hold the agent's turn forever.
 */
export const CALL_TIMEOUT_MS = 60_000;

export class CdpError extends Error {
  constructor(
    readonly method: string,
    readonly code: number,
    message: string,
  ) {
    super(`${method}: ${message}`);
  }
}

/** One WebSocket connection to a browser's DevTools endpoint. */
export class Cdp {
  private ws: WebSocket;
  private next = 0;
  private pending = new Map<
    number,
    { resolve: (v: any) => void; reject: (e: Error) => void; method: string; timer: ReturnType<typeof setTimeout> }
  >();
  private listeners = new Map<string, Set<Listener>>();
  private closedHandlers = new Set<() => void>();
  private taps = new Set<(method: string, params: unknown, sessionId?: string) => void>();
  closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (e) => this.receive(String(e.data));
    ws.onclose = () => this.shutdown();
    ws.onerror = () => this.shutdown();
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
        resolve(new Cdp(ws));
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
    if (this.closed) return Promise.reject(new CdpError(method, -1, "the browser connection is closed"));
    const id = ++this.next;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!this.pending.delete(id)) return;
        reject(new CdpError(method, -2, `the browser didn't answer within ${CALL_TIMEOUT_MS / 1000} s`));
      }, CALL_TIMEOUT_MS);
      this.pending.set(id, { resolve, reject, method, timer });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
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
    this.ws.close();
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

  private shutdown() {
    if (this.closed) return;
    this.closed = true;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new CdpError(p.method, -1, "the browser connection closed"));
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
