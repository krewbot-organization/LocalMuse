// Who may connect through the relay (the relay's protocol): a QR code
// carries a single-use ticket (10 minutes) and a pairing secret; once paired, a device holds a pass for its
// own key (30 days, renewed on every connection). A removed device's pass no longer admits it.
//
// The relay sees the ticket (it forwards the connect) but never the secret: the device proves the secret in
// its hello on the DTLS-bound data channel, and only then is it paired and the ticket used up. So a relay
// (or anyone who copies the connect) can't pair itself with the ticket, and its tries don't burn the real
// one: a ticket admits at most TICKET_TRIES sessions, and is spent by the first with the right secret.
import { timingSafeEqual } from "node:crypto";
import { spendOnce } from "../account/identity-tokens.ts";
import type { Db } from "../db/database.ts";
import type { DeviceRegistry } from "../devices/device-registry.ts";
import type { Admission, Credential, Gate } from "./link.ts";
import { FRIEND_TICKET_PREFIX } from "./sessions.ts";
import { sign, SignedError, verify, type Identity } from "./signed.ts";

export const TICKET_SECONDS = 10 * 60;
export const PASS_SECONDS = 30 * 86_400;
export const TICKET_TRIES = 3;
/**
 * A pass that expired at most this long ago still admits its device (the relay's grace, the relay's protocol
 * connect"), but only to renew it: a device unopened for longer than its pass's 30 days isn't locked out.
 */
export const PASS_GRACE_SECONDS = 180 * 86_400;

/** What a pairing QR carries: the ticket (for the relay's connect) and the secret (for the hello only). */
export interface PairingTicket {
  ticket: string;
  secret: string;
  /** The ticket's ID (spent along with a pairing code issued with it). */
  jti: string;
}

/** How old a key proof (lm-proof) on /pair or relay.enroll may be. */
export const KEY_PROOF_MAX_AGE_SECONDS = 60;

/**
 * Checks a device's proof that it holds the relay key it brings (/pair, relay.enroll): an lm-proof signed by
 * that key, at most a minute old, for this assistant and this request's nonce. Throws a SignedError.
 */
/** An lm-join's iat is within this of now. */
export const JOIN_MAX_AGE_SECONDS = 120;

export async function checkKeyProof(proof: unknown, want: { did: string; aid: string; nonce: string; nowSeconds: number }): Promise<void> {
  if (typeof proof !== "string") throw new SignedError("bad_signature", "no proof");
  const { claims } = await verify("lm-proof", proof, { now: want.nowSeconds, id: want.did, maxAgeSeconds: KEY_PROOF_MAX_AGE_SECONDS });
  if (claims.did !== want.did || claims.aid !== want.aid || claims.nonce !== want.nonce) throw new SignedError("bad_claims");
}

const sha256 = async (s: string) => new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)));
const b64url = (b: Uint8Array) => Buffer.from(b).toString("base64url");

export class RelayGate implements Gate {
  constructor(
    private readonly d: {
      identity: Identity;
      db: Db;
      devices: Pick<DeviceRegistry, "byDid">;
      /** Whether this key is a friend's assistant we still talk to (friends.md): its pass admits it too. */
      isFriend?: (did: string) => boolean;
      /** Whether this assistant is on account `oh` (its owner's or a guest's): a join for any other is refused. */
      onAccount?: (oh: string) => boolean;
      now?: () => number;
    },
  ) {}

  /** This assistant's key ID. */
  get aid(): string {
    return this.d.identity.id;
  }

  private nowSeconds() {
    return Math.floor((this.d.now ?? Date.now)() / 1000);
  }

  /**
   * A ticket and secret for a QR code: lets one new device pair within 10 minutes, or until `expiresAtMs`
   * (the first-run code's ticket lasts as long as its code).
   */
  async issueTicket(expiresAtMs?: number, opts: { friend?: boolean } = {}): Promise<PairingTicket> {
    const now = this.nowSeconds();
    const exp = expiresAtMs !== undefined ? Math.floor(expiresAtMs / 1000) : now + TICKET_SECONDS;
    // A friend invite's ticket can only make a friend (sessions.ts), and is never a device's.
    const jti = `${opts.friend ? FRIEND_TICKET_PREFIX : ""}${crypto.randomUUID()}`;
    const secret = b64url(crypto.getRandomValues(new Uint8Array(32)));
    this.d.db.query("DELETE FROM relay_tickets WHERE expires_at < ?").run(now);
    this.d.db
      .query("INSERT INTO relay_tickets (jti, expires_at, secret_hash) VALUES (?, ?, ?)")
      .run(jti, exp, b64url(await sha256(secret)));
    const ticket = await sign("lm-ticket", { aid: this.d.identity.id, jti, iat: now, exp }, this.d.identity);
    return { ticket, secret, jti };
  }

