// The assistant's own lm-attest (localmuse-relay PROTOCOL.md "Assistant attestation", design §4): the relay's
// word that it admitted this aid, as a published Mac's server (kind devicecheck), by email code (email) or
// through its gateway (gateway). The relay link's hello carries it, and telemetry sends it (LM-Attest) so the
// ingestor can tell an admitted assistant from an unverified one (design §21).
//
// Kept in the secrets with the identity it's for (a live migration takes both), renewed in the background like
// the iPhone's (30 days before it runs out, less 0–14 days chosen per lm-attest), never shown to anyone. A
// hosted machine's first one comes from its gateway as a file; the newer of that and the stored one wins.
//
// A published Mac's server joins the relay by itself at first start (D1, decisions of 2026-11-16): the Mac app
// running it gives a DeviceCheck token over the Mac tools' bridge and the server registers with it
// (`/v1/register/device`), which brings its account and its lm-attest in one step. Everything else gets its
// lm-attest from its gateway. relay.url "" opts out: nothing is asked. Every failure is
// invisible: the server waits (an hour, doubling to two days, or the relay's Retry-After, plus a little jitter,
// kept in the database) and goes without meanwhile; `device_limit` tries again about daily (an operator's
// waiver takes effect within a day); a banned Mac (`device_banned`) asks again about weekly. relay.status shows the wait and its
// reason.
import { existsSync, readFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { logger } from "../core/log.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import type { SecretStore } from "../secrets/secret-store.ts";
import { challengeBits, POW_MAX_BITS, solvePow } from "./pow.ts";
import { sign, type Identity } from "./signed.ts";

const log = logger("relay");

/** The secret holding the lm-attest (next to the identity's, IDENTITY_SECRET). */
export const ATTEST_SECRET = "relay-attest";
/** Where a gateway delivers a hosted assistant's first lm-attest (next to its identity key, R24). */
export const ATTEST_FILE = "/run/secrets/krewbot_attest";

/** Waiting after a failure (when, how many in a row, and the relay's code); kept in the database so a restart
 * doesn't ask again at once. */
export const RETRY_KEY = "relay.attestRetry";
/** The relay banned this assistant (`assistant_banned`): no link, no attestation, until it registers again. */
export const BANNED_KEY = "relay.assistantBanned";

const DAY = 86_400;
/** Renew once fewer than this many days are left… */
const RENEW_DAYS = 30;
/** …less up to this many more, chosen per lm-attest so renewals spread out (as the apps do). */
const RENEW_JITTER_DAYS = 14;
const FIRST_RETRY_S = 3600;
const MAX_RETRY_S = 2 * DAY;
/** A banned Mac (device_banned) asks once more about weekly: the operator may have lifted it (D2). */
const BANNED_RETRY_S = 7 * DAY;
/** Past the month's limit (device_limit), a Mac's join is tried again about daily: a waiver reaches it in a day. */
const LIMIT_RETRY_S = DAY;
/** Every wait gets up to this share more, at random, so assistants refused together don't all come back together. */
const RETRY_JITTER = 0.1;
/** The codes a Mac's own join waits out quietly (Apple or the relay's identity pool). */
export const QUIET_CODES = new Set(["apple_unavailable", "identity_pool_full"]);
/** How often to look again without a reason to (a timer can't wait 90 days). */
const TICK_MS = 3600_000;

export type AttestKind = "devicecheck" | "email" | "gateway";

export interface AttestClaims {
  aid: string;
  kind: AttestKind;
  iat: number;
  exp: number;
}

/** A relay refusal of an attestation (its code, HTTP status and Retry-After). */
export class AttestRefused extends Error {
  // The relay's code (or ours: relay_not_allowed, apple_unavailable from the Mac app).
  constructor(
    readonly code: string,
    readonly status: number,
    readonly retryAfter?: number,
  ) {
    super(code);
  }
}

/**
 * The claims of an assistant lm-attest for `aid`, or undefined for anything else. The relay's signature isn't
 * checked here (this server doesn't hold the relay's keys, and the relay checks its own): only what it's for.
 */
export function attestClaims(jws: string | undefined, aid: string): AttestClaims | undefined {
  if (!jws || jws.length > 8192) return undefined;
  const parts = jws.split(".");
  if (parts.length !== 3) return undefined;
  try {
    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as { typ?: unknown };
    const c = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) as Record<string, unknown>;
    if (header.typ !== "lm-attest" || c.did !== undefined || c.aid !== aid) return undefined;
    if (c.kind !== "devicecheck" && c.kind !== "email" && c.kind !== "gateway") return undefined;
    if (typeof c.iat !== "number" || typeof c.exp !== "number") return undefined;
    return { aid, kind: c.kind, iat: c.iat, exp: c.exp };
  } catch {
    return undefined;
  }
}

