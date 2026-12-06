// What a hosted assistant sends the gateway that hosts it (the cloud's protocol, assistant to cloud): every
// message is one envelope signed by the assistant's key, `{aid, generation, iat, nonce}` (no nonce on a
// heartbeat) plus its own claims, POSTed as `{jws}` to `<gateway.url>/v1/vm/<message>`. `generation` is this
// machine's, from the file the cloud writes when it makes the machine. Kept in step with the gateway by
// protocol/fixtures/cloud/assistant-messages.json.
import { existsSync, readFileSync } from "node:fs";
import { logger } from "../core/log.ts";
import { sign, type Identity } from "./signed.ts";

const log = logger("gateway");

/** Where the cloud writes this machine's generation: the number alone. */
export const GENERATION_FILE = "/run/krewbot/generation";

export type GatewayKind = "lm-heartbeat" | "lm-devices" | "lm-idle" | "lm-goodbye" | "lm-browser-start" | "lm-browser-idle";
const PATHS: Record<GatewayKind, string> = {
  "lm-heartbeat": "/v1/vm/heartbeat",
  // The browser machine (design §14): a grant to use it, and word that it may be suspended.
  "lm-browser-start": "/v1/vm/browser-start",
  "lm-browser-idle": "/v1/vm/browser-idle",
  "lm-devices": "/v1/vm/devices",
  "lm-idle": "/v1/vm/idle",
  "lm-goodbye": "/v1/vm/goodbye",
};

/** What every paired device is told before the assistant goes with its account. */
export const DELETED_WITH_ACCOUNT = "This assistant was deleted with its account.";

/** The gateway's answer: its body, or its error code (`network`: no answer; `not_hosted`, `no_generation`: not sent). */
export type GatewayAnswer = { ok: true; body: Record<string, unknown> } | { ok: false; error: string; body?: Record<string, unknown> };

/** The browser credit a heartbeat's answer carries (seconds; `resetsAt` in seconds since 1970). */
export interface BrowserCredit {
  usedSeconds: number;
  creditSeconds: number;
  capSeconds: number;
  resetsAt: number;
}

/** This machine's generation, or undefined when the file isn't there (not hosted) or isn't a number. */
export function readGeneration(file = GENERATION_FILE): number | undefined {
  if (!existsSync(file)) return undefined;
  const text = readFileSync(file, "utf8").trim();
  return /^\d{1,15}$/.test(text) ? Number(text) : undefined;
}

export interface GatewayOptions {
  identity: Identity;
  /** The gateway's address (settings.json gateway.url, set by its policy); undefined: not hosted. */
  url: () => string | undefined;
  generation: number | undefined;
  /**
   * The assistant is being deleted with its account (an up report's or heartbeat's answer says `goodbye`):
   * tell every paired device, once. Then `lm-goodbye` reports it done, until the gateway takes it.
   */
  onGoodbye?: () => Promise<void>;
  /**
   * This month's running hours and the month's budget, when a heartbeat's or up report's answer carries them
   * (`hours: {used, budget}`; older gateways don't send it).
   */
  onHours?: (hours: { used: number; budget: number }) => void;
  /** The browser machine's credit, when a heartbeat's answer carries it (`browser`). */
  onBrowserCredit?: (credit: BrowserCredit) => void;
  /** Seconds. */
  now?: () => number;
  fetch?: typeof fetch;
}

export class Gateway {
  private lastIat = 0;
  private warnedNoGeneration = false;
  /** The devices told (once), the lm-goodbye on its way, and the gateway took it. */
  private told?: Promise<void>;
  private goodbye?: Promise<void>;
  private saidGoodbye = false;
  /** OpenCode's free models refused a turn since the last heartbeat the gateway took. */
  private freeLimitSeen = false;
  /**
   * Why it sends nothing any more: this machine isn't the assistant's current one (`stale_generation`: it's
   * being replaced) or the gateway hosts no such assistant (`unknown_assistant`).
   */
  stopped?: string;

  constructor(private readonly o: GatewayOptions) {}

  /**
   * OpenCode's free models refused a turn. The next heartbeat says so (`freeLimit: true`, an optional claim
   * older gateways ignore) and the gateway raises a warning for the owner; once taken, it's not said again until the
   * next refusal.
   */
  freeLimit(): void {
    if (this.o.url()) this.freeLimitSeen = true;
  }

