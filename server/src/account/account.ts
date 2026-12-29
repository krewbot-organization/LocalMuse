// The KrewBot account as a hosted assistant sees it (the cloud's protocol):
// its owner's account, the accounts of its guest devices, the devices each admitted, the account log's
// removals, and the checks a device joining through its account, or redeeming an invite, passes. All of it is state
// in the database, never settings.json, so an agent editing settings can't change who owns the assistant.
//
// An account is an Apple ID's (the iPhone and Mac apps) or a Google Account's (the Android app), never both: the rules
// below are the same for either, and only their tokens differ (identity-tokens.ts).
//
// Only a hosted assistant is on an account: a self-hosted one (the Mac server, a container, the CLI) has no
// owner and takes no account joins; its devices pair by code or link and are all equal. Account state a
// self-hosted assistant kept from before accounts became hosted-only is left as it is and never read.
//
// - Owner: the policy's (enforced.account.ownerHash/root/adminKey). Its devices are owner devices: they join
//   with the owner's identity token and an approval chain (or the Apple fallback), or redeem an invite signed in to the
//   owner's account (the invite, made on an owner device, is the approval).
// - Guests: a device that redeemed an invite signed in to another account. Per device: nothing follows the
//   guest's account but its own sign-out and Apple's Stop Using, read from that account's log.
// - The log: signed removals, settings and Apple's own notifications, synced from the accounts service
//   before any join (within account.logMaxAgeSeconds), on wake and on relay reconnect. Joins are refused while it
//   can't be synced (fail closed). The accounts service can only withhold entries, never forge them.
import { decodeProtectedHeader, type JWK } from "jose";
import { logger } from "../core/log.ts";
import type { Db } from "../db/database.ts";
import type { DeviceRegistry, JoinedVia } from "../devices/device-registry.ts";
import type { PublicJwk } from "../protocol/http.ts";
import type { Platform } from "../protocol/models.ts";
import type { Notice } from "../push/notifier.ts";
import { sign, SignedError, verify, type Identity } from "../relay/signed.ts";
import {
  AccountRefusal,
  assistantNonces,
  claimedProvider,
  type CheckedToken,
  type IdentityTokens,
  type Provider,
} from "./identity-tokens.ts";
import { chainApproves } from "./chain.ts";

const log = logger("account");

export const PENDING_JOIN_MINUTES = 60;
export const LOG_MAX_AGE_SECONDS = 60;
/** Log pages read in one sync. */
const MAX_LOG_PAGES = 20;
/** guests/add asked again on `try_later` (another pending), waiting 2, 4, 6, 8 s. */
const GUEST_ADD_TRIES = 5;
const GUEST_ADD_RETRY_MS = 2_000;
/** Removed keys and guests the gateway mirrors at most. */
export const MAX_MIRRORED = 1000;
/** An account-wide removal (Apple's Stop Using): every key admitted before it. */
const EVERY_KEY = "*";

/** The policy's account, hosted only: written by the cloud. */
export interface HostedAccount {
  ownerHash?: string;
  root?: string;
  adminKey?: string;
}

/** A hosted assistant's device: the owner's or a guest's. Self-hosted devices have none. */
export type DeviceRole = "owner" | "guest";

/** Who is redeeming an invite on a hosted assistant: checked before its code is spent, admitted after. */
export interface Invitee {
  token: CheckedToken;
  role: DeviceRole;
  /** The invite's identity token and the device's key: a guest's are forwarded to the cloud (the cloud adds the guest). */
  identityToken: string;
  key: JWK;
}