  /**
   * The hello of a session admitted by ticket `jti`: true (and the ticket is spent) if `secret` is the QR's.
   * Compared as hashes in constant time.
   */
  async redeemTicket(jti: string, secret: unknown): Promise<boolean> {
    if (typeof secret !== "string" || !secret) return false;
    const row = this.d.db.query("SELECT secret_hash FROM relay_tickets WHERE jti = ? AND expires_at >= ?").get(jti, this.nowSeconds()) as {
      secret_hash: string | null;
    } | null;
    if (!row?.secret_hash) return false;
    const want = Buffer.from(row.secret_hash, "base64url");
    const got = await sha256(secret);
    if (want.length !== got.length || !timingSafeEqual(want, got)) return false;
    // Single use: the first right secret spends it (a racing second hello finds it spent). The row stays,
    // spent, until it expires, so an invite can't be brought back in.
    const spent =
      this.d.db.query("UPDATE relay_tickets SET secret_hash = NULL WHERE jti = ? AND secret_hash IS NOT NULL RETURNING jti").get(jti) !==
      null;
    // A QR with both routes pairs one device: the pairing code that came with this ticket is spent too.
    if (spent) this.d.db.query("DELETE FROM pairing_codes WHERE ticket_jti = ?").run(jti);
    return spent;
  }

  /** Spends an unspent ticket now (a friend invite cancelled, friends.md): false when there was none to spend. */
  spendTicket(jti: string): boolean {
    return (
      this.d.db.query("UPDATE relay_tickets SET secret_hash = NULL WHERE jti = ? AND secret_hash IS NOT NULL RETURNING jti").get(jti) !==
      null
    );
  }

  /** A pass for a paired device's key, sent over the data channel on every connection. */
  issuePass(did: string): Promise<string> {
    const now = this.nowSeconds();
    return sign("lm-pass", { aid: this.d.identity.id, did, iat: now, exp: now + PASS_SECONDS }, this.d.identity);
  }

  /**
   * `peer`: a friend's assistant dialing: only a friend's pass or a friend invite's
   * ticket lets it in, never a device's pass, QR ticket or join. Without it (a relay that doesn't say), as before.
   */
  async admit(did: string, credential: Credential, nowSeconds: number, peer?: "assistant"): Promise<Admission> {
    const aid = this.d.identity.id;
    if (peer && "join" in credential) return { ok: false, code: "rejected" };
    if ("pass" in credential) {
      const { claims } = await verify("lm-pass", credential.pass, { now: nowSeconds, id: aid, expiredGraceSeconds: PASS_GRACE_SECONDS });
      if (claims.aid !== aid || claims.did !== did || typeof claims.exp !== "number") return { ok: false, code: "bad_pass" };
      const device = this.d.devices.byDid(did);
      // Signed by us but the device is gone (removed, or this server's data was reset): it must pair again.
      // A friend's assistant holds a pass the same way, until it's unfriended or blocked.
      if ((!device || device.removed || peer) && !this.d.isFriend?.(did)) return { ok: false, code: "unknown_device" };
      // Expired, within the grace: let in to renew it, and nothing else (sessions.ts). We decide this
      // ourselves; the relay's passExpired only says why it let the pass through.
      return claims.exp <= nowSeconds ? { ok: true, renew: true } : { ok: true };
    }
    if ("join" in credential) {
      // Signed by the device's own key (the proof's), for us, within 120 s, once; the hello brings Apple's token.
      const { claims } = await verify("lm-join", credential.join, { now: nowSeconds, id: did, maxAgeSeconds: JOIN_MAX_AGE_SECONDS });
      const { oh, jti } = claims;
      if (claims.aid !== aid || claims.did !== did || typeof oh !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(oh))
        return { ok: false, code: "bad_pass" };
      if (typeof jti !== "string" || !jti || jti.length > 128) return { ok: false, code: "bad_pass" };
      if (!this.d.onAccount?.(oh)) return { ok: false, code: "account_off" };
      // Once per verifier, kept across restarts until it'd be too old anyway.
      if (!spendOnce(this.d.db, `join:${did}:${jti}`, nowSeconds + JOIN_MAX_AGE_SECONDS * 2, nowSeconds))
        return { ok: false, code: "rejected" };
      return { ok: true, join: oh };
    }
    const { claims } = await verify("lm-ticket", credential.ticket, { now: nowSeconds, id: aid });
    if (claims.aid !== aid || typeof claims.jti !== "string") return { ok: false, code: "bad_pass" };
    const jti = claims.jti;
    if (peer && !jti.startsWith(FRIEND_TICKET_PREFIX)) return { ok: false, code: "rejected" };
    // Counts a try; the ticket is spent only by a hello with the right secret (redeemTicket).
    const tried = this.d.db
      .query(
        "UPDATE relay_tickets SET tries = tries + 1 WHERE jti = ? AND expires_at >= ? AND tries < ? AND secret_hash IS NOT NULL RETURNING jti",
      )
      .get(jti, nowSeconds, TICKET_TRIES);
    return tried ? { ok: true, ticket: jti } : { ok: false, code: "rejected" };
  }
}
