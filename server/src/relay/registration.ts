// Registering the assistant with the relay (the relay's protocol): only the published Mac app's
// server registers itself, by the Mac's DeviceCheck token (design §4); a hosted one is registered by its gateway.
// The email-code registration is gone: a server that isn't the Mac app and isn't hosted
// stays on the home network or Tailscale, off the relay.
import { RpcError } from "../core/errors.ts";
import { ErrorCodes } from "../protocol/methods.ts";
import type { MaxDevices } from "../protocol/models.ts";
import { logger } from "../core/log.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import { AttestRefused as Refused, QUIET_CODES, type AssistantAttestation } from "./attest.ts";
import { challengeBits, POW_MAX_BITS, solvePow } from "./pow.ts";
import { sign, type Identity } from "./signed.ts";

const log = logger("relay");

export interface RelayStatus {
  /** The relay this server uses (settings.json relay.url); none: off. */
  url?: string;
  aid: string;
  /** The KrewBot accounts service (settings.json cloud.url), for the apps' sign-in. */
  cloudUrl?: string;
  /** Registered by the Mac app's DeviceCheck token (design §4, "Device attestation"). */
  registeredBy?: "device";
  link: "off" | "connecting" | "ready" | "error";
  linkError?: string;
  /** A gateway hosts this assistant and registered it. */
  hosted?: true;
  /**
   * Not joined yet, and the published Mac app running it joins it by itself: the apps show no join step
   * unless that fails (`retry` with a code other than QUIET_CODES).
   */
  byDevice?: true;
  /** The assistant's lm-attest: its kind and when it runs out (seconds). */
  attest?: { kind: "devicecheck" | "email" | "gateway"; exp: number };
  /** Waiting after a failed join or attestation: until when (seconds) and the relay's code (`device_banned`: banned by the operator). */
  retry?: { at: number; error: string };
  /** The relay's device cap, from the last link; absent: no cap. */
  maxDevices?: MaxDevices;
}

/**
 * Who to ask when the relay banned this Mac: the operator reviews it by its full ID (the aid; a device's
 * did), which the ban screens show to copy.
 */
export const SUPPORT_CONTACT = "info@krewbot.com";

/** A refusal the computer's clock most often causes (no "proof of work", "signature" or raw codes). */
const CLOCK = "Check this computer's date and time, then try again.";
/** Anything else the relay or the way to it says no with. */
const TRY_LATER = "Couldn't join right now. Try again later.";

/** What the relay's error codes mean to the Mac joining it. */
const MESSAGES: Record<string, string> = {
  bad_registration: CLOCK,
  bad_pow: CLOCK,
  // DeviceCheck: Apple didn't vouch for this Mac's token (e.g. an app not signed by the publisher).
  bad_token: "Apple couldn't vouch for this Mac, so it can't use KrewBot away from home.",
  apple_unavailable: "Couldn't check this Mac with Apple. Try again later.",
  device_banned: `This Mac can't use KrewBot away from home. If you think that's a mistake, contact ${SUPPORT_CONTACT}.`,
  device_limit: `This Mac was already set up with KrewBot this month. Try again next month, or contact ${SUPPORT_CONTACT}.`,
  identity_pool_full: "KrewBot can't set up new devices right now. Try again later.",
  // The relay busy setting up other devices.
  rate_limited: TRY_LATER,
  // The relay banned this assistant (or its account): it works on the home network only.
  assistant_banned: "This assistant can't use KrewBot away from home.",
};

export class RelayRegistration {
  constructor(
    private readonly d: {
      usageIssuer?: () => string | undefined;
      identity: Identity;
      db: Db;
      url: () => string | undefined;
      /** The relay link's state. */
      link?: () => { state: RelayStatus["link"]; error?: string };
      /** The relay's device cap, as it said on the link. */
      maxDevices?: () => MaxDevices | undefined;
      now?: () => number;
      fetch?: typeof fetch;
      /** A gateway hosts this assistant (and registers it on the relay itself). */
      hosted?: () => boolean;
      /** Registered: the link relinks at once (a relay refuses an unregistered aid with unknown_assistant). */
      onRegistered?: () => void;
      /** The assistant's lm-attest: presented at a DeviceCheck join, and kept from every registration's answer. */
      attestation?: AssistantAttestation;
      /** The published Mac app running this server offers DeviceCheck: it joins by itself. */
      joinsByDevice?: () => boolean;
      /** The KrewBot accounts service (settings.json cloud.url): told to the apps (relay.status cloudUrl). */
      cloud?: () => string;
    },
  ) {}