export interface AccountDeps {
  db: Db;
  devices: DeviceRegistry;
  identity: Identity;
  tokens: IdentityTokens;
  /** settings.json's account.* (timings). */
  settings: () => { pendingJoinMinutes?: number; logMaxAgeSeconds?: number; tokenMaxAgeSeconds?: number };
  /** Hosted: the policy's enforced account; undefined when not hosted (then none of this applies). */
  hosted: () => HostedAccount | undefined;
  cloudUrl: () => string;
  assistantName: () => string;
  /** Pushes to these devices (relay push, kind account-join). */
  push?: (deviceIds: string[], notice: Notice) => void;
  /** Guests or removals changed: the gateway's mirror sends them again (hosted). */
  changed?: () => void;
  fetch?: typeof fetch;
  /** Now, in ms. */
  now?: () => number;
}

interface TrustRow {
  oh: string;
  /** `forgotten`: a self-hosted assistant's, from before accounts became hosted-only; never read. */
  role: "owner" | "guest" | "forgotten";
  root: string | null;
  set_at: number;
  granted_by: string | null;
  log_cursor: string | null;
  log_synced_at: number | null;
  auto_join: number;
  auto_join_iat: number;
}

export interface Trust {
  oh: string;
  role: DeviceRole;
  /** The policy's root, else the account's first device here. */
  root?: string;
  /** A device the Apple fallback admitted here while the policy still names an older root. */
  fallbackRoot?: string;
  autoJoin: boolean;
}

/**
 * What a device hello asks to join with, or redeems an invite with (`grant`, its token only): `idToken`, or Apple's in
 * `apple` (the iPhone and Mac apps), read only without an `idToken`.
 */
export interface JoinProof {
  apple?: unknown;
  idToken?: unknown;
  chain?: unknown;
}

/** The proof's identity token and whose it's to be checked as; undefined without one. */
function identityTokenOf(p: JoinProof): { token: unknown; provider: Provider } | undefined {
  if (p.idToken === undefined || p.idToken === null) return p.apple === undefined ? undefined : { token: p.apple, provider: "apple" };
  const provider = claimedProvider(p.idToken);
  if (!provider) throw new AccountRefusal("bad_token", "neither Apple's nor Google's");
  return { token: p.idToken, provider };
}

export interface AccountStatus {
  /** This assistant's public key. */
  publicJwk: PublicJwk;
  owner?: { oh: string; root?: string; setAt?: number; hosted?: true; autoJoin: boolean };
  /** The accounts of guest devices, whose logs are read for their sign-outs. */
  guests: Array<{ oh: string; grantedAt: number }>;
  devices: Array<{ deviceId: string; name: string; oh: string; joinedVia: JoinedVia; joinIat?: number }>;
  log: Array<{ oh: string; cursor?: string; syncedAt?: number }>;
  removed: number;
}

export class Account {
  /** Joins waiting for approval: by device key, the token checked when it asked. */
  private pending = new Map<string, { oh: string; hash: string; until: number }>();
  private syncing = new Map<string, Promise<boolean>>();

  constructor(private readonly d: AccountDeps) {}

  private nowSeconds() {
    return Math.floor((this.d.now ?? Date.now)() / 1000);
  }

  private row(oh: string): TrustRow | undefined {
    return (this.d.db.query("SELECT * FROM account_trust WHERE oh = ?").get(oh) as TrustRow | null) ?? undefined;
  }

  private ensureRow(oh: string, role: TrustRow["role"], root?: string): void {
    this.d.db
      .query("INSERT INTO account_trust (oh, role, root, set_at) VALUES (?, ?, ?, ?) ON CONFLICT(oh) DO NOTHING")
      .run(oh, role, root ?? null, this.nowSeconds());
  }

  /** Whether this assistant is hosted, so on an account at all. */
  get hosted(): boolean {
    return !!this.d.hosted();
  }

  /** The owner: the policy's, hosted only. */
  owner(): Trust | undefined {
    const hosted = this.d.hosted();
    if (!hosted?.ownerHash) return undefined;
    const row = this.row(hosted.ownerHash);
    const local = row?.role === "owner" ? (row.root ?? undefined) : undefined;
    const root = hosted.root ?? local;
    return {
      oh: hosted.ownerHash,
      role: "owner",
      ...(root ? { root } : {}),
      ...(local && local !== root ? { fallbackRoot: local } : {}),
      // On until the account's log says otherwise (a setting entry dates it).
      autoJoin: !row || row.auto_join_iat === 0 || row.auto_join === 1,
    };
  }