export interface AttestationDeps {
  identity: Identity;
  db: Db;
  secrets: SecretStore;
  /** The relay (settings.json relay.url); none ("" in settings.json): nothing is asked, no join. */
  url: () => string | undefined;
  /**
   * A fresh DeviceCheck token from the published Mac app running this server (base64), or undefined when there's
   * none to be had (no such app connected: a container, a self-built app). Throws AttestRefused when the app
   * wouldn't (`relay_not_allowed`: not one of the publisher's relays) or couldn't (`apple_unavailable`).
   */
  deviceCheck: () => Promise<string | undefined>;
  /**
   * How the relay has this aid registered: `gateway` (hosted), `device` (the Mac joined by DeviceCheck), or none.
   * A registered aid renews by its account without `previous` (gateway)
   * or registers by DeviceCheck again (device: no new identity), rather than admitting itself afresh.
   */
  registration?: () => "gateway" | "device" | undefined;
  /** Joins (or joins again) by DeviceCheck with this token (RelayRegistration.joinByDevice); keeps its answer. */
  joinByDevice?: (deviceCheck: string) => Promise<void>;
  /** The ban was lifted (a renewal or registration went through): link again. */
  onUnbanned?: () => void;
  /** Not now (standing by for a migration, or moved): nothing is sent. */
  paused?: () => boolean;
  /** The gateway's file (ATTEST_FILE by default). */
  file?: string;
  now?: () => number;
  fetch?: typeof fetch;
  random?: () => number;
  /** Tests: how often to look again. */
  tickMs?: number;
}

/** The assistant's lm-attest: kept, renewed, and admitted when first needed. */
export class AssistantAttestation {
  private jws?: string;
  private claims?: AttestClaims;
  private timer?: ReturnType<typeof setInterval>;
  private running?: Promise<boolean>;
  private loaded = false;

  constructor(private readonly d: AttestationDeps) {}

  private nowS(): number {
    return Math.floor((this.d.now ?? Date.now)() / 1000);
  }

  /** Reads the stored lm-attest and the gateway's file, keeping the newer (a boot rewrites the file). */
  async load(): Promise<void> {
    const aid = this.d.identity.id;
    const stored = await this.d.secrets.get(ATTEST_SECRET);
    let best = attestClaims(stored, aid) ? stored : undefined;
    const file = this.d.file ?? ATTEST_FILE;
    try {
      if (existsSync(file)) {
        const given = readFileSync(file, "utf8").trim();
        const g = attestClaims(given, aid);
        const b = attestClaims(best, aid);
        if (g && (!b || g.iat > b.iat)) {
          best = given;
          await this.d.secrets.set(ATTEST_SECRET, given);
        }
      }
    } catch (err) {
      log.warn("couldn't read the gateway's lm-attest", { error: String(err) });
    }
    this.set(best);
    this.loaded = true;
  }