  private grants = { minute: 0, count: 0 };
  /** Only a fresh salted digest crosses this RPC. No analytics ID, counts or device profile. */
  async usagePass(digest: string): Promise<{ pass: string }> {
    const issuer = this.d.usageIssuer?.();
    const attest = this.d.attestation?.current();
    if (!issuer || !this.d.url() || !attest || this.d.attestation?.banned) throw RpcError.conflict(TRY_LATER);
    const iat = Math.floor((this.d.now ?? Date.now)() / 1000);
    const minute = Math.floor(iat / 60);
    if (this.grants.minute !== minute) this.grants = { minute, count: 0 };
    if (++this.grants.count > 30) throw RpcError.conflict(TRY_LATER);
    try {
      const aid = this.d.identity.id;
      const proof = await sign("lm-usage", { aid, iat, digest }, this.d.identity);
      const response = await (this.d.fetch ?? fetch)(new URL("/v1/usage-pass", issuer), {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(5000),
        headers: { "LM-Aid": aid, "LM-Usage": proof, "LM-Attest": attest },
      });
      if (response.ok) {
        const { pass } = (await response.json()) as { pass?: unknown };
        if (typeof pass === "string" && /^[0-9]{10}[.][a-f0-9]{64}$/.test(pass)) return { pass };
      }
    } catch {
      /* Keep transport details and credentials out of errors. */
    }
    throw RpcError.conflict(TRY_LATER);
  }

  status(): RelayStatus {
    const url = this.d.url();
    const byDevice = kvGet(this.d.db, "relay.registeredBy") === "device";
    const link = this.d.link?.() ?? { state: "off" as const };
    const hosted = this.d.hosted?.();
    const state = this.d.attestation?.state() ?? {};
    const joined = byDevice || hosted;
    const maxDevices = this.d.maxDevices?.();
    const cloudUrl = this.d.cloud?.();
    return {
      ...(url ? { url } : {}),
      aid: this.d.identity.id,
      ...(cloudUrl ? { cloudUrl } : {}),
      ...(byDevice ? { registeredBy: "device" as const } : {}),
      link: link.state,
      ...(link.error ? { linkError: link.error } : {}),
      ...(hosted ? { hosted: true as const } : {}),
      ...(url && !joined && this.d.joinsByDevice?.() ? { byDevice: true as const } : {}),
      ...state,
      ...(maxDevices ? { maxDevices } : {}),
    };
  }

  /**
   * Registers with a DeviceCheck token the Mac app made (POST /v1/register/device).
   * Refusals keep their code in the error's data.
   * The proof of work is the attestation challenge's, over this assistant's ID. `voucher`: past the month's limit,
   * the signed-in account's lm-gwvoucher for this aid.
   */
  async registerDevice(deviceCheck: string, voucher?: string): Promise<RelayStatus> {
    try {
      await this.joinByDevice(deviceCheck, voucher);
    } catch (err) {
      // Kept like the Mac's own tries (the app shows why).
      this.d.attestation?.failed(err, true);
      throw this.inWords(err);
    }
    return this.status();
  }

  /**
   * The DeviceCheck join itself (`/v1/register/device` with the token; for an aid it registered before, a renewal:
   * no new identity); refusals as they come (Refused).
   */
  async joinByDevice(deviceCheck: string, voucher?: string): Promise<void> {
    const a = this.d.attestation;
    let answer: { attest?: string } | undefined;
    for (let attempt = 0; !answer; attempt++) {
      const pow = await this.proofOfWork(this.d.identity.id, "/v1/attest/challenge", true);
      try {
        answer = await this.post("/v1/register/device", {
          registration: await this.registration(),
          deviceCheck,
          ...(voucher ? { voucher: { gateway: voucher } } : {}),
          ...(pow ? { challenge: pow.challenge, ...(pow.nonce ? { pow: { nonce: pow.nonce } } : {}) } : {}),
        });
      } catch (err) {
        if (err instanceof Refused && err.code === "bad_pow" && attempt === 0) continue;
        if (err instanceof Refused && err.code === "assistant_banned") a?.markBanned();
        throw err;
      }
    }
    kvSet(this.d.db, "relay.registeredBy", "device");
    await a?.registered(answer.attest);
    this.d.onRegistered?.();
  }