  /** The account `oh` as this hosted assistant trusts it: its owner, or a guest device's; undefined otherwise. */
  trust(oh: string): Trust | undefined {
    const owner = this.owner();
    if (owner?.oh === oh) return owner;
    if (!this.hosted) return undefined;
    return this.row(oh)?.role === "guest" ? { oh, role: "guest", autoJoin: false } : undefined;
  }

  /**
   * A device's role here; undefined on a self-hosted assistant, where every device is equal. A
   * guest's device came in through another account than the owner's. One with no account (paired before
   * accounts, or moved here with its assistant) is the owner's, as it was.
   */
  roleOf(device: { account?: string }): DeviceRole | undefined {
    if (!this.hosted) return undefined;
    const owner = this.owner();
    return device.account && owner && device.account !== owner.oh ? "guest" : "owner";
  }

  /** Whose Mac a device's turns use (security #15): a guest's own account, else the owner's (MacBridge OWNER, ""). */
  macAccount(device: { account?: string }): string {
    return this.roleOf(device) === "guest" ? device.account! : "";
  }

  private trusted(): Trust[] {
    const owner = this.owner();
    if (!this.hosted) return [];
    const guests = (this.d.db.query("SELECT oh FROM account_trust WHERE role = 'guest'").all() as { oh: string }[]).map((r) =>
      this.trust(r.oh)!,
    );
    return [...(owner ? [owner] : []), ...guests];
  }

  /**
   * When `did` was removed from account `oh` (seconds): its own removal or (`everyKey`, for a join) an account-wide
   * one, the later. An approval's signer is checked against its own removals only.
   */
  removedAt(oh: string, did: string, everyKey = true): number | undefined {
    const r = this.d.db
      .query("SELECT MAX(removed_at) AS at FROM account_removals WHERE oh = ? AND did IN (?, ?)")
      .get(oh, did, everyKey ? EVERY_KEY : did) as { at: number | null };
    return r.at ?? undefined;
  }

  status(): AccountStatus {
    const owner = this.owner();
    const ownerRow = owner ? this.row(owner.oh) : undefined;
    const guests = this.hosted
      ? (this.d.db.query("SELECT * FROM account_trust WHERE role = 'guest' ORDER BY set_at").all() as TrustRow[])
      : [];
    const rows = [...(ownerRow ? [ownerRow] : []), ...guests];
    return {
      publicJwk: this.d.identity.publicJwk as PublicJwk,
      ...(owner
        ? {
            owner: {
              oh: owner.oh,
              ...(owner.root ? { root: owner.root } : {}),
              ...(ownerRow ? { setAt: ownerRow.set_at } : {}),
              hosted: true as const,
              autoJoin: owner.autoJoin,
            },
          }
        : {}),
      guests: guests.map((g) => ({ oh: g.oh, grantedAt: g.set_at })),
      devices: this.hosted ? this.d.devices.accountDevices() : [],
      log: rows.map((r) => ({
        oh: r.oh,
        ...(r.log_cursor ? { cursor: r.log_cursor } : {}),
        ...(r.log_synced_at ? { syncedAt: r.log_synced_at } : {}),
      })),
      removed: this.hosted ? (this.d.db.query("SELECT COUNT(*) AS n FROM account_removals").get() as { n: number }).n : 0,
    };
  }

  // ---- joins ----