  /** Starts looking after it: now, and every hour (and as soon as something changes, `kick`). */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.kick(), this.d.tickMs ?? TICK_MS);
    this.kick();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** The lm-attest to send, while it's good (for this aid, not expired); else none. */
  current(): string | undefined {
    if (!this.jws || !this.claims || this.claims.exp <= this.nowS()) return undefined;
    return this.jws;
  }

  kind(): AttestKind | undefined {
    return this.current() ? this.claims?.kind : undefined;
  }

  get banned(): boolean {
    return kvGet(this.d.db, BANNED_KEY) === "1";
  }

  /**
   * The relay said this assistant is banned (any of its answers): it stops linking, and tries one renewal or
   * registration about weekly (jittered), so an operator's unban reaches it without a restart.
   */
  markBanned(): void {
    if (!this.banned) log.warn("the relay banned this assistant: it's reachable on the home network only");
    kvSet(this.d.db, BANNED_KEY, "1");
    const now = this.nowS();
    const at = now + BANNED_RETRY_S + Math.floor((this.d.random ?? Math.random)() * BANNED_RETRY_S * RETRY_JITTER);
    kvSet(this.d.db, RETRY_KEY, JSON.stringify({ at, failures: (this.retry()?.failures ?? 0) + 1, error: "assistant_banned" }));
  }

  /** No longer banned (a renewal or registration went through): it links again. */
  private unbanned(): void {
    if (!this.banned) return;
    this.d.db.query("DELETE FROM kv WHERE key = ?").run(BANNED_KEY);
    log.info("the relay lifted this assistant's ban: linking again");
    this.d.onUnbanned?.();
  }

  /**
   * An lm-attest a registration answered with (email, DeviceCheck, a gateway's): kept. A registration that
   * succeeds also means the assistant isn't banned (any more), and ends any wait.
   */
  /** The held lm-attest's kind and expiry, and any wait after a failure with its reason (relay.status). */
  state(): { attest?: { kind: AttestKind; exp: number }; retry?: { at: number; error: string } } {
    const held = this.current() ? this.claims : undefined;
    const r = this.retry();
    return {
      ...(held ? { attest: { kind: held.kind, exp: held.exp } } : {}),
      ...(r && r.error ? { retry: { at: r.at, error: r.error } } : {}),
    };
  }

  async registered(jws: string | undefined): Promise<void> {
    this.unbanned();
    this.d.db.query("DELETE FROM kv WHERE key = ?").run(RETRY_KEY);
    if (jws && attestClaims(jws, this.d.identity.id)) await this.keep(jws);
  }

  /** The relay won't take the one held (`bad_previous`): forgotten. */
  async forget(): Promise<void> {
    this.set(undefined);
    await this.d.secrets.delete(ATTEST_SECRET);
  }

  /** Look now (telemetry turned on, the Mac app connected, …); quiet whatever happens. */
  kick(): void {
    void this.ensure().catch((err) => log.debug("attestation failed", { error: String(err) }));
  }

  /**
   * Admits or renews if it's needed and due (and not waiting after a failure). True when it holds a good
   * lm-attest afterwards. `force`: the relay refused the one held (`attest_required` on the link): renew it now.
   */
  ensure(force = false): Promise<boolean> {
    if (this.running) return this.running;
    this.running = this.run(force).finally(() => (this.running = undefined));
    return this.running;
  }

  private async run(force: boolean): Promise<boolean> {
    if (!this.loaded) await this.load();
    if (this.d.paused?.() || !this.d.url()) return !!this.current();
    const now = this.nowS();
    // Banned: one try about weekly, whatever is held (an unban recovers by itself).
    if (this.banned && !this.retry()) this.markBanned();
    if (this.banned) force = true;
    const retry = this.retry();
    if (retry && retry.at > now) return !!this.current();
    const held = this.current() ? this.claims : undefined;
    // Admitted silently by an older server (DeviceCheck, no account, which the relay no longer renews): it joins.
    const unjoined = this.claims?.kind === "devicecheck" && !this.d.registration?.();
    if (held && !force && !unjoined && now < this.renewAt()) return true;
    // An expired one can still renew (the relay takes one expired up to 180 days ago).
    const previous = this.jws && this.claims ? { jws: this.jws, kind: this.claims.kind } : undefined;
    try {
      if (unjoined) return await this.admit();
      if (previous) {
        let token: string | undefined;
        if (previous.kind === "devicecheck") {
          token = await this.d.deviceCheck();
          // No Mac app to vouch now: try again when it connects (kick) or at the next tick.
          if (!token) return !!this.current();
        }
        await this.keep(await this.attest({ kind: previous.kind, previous: previous.jws, ...(token ? { deviceCheck: token } : {}) }));
        log.info("renewed this assistant's lm-attest", { kind: previous.kind });
        return true;
      }
      return await this.admit();
    } catch (err) {
      if (err instanceof AttestRefused && err.code === "bad_previous" && previous) {
        await this.forget();
        try {
          return await this.admit();
        } catch (again) {
          this.failed(again);
          return false;
        }
      }
      this.failed(err);
      return !!this.current();
    }
  }

  /**
   * Without an lm-attest to renew: an aid registered to an account (gateway) renews by its account (no
   * `previous`); otherwise the published Mac app running this server joins it by DeviceCheck (D1: the account
   * and the lm-attest in one step; for one it registered before, no new identity). False when there's no way now
   * (no such app: a container, a self-built app).
   */
  private async admit(): Promise<boolean> {
    const registration = this.d.registration?.();
    if (registration === "gateway") {
      await this.keep(await this.attest({ kind: registration }));
      log.info("renewed this assistant's lm-attest by its account", { kind: registration });
      return true;
    }
    if (!this.d.joinByDevice) return false;
    const token = await this.d.deviceCheck();
    if (!token) return false;
    await this.d.joinByDevice(token);
    log.info("this assistant joined the relay by its Mac's DeviceCheck");
    return !!this.current();
  }

  /** When the held lm-attest is due for renewal. */
  private renewAt(): number {
    const c = this.claims!;
    // The jitter comes from the lm-attest itself: the same for it across restarts, different for the next.
    const h = createHash("sha256").update(this.jws!).digest().readUInt32BE(0) / 0x1_0000_0000;
    return c.exp - RENEW_DAYS * DAY - Math.floor(h * RENEW_JITTER_DAYS * DAY);
  }

  private retry(): { at: number; failures: number; error?: string } | undefined {
    try {
      const r = JSON.parse(kvGet(this.d.db, RETRY_KEY) ?? "null") as { at: number; failures: number; error?: string } | null;
      return r && typeof r.at === "number" ? r : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * Waits before the next try: about a day after device_limit, a week after device_banned, else an hour
   * doubling to two days (or the relay's Retry-After), each with a little jitter. The reason is kept with it.
   */
  /**
   * Also for a join the app asked for (relay.registerDevice: Try again, Add device, back online), `byApp`: its
   * refusal shows like any, but one that again couldn't reach Apple or the relay leaves the wait as it was (the
   * app's tries don't push the server's own next try further out).
   */
  failed(err: unknown, byApp = false): void {
    if (err instanceof AttestRefused && err.code === "assistant_banned") return this.markBanned();
    const now = this.nowS();
    const random = this.d.random ?? Math.random;
    // A relay that couldn't be reached, or anything else without a code of the relay's: "unavailable".
    const error = err instanceof AttestRefused && err.code ? err.code : "unavailable";
    const unreachable = (code?: string) => code === "unavailable" || code === "apple_unavailable";
    if (byApp && unreachable(error) && unreachable(this.retry()?.error)) return;
    const failures = (this.retry()?.failures ?? 0) + 1;
    const backoff =
      error === "device_banned"
        ? BANNED_RETRY_S
        : error === "device_limit"
          ? LIMIT_RETRY_S
          : Math.min(MAX_RETRY_S, FIRST_RETRY_S * 2 ** Math.min(failures - 1, 10));
    const asked = err instanceof AttestRefused && err.retryAfter !== undefined ? err.retryAfter : 0;
    const wait = Math.max(backoff, asked);
    const at = now + wait + Math.floor(random() * wait * RETRY_JITTER);
    kvSet(this.d.db, RETRY_KEY, JSON.stringify({ at, failures, error }));
    log.info("attestation will be tried again later", { error, inSeconds: at - now });
  }

  private async keep(jws: string): Promise<void> {
    if (!attestClaims(jws, this.d.identity.id)) throw new AttestRefused("bad_answer", 200);
    this.set(jws);
    await this.d.secrets.set(ATTEST_SECRET, jws);
    this.d.db.query("DELETE FROM kv WHERE key = ?").run(RETRY_KEY);
    this.unbanned();
  }

  private set(jws: string | undefined) {
    this.jws = jws;
    this.claims = attestClaims(jws, this.d.identity.id);
  }

  /** POST /v1/attest/challenge, the work, then POST /v1/attest with an lm-hello over the challenge. */
  private async attest(body: { kind: AttestKind; previous?: string; deviceCheck?: string }): Promise<string> {
    const { challenge, nonce } = await attestChallenge(this.d);
    const aid = this.d.identity.id;
    const proof = await sign("lm-hello", { aid, nonce: challenge, iat: this.nowS() }, this.d.identity);
    const res = await relayPost(this.d, "/v1/attest", { ...body, aid, challenge, ...(nonce ? { pow: { nonce } } : {}), proof });
    return String((res as { attest?: unknown }).attest ?? "");
  }
}

/** The relay's attestation challenge, solved for this aid (PROTOCOL.md "Attesting"). */
export async function attestChallenge(d: {
  identity: Identity;
  url: () => string | undefined;
  fetch?: typeof fetch;
}): Promise<{ challenge: string; nonce?: string }> {
  const res = await (d.fetch ?? fetch)(new URL("/v1/attest/challenge", httpsOf(d.url()!)), {
    method: "POST",
    signal: AbortSignal.timeout(15_000),
  });
  if (!res.ok) throw new AttestRefused(res.status === 404 ? "no_attestation" : "unavailable", res.status);
  const body = (await res.json().catch(() => ({}))) as { challenge?: unknown; bits?: unknown };
  const bits = Number(body.bits ?? 0);
  if (typeof body.challenge !== "string") throw new AttestRefused("unavailable", res.status);
  if (bits === 0) return { challenge: body.challenge };
  if (!Number.isInteger(bits) || bits < 0 || bits > POW_MAX_BITS || challengeBits(body.challenge) !== bits)
    throw new AttestRefused("too_much_work", res.status);
  return { challenge: body.challenge, nonce: await solvePow(body.challenge, d.identity.id, bits, AbortSignal.timeout(10 * 60_000)) };
}

/** POSTs JSON to the relay; its answer, or AttestRefused with its code. */
export async function relayPost(d: { url: () => string | undefined; fetch?: typeof fetch }, path: string, body: object): Promise<unknown> {
  const res = await (d.fetch ?? fetch)(new URL(path, httpsOf(d.url()!)), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15_000),
  });
  const answer = (await res.json().catch(() => ({}))) as { error?: string };
  if (res.ok) return answer;
  const retryAfter = Number(res.headers.get("retry-after") ?? NaN);
  throw new AttestRefused(answer.error ?? "", res.status, Number.isFinite(retryAfter) ? retryAfter : undefined);
}

/** The relay's HTTP origin from its configured URL (wss://relay.example → https://relay.example). */
export function httpsOf(url: string): string {
  return url.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
}