  /** Signs and sends one message; once more at once when the gateway asks for a fresh iat, nonce or a later iat. */
  async send(kind: GatewayKind, claims: Record<string, unknown> = {}, timeoutMs = 10_000): Promise<GatewayAnswer> {
    const url = this.o.url();
    if (!url) return { ok: false, error: "not_hosted" };
    if (this.stopped) return { ok: false, error: this.stopped };
    const generation = this.o.generation;
    if (generation === undefined) {
      if (!this.warnedNoGeneration) log.error("hosted, but no generation file: nothing is sent to the gateway");
      this.warnedNoGeneration = true;
      return { ok: false, error: "no_generation" };
    }
    for (let attempt = 0; ; attempt++) {
      // Strictly increasing: a heartbeat must be newer than the last, and two device lists in one second both count.
      // shortcut: more than one message a second for a minute would run 60 s ahead (refused); none comes that often.
      const iat = Math.max((this.o.now ?? (() => Math.floor(Date.now() / 1000)))(), this.lastIat + 1);
      this.lastIat = iat;
      const envelope = { aid: this.o.identity.id, generation, iat, ...(kind === "lm-heartbeat" ? {} : { nonce: crypto.randomUUID() }) };
      const freeLimit = kind === "lm-heartbeat" && this.freeLimitSeen;
      if (freeLimit) this.freeLimitSeen = false;
      const jws = await sign(kind, { ...claims, ...(freeLimit ? { freeLimit: true } : {}), ...envelope }, this.o.identity);
      let status: number;
      let body: Record<string, unknown>;
      try {
        const r = await (this.o.fetch ?? fetch)(new URL(PATHS[kind], url), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jws }),
          signal: AbortSignal.timeout(timeoutMs),
        });
        status = r.status;
        const parsed: unknown = await r.json().catch(() => ({}));
        body = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
      } catch {
        if (freeLimit) this.freeLimitSeen = true;
        return { ok: false, error: "network" };
      }
      if (freeLimit && !(status >= 200 && status < 300)) this.freeLimitSeen = true;
      if (status >= 200 && status < 300) {
        if ((kind === "lm-heartbeat" || kind === "lm-devices") && body.goodbye === true) void this.sayGoodbye();
        const hours = (kind === "lm-heartbeat" || kind === "lm-devices") && hoursOf(body.hours);
        if (hours) this.o.onHours?.(hours);
        const credit = kind === "lm-heartbeat" && creditOf(body.browser);
        if (credit) this.o.onBrowserCredit?.(credit);
        return { ok: true, body };
      }
      const error = typeof body.error === "string" ? body.error : `http_${status}`;
      if (error === "stale_generation" || error === "unknown_assistant") {
        this.stopped = error;
        log.error("the gateway refused this machine: sending nothing more", { error, generation });
        return { ok: false, error };
      }
      // A device list older than the gateway's: sign above the one it holds.
      if (error === "stale" && typeof body.iat === "number") this.lastIat = Math.max(this.lastIat, body.iat);
      const again = error === "bad_signature" || error === "replayed" || (error === "stale" && typeof body.iat === "number");
      if (again && attempt === 0) continue;
      if (error === "bad_request") log.error("the gateway refused a malformed message", { kind });
      // A browser-machine start's refusal carries the credit.
      return kind === "lm-browser-start" ? { ok: false, error, body } : { ok: false, error };
    }
  }

  /**
   * The devices are told, once, then the gateway (the cloud removes the assistant at the latest 2 minutes
   * on). A goodbye the gateway didn't take is sent again on the next answer that still says `goodbye`.
   */
  sayGoodbye(): Promise<void> {
    if (this.saidGoodbye) return Promise.resolve();
    return (this.goodbye ??= (async () => {
      this.told ??= (async () => {
        log.info("deleted with its account: telling the devices");
        await this.o.onGoodbye?.().catch((err) => log.warn("the goodbye note failed", { error: String(err) }));
      })();
      await this.told;
      const r = await this.send("lm-goodbye");
      if (r.ok) this.saidGoodbye = true;
      else {
        log.warn("the gateway didn't take the goodbye: sent again on its next answer", { error: r.error });
        this.goodbye = undefined;
      }
    })());
  }
}

/** The answer's `hours`, when it's two finite, non-negative numbers. */
export function hoursOf(v: unknown): { used: number; budget: number } | undefined {
  if (!v || typeof v !== "object") return undefined;
  const { used, budget } = v as Record<string, unknown>;
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  return ok(used) && ok(budget) ? { used, budget } : undefined;
}

/** A `browser` credit object, when all four are finite, non-negative numbers. */
export function creditOf(v: unknown): BrowserCredit | undefined {
  if (!v || typeof v !== "object") return undefined;
  const { usedSeconds, creditSeconds, capSeconds, resetsAt } = v as Record<string, unknown>;
  const ok = (n: unknown): n is number => typeof n === "number" && Number.isFinite(n) && n >= 0;
  return ok(usedSeconds) && ok(creditSeconds) && ok(capSeconds) && ok(resetsAt)
    ? { usedSeconds, creditSeconds, capSeconds, resetsAt }
    : undefined;
}