  /**
   * A device joining through its owner's account (its relay connect carried an lm-join for `oh`; its hello `join`).
   * Hosted only, the owner's account only. Throws an AccountRefusal with the code the device is told;
   * resolves with the token's iat (a tokenless join: now) once it may be admitted. The device cap is checked before, by the session.
   */
  async admitJoin(j: {
    did: string;
    key: JWK;
    oh: string;
    join: JoinProof;
    name: string;
    platform: Platform;
  }): Promise<{ joinIat: number; announce?: true }> {
    if (this.owner()?.oh !== j.oh) throw new AccountRefusal("account_off");
    if (!(await this.fresh(j.oh))) throw new AccountRefusal("log_unavailable");
    // As the log left it (a setting).
    const trust = this.owner();
    if (trust?.oh !== j.oh) throw new AccountRefusal("account_off");
    const s = this.d.settings();
    const maxAge = s.tokenMaxAgeSeconds ?? 600;
    const pendingFor = (s.pendingJoinMinutes ?? PENDING_JOIN_MINUTES) * 60;
    const now = this.nowSeconds();
    const p = this.pending.get(j.did);
    const waiting = p && p.oh === j.oh && p.until >= now ? p : undefined;
    // An approved owner device (the root, or its chain approves it) joins on its key alone, no fresh identity token
    // (a server bought, or added, long after it signed in joins with no sheet). Any removal of its key (its own, or an
    // account-wide one), or of any key in its chain (whatever a link's date says), sends it back to a
    // fresh sign-in. Every other join still needs the token.
    const given = identityTokenOf(j.join);
    if (!given) {
      if (this.removedAt(j.oh, j.did) !== undefined) throw new AccountRefusal("removed_key");
      const approvedKey =
        j.did === trust.root ||
        j.did === trust.fallbackRoot ||
        (await chainApproves(j.join.chain, { ...this.chainCheck(j.oh, trust, j.did), strict: true }));
      if (approvedKey) {
        this.pending.delete(j.did);
        return { joinIat: now, ...((await this.newByAdmin(j, maxAge)) ? { announce: true as const } : {}) };
      }
    }
    // The account's identity token otherwise (the purchase-made accounts, which joined without one, are gone),
    // made for this assistant.
    if (!given) throw new AccountRefusal("bad_token", "no token");
    const { token, provider } = given;
    const nonce = await assistantNonces(j.key, this.d.identity.id, provider);
    // The token is this key's (its nonce): spent by this device on a join whose session closed before it was added
    // (a wake, the app's retry), it's this device's again, never another's (a replay is someone else's).
    const spender = j.did;
    let t: CheckedToken;
    try {
      t = await this.d.tokens.check(token, { provider, nonce, oh: j.oh, purpose: "join", spender });
    } catch (err) {
      // The token it asked for approval with stays good while its join waits (up to an hour).
      if (!(err instanceof AccountRefusal) || err.code !== "not_fresh" || !waiting) throw err;
      t = await this.d.tokens.check(token, { provider, nonce, oh: j.oh, purpose: "join", maxAgeSeconds: pendingFor + maxAge, spender });
      if (t.hash !== waiting.hash) throw err;
    }
    const removed = this.removedAt(j.oh, j.did);
    if (removed !== undefined && removed >= t.iat) throw new AccountRefusal("removed_key");
    // A removed key isn't approved by having been the root or by its old chain, only by a link made after its
    // removal; nor by automatic join: it waits for an Allow from another approved device. The Apple fallback
    // (no owner device left) still admits it.
    const own = this.removedAt(j.oh, j.did, false);
    const fallback = this.appleFallback(trust);
    const approved =
      (own === undefined && (j.did === trust.root || j.did === trust.fallbackRoot)) ||
      fallback ||
      (await chainApproves(j.join.chain, this.chainCheck(j.oh, trust, j.did)));
    if (!approved && (own !== undefined || !trust.autoJoin)) {
      // It comes back with its chain and the token it last asked with; one card per waiting device.
      this.pending.set(j.did, { oh: j.oh, hash: t.hash, until: waiting?.until ?? now + pendingFor });
      if (!waiting) this.tell(j.oh, j, provider);
      throw new AccountRefusal("approval_needed");
    }
    // The first device, or the Apple fallback's: the account's root here until the policy names one.
    if (fallback && j.did !== trust.root) {
      this.ensureRow(j.oh, "owner");
      this.d.db.query("UPDATE account_trust SET root = ? WHERE oh = ?").run(j.did, j.oh);
      log.info(trust.root ? "the Apple fallback admitted an owner device" : "the account's first device joined");
    }
    // The fallback's device starts afresh, as the cloud's: its own removal no longer counts against it.
    if (fallback && own !== undefined) {
      this.d.db.query("DELETE FROM account_removals WHERE oh = ? AND did = ?").run(j.oh, j.did);
      this.d.changed?.();
    }
    this.d.tokens.use(t, "join", pendingFor + maxAge, spender);
    this.pending.delete(j.did);
    if (!approved) this.tell(j.oh, j); // automatic join: the account's other devices hear of it
    // The cloud's automatic join (its admin key approved the device just now): announced once it's added (announceJoin).
    return { joinIat: t.iat, ...((await this.newByAdmin(j, maxAge)) ? { announce: true as const } : {}) };
  }