  /**
   * The relay's challenge, solved; none when it asks for no work (or is too old to know the endpoint). `subject`:
   * what the work is for (the aid). `keep`: return the challenge even when it asks for no work.
   */
  private async proofOfWork(subject: string, path: string, keep = false): Promise<{ challenge: string; nonce?: string } | undefined> {
    const base = this.base();
    let res: Response;
    try {
      res = await (this.d.fetch ?? fetch)(new URL(path, httpsOf(base)), {
        ...(keep ? { method: "POST" } : {}),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      log.warn("couldn't reach the relay", { error: String(err) });
      throw RpcError.conflict(TRY_LATER);
    }
    if (res.status === 404) return undefined; // a relay from before the proof of work
    if (!res.ok) {
      log.warn("the relay refused the challenge", { status: res.status });
      throw RpcError.conflict(TRY_LATER);
    }
    const body = (await res.json().catch(() => ({}))) as { challenge?: unknown; bits?: unknown };
    const bits = Number(body.bits ?? 0);
    if (bits === 0) return keep && typeof body.challenge === "string" ? { challenge: body.challenge } : undefined;
    if (
      !Number.isInteger(bits) ||
      bits < 0 ||
      bits > POW_MAX_BITS ||
      typeof body.challenge !== "string" ||
      challengeBits(body.challenge) !== bits
    ) {
      log.warn("the relay asked for more work than a client does", { bits });
      throw RpcError.conflict(TRY_LATER);
    }
    const nonce = await solvePow(body.challenge, subject, bits, AbortSignal.timeout(10 * 60_000));
    return { challenge: body.challenge, nonce };
  }

  /** The lm-register of a DeviceCheck registration (no `eh`: no address). */
  private async registration(): Promise<string> {
    const iat = Math.floor((this.d.now ?? Date.now)() / 1000);
    return sign("lm-register", { aid: this.d.identity.id, iat }, this.d.identity);
  }

  private base(): string {
    const base = this.d.url();
    if (!base) throw RpcError.conflict("No relay is set: add relay.url to settings.json first.");
    return base;
  }

  private async post(path: string, body: object): Promise<{ attest?: string }> {
    const base = this.base();
    let res: Response;
    try {
      res = await (this.d.fetch ?? fetch)(new URL(path, httpsOf(base)), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      });
    } catch (err) {
      log.warn("couldn't reach the relay", { error: String(err) });
      throw RpcError.conflict(TRY_LATER);
    }
    if (res.ok) return (await res.json().catch(() => ({}))) as { attest?: string };
    const code = ((await res.json().catch(() => ({}))) as { error?: string }).error ?? "";
    const retryAfter = Number(res.headers.get("retry-after") ?? NaN);
    throw new Refused(code, res.status, Number.isFinite(retryAfter) ? retryAfter : undefined);
  }

  /** A refusal in words for the Mac registering, the relay's code as data; other errors as they are. */
  private inWords(err: unknown): unknown {
    if (!(err instanceof Refused)) return err;
    if (err.code === "assistant_banned") this.d.attestation?.markBanned();
    if (!MESSAGES[err.code]) log.warn("the relay refused", { status: err.status, code: err.code });
    const e = RpcError.conflict(MESSAGES[err.code] ?? TRY_LATER);
    if (!err.code) return e;
    const code =
      err.code === "device_limit" || err.code === "bad_token"
        ? ErrorCodes.DeviceLimit
        : err.code === "device_banned" || err.code === "assistant_banned"
          ? ErrorCodes.DeviceBanned
          : QUIET_CODES.has(err.code)
            ? ErrorCodes.TryLater
            : e.code;
    return new RpcError(code, e.message, { error: err.code, ...(err.retryAfter !== undefined ? { retryAfter: err.retryAfter } : {}) });
  }
}

/** The relay's HTTP origin from its configured URL (wss://relay.example → https://relay.example). */
function httpsOf(url: string): string {
  return url.replace(/^wss:/, "https:").replace(/^ws:/, "http:");
}
