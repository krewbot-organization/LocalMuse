// The key check between a hosted assistant's server and its browser machine (design §14, browser machine): every
// request carries `x-krewbot-browser: <ts>.<nonce>.<mac>`, where mac is the hex HMAC-SHA256, under the per-assistant
// key, of `krewbot-browser|<aid>|<generation>|<METHOD> <path>|<ts>|<nonce>`. `path` is the request's path with its
// query. The key itself never crosses the network; a request is good once, within 60 s of the browser machine's clock.
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/** The browser machine's agent listens here, on its private address only. */
export const BROWSER_PORT = 8801;
export const AUTH_HEADER = "x-krewbot-browser";
/** How far a request's time may be from the agent's clock (a resumed machine's clock lags a few seconds). */
export const SKEW_SECONDS = 60;
/** How long a nonce is remembered (twice the skew: a replay within the window is caught). */
export const NONCE_KEEP_SECONDS = 120;

export interface MachineIdentity {
  /** The assistant's id. */
  aid: string;
  /** The browser machine's generation (bumped each time it's made). */
  generation: number;
  /** The per-assistant key, base64url of 32 bytes. */
  key: string;
}

/** The 32 key bytes, or an error for anything else (a key that isn't one must never be accepted). */
export function keyBytes(key: string): Buffer {
  const b = Buffer.from(key.trim(), "base64url");
  if (b.length !== 32) throw new Error("the browser machine's key must be 32 bytes (base64url)");
  return b;
}

function mac(key: Buffer, id: MachineIdentity, method: string, path: string, ts: string, nonce: string): string {
  return createHmac("sha256", key)
    .update(`krewbot-browser|${id.aid}|${id.generation}|${method.toUpperCase()} ${path}|${ts}|${nonce}`)
    .digest("hex");
}

/** The header for one request (`path` with its query string). */
export function signRequest(id: MachineIdentity, method: string, path: string, nowMs = Date.now()): string {
  const ts = String(Math.floor(nowMs / 1000));
  const nonce = randomBytes(16).toString("base64url");
  return `${ts}.${nonce}.${mac(keyBytes(id.key), id, method, path, ts, nonce)}`;
}

/** Checks requests' headers on the browser machine: the right key, a fresh time, a nonce never seen. */
export class RequestCheck {
  private readonly key: Buffer;
  private seen = new Map<string, number>();

  constructor(
    private readonly id: MachineIdentity,
    private readonly now: () => number = Date.now,
  ) {
    this.key = keyBytes(id.key);
  }

  /** Whether the request may go on. */
  check(header: string | null, method: string, path: string): boolean {
    if (!header) return false;
    const parts = header.split(".");
    if (parts.length !== 3) return false;
    const [ts, nonce, got] = parts as [string, string, string];
    if (!/^\d{1,12}$/.test(ts) || !/^[A-Za-z0-9_-]{22,128}$/.test(nonce) || !/^[0-9a-f]{64}$/.test(got)) return false;
    const now = Math.floor(this.now() / 1000);
    if (Math.abs(now - Number(ts)) > SKEW_SECONDS) return false;
    const want = Buffer.from(mac(this.key, this.id, method, path, ts, nonce), "hex");
    if (!timingSafeEqual(want, Buffer.from(got, "hex"))) return false;
    for (const [n, at] of this.seen) if (at < now - NONCE_KEEP_SECONDS) this.seen.delete(n);
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, now);
    return true;
  }
}