  /** A device the cloud let in by automatic join was added here: the account's other devices hear of it. */
  announceJoin(oh: string, j: { did: string; name: string; platform: Platform }): void {
    this.tell(oh, j);
  }

  /**
   * A device new here whose own approval the account's admin key signed within `maxAgeSeconds` (a join's identity token
   * is as fresh): the cloud let it in by automatic join just now, so the account's other devices hear of it, once.
   * A device already here is reconnecting; an older approval is a device the account had long before (another
   * assistant of the account, a hosted server rebuilt empty).
   */
  private async newByAdmin(j: { did: string; join: JoinProof }, maxAgeSeconds: number): Promise<boolean> {
    const admin = this.d.hosted()?.adminKey;
    const last = Array.isArray(j.join.chain) ? j.join.chain.at(-1) : undefined;
    const here = this.d.devices.byDid(j.did);
    if (!admin || typeof last !== "string" || (here && !here.removed)) return false;
    try {
      return (await verify("lm-approve", last, { now: this.nowSeconds(), maxAgeSeconds })).keyId === admin;
    } catch (err) {
      if (err instanceof SignedError) return false;
      throw err;
    }
  }

  /**
   * The first device and the Apple fallback: the owner's fresh Apple sign-in alone admits a device when no
   * owner device is left here (guests don't count) and the account's root, if any, was removed. A root still unremoved
   * (lost, say) is the cloud's to replace: it names the new root in the policy, or approves with the admin key.
   * (Named for Apple, as the cloud's protocol does; a Google account's works the same.)
   */
  private appleFallback(owner: Trust): boolean {
    if (this.d.devices.accountDevices().some((x) => x.oh === owner.oh)) return false;
    const roots = [owner.root, owner.fallbackRoot].filter((r): r is string => !!r);
    return roots.every((r) => this.removedAt(owner.oh, r, false) !== undefined);
  }

  /**
   * One card per joining device on the account's devices here (deduplicated by the joining key): it waits for an Allow,
   * signed in with `asks`, or (without) it joined.
   */
  private tell(oh: string, j: { did: string; name: string; platform: Platform }, asks?: Provider) {
    const to = this.d.devices
      .accountDevices()
      .filter((x) => x.oh === oh)
      .map((x) => x.deviceId);
    if (!to.length || !this.d.push) return;
    const name = this.d.assistantName();
    this.d.push(to, {
      title: name, // notifications carry the assistant's own name
      body: asks
        ? `${j.name} signed in with your ${asks === "google" ? "Google Account" : "Apple ID"} and wants to join ${name}. Allow?`
        : `${j.name} signed in to your KrewBot account and joined ${name}.`,
      kind: "account-join",
      collapseId: `join:${j.did.slice(0, 16)}`,
      join: { did: j.did, name: j.name, platform: j.platform, oh, ...(asks ? {} : { joined: true }) },
    });
  }

  // ---- invites ----

  /**
   * A device redeeming an invite code on this hosted assistant: its fresh sign-in for its own key (the hello's
   * `grant`), checked before the code is spent. The owner's account makes an owner device (the invite, made on
   * an owner device, is the approval); any other a guest device. `sign_in_needed` without one.
   */
  async checkInvite(key: JWK, proof: unknown): Promise<Invitee> {
    const given = proof && typeof proof === "object" ? identityTokenOf(proof as JoinProof) : undefined;
    if (!given) throw new AccountRefusal("sign_in_needed");
    const { provider } = given;
    const nonce = await assistantNonces(key, this.d.identity.id, provider);
    const token = await this.d.tokens.check(given.token, { provider, nonce, purpose: "invite" });
    const owner = this.owner();
    return { token, role: owner && token.oh !== owner.oh ? "guest" : "owner", identityToken: String(given.token), key };
  }

  /**
   * The invite's device is paired: it counts as come in through its account (the owner's, or a guest's, whose
   * email the owner's devices are shown). A refusal when the token was taken meanwhile (the pairing stands).
   */
  admitInvite(deviceId: string, who: Invitee): void {
    this.d.tokens.use(who.token, "invite");
    const { oh, iat } = who.token;
    if (who.role === "guest") {
      this.ensureRow(oh, "guest");
      this.d.db.query("UPDATE account_trust SET role = 'guest' WHERE oh = ? AND role = 'forgotten'").run(oh);
      this.d.devices.setGuestEmail(deviceId, who.token.email, who.token.emailPrivate);
    }
    this.d.devices.setAccount(deviceId, { oh, joinedVia: "invite", joinIat: iat });
    log.info(who.role === "guest" ? "a guest device redeemed an invite" : "an owner device redeemed an invite");
    this.d.changed?.();
    if (who.role === "guest") void this.addGuest(oh, who.identityToken, who.key).then(() => this.sync(oh));
  }

  /**
   * Audit 31: the cloud lets a guest's account log be read here only once it has recorded the guest itself, from the
   * guest's own invite sign-in, which this assistant forwards under its lm-guest (the cloud's protocol).
   * 503 `try_later`: another of this assistant's is pending, so again shortly. False when it didn't get through.
   */
  private async addGuest(oh: string, identityToken: string, device: JWK): Promise<boolean> {
    for (let attempt = 1; attempt <= GUEST_ADD_TRIES; attempt++) {
      try {
        const add = await sign(
          "lm-guest",
          { aid: this.d.identity.id, oh, iat: this.nowSeconds(), nonce: crypto.randomUUID() },
          this.d.identity,
        );
        const res = await (this.d.fetch ?? fetch)(new URL("/v1/account/guests/add", this.d.cloudUrl()), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ add, identityToken, device }),
          signal: AbortSignal.timeout(30_000),
        });
        // 202: still with the admin, which finishes it; the log is read again on the next sync.
        if (res.ok) return true;
        if (res.status !== 503) {
          log.warn("the cloud didn't record a guest", { status: res.status, reason: await res.text().catch(() => "") });
          return false;
        }
      } catch (err) {
        log.warn("couldn't ask the cloud to record a guest", { error: String(err) });
      }
      if (attempt < GUEST_ADD_TRIES) await Bun.sleep(GUEST_ADD_RETRY_MS * attempt);
    }
    return false;
  }

  /** A guest's account with no device left here is no longer read (per device). */
  dropUnusedGuests(): void {
    if (!this.hosted) return;
    const left = this.d.db
      .query(
        "DELETE FROM account_trust WHERE role = 'guest' AND oh NOT IN (SELECT account FROM devices WHERE removed_at IS NULL AND account IS NOT NULL) RETURNING oh",
      )
      .all() as { oh: string }[];
    if (left.length) this.d.changed?.();
  }

  /** The keys removed from trusted accounts and the guests' hashes, for the gateway's mirror. */
  mirror(): { removed: string[]; guests: string[] } {
    if (!this.hosted) return { removed: [], guests: [] };
    const removed = (
      this.d.db
        .query("SELECT DISTINCT did FROM account_removals WHERE did != ? ORDER BY removed_at DESC LIMIT ?")
        .all(EVERY_KEY, MAX_MIRRORED) as { did: string }[]
    ).map((r) => r.did);
    const guests = (this.d.db.query("SELECT oh FROM account_trust WHERE role = 'guest' LIMIT ?").all(MAX_MIRRORED) as { oh: string }[]).map(
      (r) => r.oh,
    );
    return { removed, guests };
  }

  // ---- the account log ----

  /** Synced within account.logMaxAgeSeconds, or synced now. */
  private async fresh(oh: string): Promise<boolean> {
    const at = this.row(oh)?.log_synced_at;
    const maxAge = this.d.settings().logMaxAgeSeconds ?? LOG_MAX_AGE_SECONDS;
    if (at && this.nowSeconds() - at <= maxAge) return true;
    return this.sync(oh);
  }

  /** Syncs every trusted account's log (on wake/resume, relay reconnect). Hosted only. */
  async syncAll(): Promise<void> {
    await Promise.all(this.trusted().map((t) => this.sync(t.oh)));
  }

  /** Reads `oh`'s new log entries from the accounts service and applies them. False when it couldn't. */
  sync(oh: string): Promise<boolean> {
    const running = this.syncing.get(oh);
    if (running) return running;
    const p = this.read(oh).finally(() => this.syncing.delete(oh));
    this.syncing.set(oh, p);
    return p;
  }

  private async read(oh: string): Promise<boolean> {
    const trust = this.trust(oh);
    if (!trust) return false;
    this.ensureRow(oh, trust.role);
    let cursor = this.row(oh)?.log_cursor ?? undefined;
    try {
      for (let page = 0; page < MAX_LOG_PAGES; page++) {
        const read = await sign(
          "lm-logread",
          { aid: this.d.identity.id, oh, iat: this.nowSeconds(), nonce: crypto.randomUUID() },
          this.d.identity,
        );
        const res = await (this.d.fetch ?? fetch)(new URL("/v1/account/log", this.d.cloudUrl()), {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ read, ...(cursor ? { after: cursor } : {}) }),
          signal: AbortSignal.timeout(15_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const body = (await res.json()) as { entries?: unknown; cursor?: unknown };
        if (!Array.isArray(body.entries) || (body.cursor !== undefined && typeof body.cursor !== "string")) throw new Error("bad answer");
        for (const e of body.entries)
          await this.apply(oh, e).catch((err) => log.warn("an account log entry failed", { error: String(err) }));
        const next = typeof body.cursor === "string" ? body.cursor : cursor;
        if (next) this.d.db.query("UPDATE account_trust SET log_cursor = ? WHERE oh = ?").run(next, oh);
        if (!body.entries.length || next === cursor) break;
        cursor = next;
      }
    } catch (err) {
      log.warn("couldn't sync the account log", { error: String(err) });
      return false;
    }
    this.d.db.query("UPDATE account_trust SET log_synced_at = ? WHERE oh = ?").run(this.nowSeconds(), oh);
    return true;
  }

  /**
   * One log entry: an lm-acctlog signed by a device of the account, or Apple's own notification (op `apple`). A
   * guest's account is read only for its devices' own sign-outs and Apple's Stop Using: it has no chain here. Google
   * sends none of its own yet: a Google account's devices leave by their own sign-out or removal.
   */
  async apply(oh: string, entry: unknown): Promise<void> {
    if (typeof entry !== "string") return;
    const trust = this.trust(oh);
    if (!trust) return;
    let alg: unknown;
    try {
      alg = decodeProtectedHeader(entry).alg;
    } catch {
      return;
    }
    if (alg === "RS256") {
      // Apple's Stop Using or a deleted Apple ID: every device of the account admitted before it goes.
      const n = await this.d.tokens.notification(entry);
      if (!n || n.oh !== oh) return;
      for (const did of this.d.devices
        .accountDevices()
        .filter((x) => x.oh === oh)
        .map((x) => this.d.devices.didOf(x.deviceId)))
        if (did) this.addRemoval(oh, did, n.at);
      this.addRemoval(oh, EVERY_KEY, n.at);
      this.dropDevices(oh, n.at);
      return;
    }
    let claims: Record<string, unknown>;
    let signer: string;
    try {
      ({ claims, keyId: signer } = await verify("lm-acctlog", entry, { now: this.nowSeconds() }));
    } catch (err) {
      if (err instanceof SignedError) return log.info("an account log entry didn't verify", { code: err.code });
      throw err;
    }
    const { op, did, value, iat } = claims;
    if (claims.oh !== oh || typeof iat !== "number") return;
    const self = op === "remove" && did === signer;
    // Judged by its place in the log, never its iat: entries are applied in the log's order, so a signer removed
    // by an earlier entry (and not approved again since) is cut off, whatever date it signs.
    if (!self && (trust.role !== "owner" || !(await chainApproves(claims.chain ?? [], this.chainCheck(oh, trust, signer))))) return;
    if (op === "remove" && typeof did === "string") {
      this.addRemoval(oh, did, iat);
      this.dropDevices(oh, iat, did);
    } else if (op === "setting" && value && typeof value === "object" && typeof (value as { autoJoin?: unknown }).autoJoin === "boolean") {
      this.d.db
        .query("UPDATE account_trust SET auto_join = ?, auto_join_iat = ? WHERE oh = ? AND auto_join_iat < ?")
        .run((value as { autoJoin: boolean }).autoJoin ? 1 : 0, iat, oh, iat);
    }
    // `forget` was for self-hosted assistants only: a hosted one is removed by an admin.
  }

  /**
   * Devices → Remove of an owner device that came in through the account: its key is removed here
   * too, at once (as the account's signed removal the app files will say when the log is next read), so it can't
   * join back on its key alone, nor wake the assistant (the gateway's mirror).
   */
  removedHere(device: { id: string; account?: string; joinedVia?: JoinedVia }): void {
    const owner = this.owner();
    const did = this.d.devices.didOf(device.id);
    if (!owner || device.account !== owner.oh || device.joinedVia !== "account" || !did) return;
    this.addRemoval(owner.oh, did, this.nowSeconds());
  }

  private addRemoval(oh: string, did: string, at: number) {
    this.d.db
      .query(
        "INSERT INTO account_removals (oh, did, removed_at) VALUES (?, ?, ?) ON CONFLICT(oh, did) DO UPDATE SET removed_at = MAX(removed_at, excluded.removed_at)",
      )
      .run(oh, did, at);
    this.d.changed?.();
  }

  /** Removes devices admitted through `oh` (admitted by `before`, with key `did`). */
  private dropDevices(oh: string, before?: number, did?: string) {
    const n = this.d.devices.removeAccountDevices(oh, { before, did });
    if (n) log.info("devices left with their account", { n });
  }

  private chainCheck(oh: string, trust: Trust, did: string) {
    const hosted = this.d.hosted();
    return {
      oh,
      root: trust.root,
      ...(trust.fallbackRoot ? { otherRoot: trust.fallbackRoot } : {}),
      did,
      removedAt: (signer: string) => this.removedAt(oh, signer, false),
      ...(hosted?.adminKey ? { adminKey: hosted.adminKey } : {}),
      nowSeconds: this.nowSeconds(),
    };
  }
}
