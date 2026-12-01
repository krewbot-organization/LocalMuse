// The KrewBot account as an assistant sees it (the cloud's apple-sign-in-spec.md §3–§8, D152–D184): which Apple
// accounts it trusts (its owner, and guests a code pairing granted), the devices each admitted, the account log's
// removals, and the checks a device joining through its account passes. All of it is state in the database, never
// settings.json (D184), so an agent editing settings can't change who owns the assistant.
//
// - Owner: set by the host Mac (account.setOwner, §6) or, hosted, by the policy (enforced.account.ownerHash/root).
// - Guests (D182): an account recorded by a code pairing made on a device signed in to it (§5.3).
// - The log (§7, D171): signed removals, forgets, settings and Apple's own notifications, synced from the accounts
//   service before any join (within account.logMaxAgeSeconds), on wake and on relay reconnect. Joins are refused
//   while it can't be synced (fail closed). The accounts service can only withhold entries, never forge them.
import { decodeProtectedHeader, type JWK } from "jose";
import { logger } from "../core/log.ts";
import type { Db } from "../db/database.ts";
import type { DeviceRegistry, JoinedVia } from "../devices/device-registry.ts";
import type { PublicJwk } from "../protocol/http.ts";
import type { Platform } from "../protocol/models.ts";
import type { Notice } from "../push/notifier.ts";
import { keyId, sign, SignedError, verify, type Identity } from "../relay/signed.ts";
import { AccountRefusal, joinNonce, type AppleTokens, type CheckedToken } from "./apple.ts";
import { chainApproves } from "./chain.ts";

const log = logger("account");

export const PENDING_JOIN_MINUTES = 60;
export const LOG_MAX_AGE_SECONDS = 60;
/** Log pages read in one sync. */
const MAX_LOG_PAGES = 20;
/** Removed keys and guests the gateway mirrors at most. */
export const MAX_MIRRORED = 1000;
/** An account-wide removal (Apple's Stop Using, D168): every key admitted before it. */
const EVERY_KEY = "*";

/** The policy's account, hosted only (§6, D183): written by the admin pod. */
export interface HostedAccount {
  ownerHash?: string;
  root?: string;
  adminKey?: string;
  /** D190: the owner's account was made by a KrewBot Cloud purchase: it has no Apple ID to sign in with. */
  purchase?: true;
}

export interface AccountDeps {
  db: Db;
  devices: DeviceRegistry;
  identity: Identity;
  tokens: AppleTokens;
  /** settings.json's account.* (timings). */
  settings: () => { pendingJoinMinutes?: number; logMaxAgeSeconds?: number; tokenMaxAgeSeconds?: number };
  /** Hosted: the policy's enforced account; undefined when not hosted. */
  hosted: () => HostedAccount | undefined;
  cloudUrl: () => string;
  relayUrl: () => string | undefined;
  assistantName: () => string;
  /** Pushes to these devices (§8: relay push, kind account-join). */
  push?: (deviceIds: string[], notice: Notice) => void;
  /** Guests or removals changed: the gateway's mirror sends them again (hosted). */
  changed?: () => void;
  fetch?: typeof fetch;
  /** Now, in ms. */
  now?: () => number;
}

interface TrustRow {
  oh: string;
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
  role: "owner" | "guest";
  root?: string;
  autoJoin: boolean;
  hosted?: true;
  /** D190: hosted, and its account has no Apple ID (a purchase made it). */
  purchase?: true;
}

/** What a device hello asks to join with (§5.2) or grant with (§5.3). */
export interface JoinProof {
  apple?: unknown;
  chain?: unknown;
}

export interface AccountStatus {
  /** This assistant's public key (D185): the host puts it on the account by it. */
  publicJwk: PublicJwk;
  owner?: { oh: string; root?: string; setAt?: number; hosted?: true; autoJoin: boolean };
  forgotten?: true;
  guests: Array<{ oh: string; root?: string; grantedAt: number; grantedBy?: string; autoJoin: boolean }>;
  devices: Array<{ deviceId: string; name: string; oh: string; joinedVia: JoinedVia; joinIat?: number }>;
  log: Array<{ oh: string; cursor?: string; syncedAt?: number }>;
  removed: number;
}

export class Account {
  /** Joins waiting for approval (§8, D172): by device key, the token checked when it asked. */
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

  /** Whether account `oh` is a guest here (D182): shared with, not the owner. */
  isGuest(oh: string | undefined): boolean {
    return !!oh && this.row(oh)?.role === "guest";
  }

  /** The owner: the policy's when hosted, else the host Mac's binding. */
  owner(): Trust | undefined {
    const hosted = this.d.hosted();
    if (hosted) {
      if (!hosted.ownerHash) return undefined;
      const row = this.row(hosted.ownerHash);
      const root = hosted.root ?? row?.root ?? undefined;
      return {
        oh: hosted.ownerHash,
        role: "owner",
        ...(root ? { root } : {}),
        autoJoin: row?.auto_join === 1,
        hosted: true,
        ...(hosted.purchase ? { purchase: true as const } : {}),
      };
    }
    const row = this.d.db.query("SELECT * FROM account_trust WHERE role = 'owner'").get() as TrustRow | null;
    return row ? { oh: row.oh, role: "owner", ...(row.root ? { root: row.root } : {}), autoJoin: row.auto_join === 1 } : undefined;
  }

  /** The account `oh` as this assistant trusts it: its owner or a guest; undefined otherwise (forgotten too). */
  trust(oh: string): Trust | undefined {
    const owner = this.owner();
    if (owner?.oh === oh) return owner;
    const row = this.row(oh);
    if (row?.role !== "guest") return undefined;
    return { oh, role: "guest", ...(row.root ? { root: row.root } : {}), autoJoin: row.auto_join === 1 };
  }

  private trusted(): Trust[] {
    const owner = this.owner();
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

  // ---- owner binding (§6, host Mac only) ----

  /**
   * The host Mac binds its assistant to its account with its own sign-in token (D185: one Apple sheet): nonce
   * JOIN_NONCE(the Mac's device key `key`), since only the host reaches this (the internal listener), and the Mac's
   * own chain (empty when it's the account's first device; then its key is the root). A new account removes every
   * device that joined through the old one (D175).
   */
  async setOwner(apple: unknown, chain: string[], key: JWK): Promise<AccountStatus> {
    if (this.d.hosted()) throw new AccountRefusal("account_off", "A hosted assistant's owner is set by its policy");
    const t = await this.d.tokens.check(apple, { nonce: await joinNonce(key), purpose: "owner" });
    const did = await keyId(key);
    const root = chain.length ? await this.firstSigner(chain) : did;
    if (!root || !(await chainApproves(chain, this.chainCheck(t.oh, root, did))))
      throw new AccountRefusal("approval_needed", "This Mac's approval chain doesn't check out");
    this.d.tokens.use(t, "owner");
    const before = this.owner();
    if (before && before.oh !== t.oh) this.dropDevices(before.oh, "account");
    this.d.db.transaction(() => {
      this.d.db.query("DELETE FROM account_trust WHERE role IN ('owner', 'forgotten') OR oh = ?").run(t.oh);
      this.d.db.query("INSERT INTO account_trust (oh, role, root, set_at) VALUES (?, 'owner', ?, ?)").run(t.oh, root, this.nowSeconds());
    })();
    const host = this.d.devices.list().find((x) => x.isHost);
    if (host) this.d.devices.setAccount(host.id, { oh: t.oh, joinedVia: "host", joinIat: t.iat });
    log.info("this assistant is on its owner's account now");
    void this.sync(t.oh);
    return this.status();
  }

  /** "Remove {name} from account" (D160): no owner; devices already paired keep working. */
  clearOwner(): AccountStatus {
    if (this.d.hosted()) throw new AccountRefusal("account_off", "A hosted assistant's owner is set by its policy");
    this.d.db.query("DELETE FROM account_trust WHERE role IN ('owner', 'forgotten')").run();
    return this.status();
  }

  /**
   * The aid-signed lm-acctadd {aid, oh, name, relayUrl, place, iat, nonce} the app forwards to the accounts service
   * with its own token (D136: the token never reaches this server). `shared`: for a device that shares this
   * assistant through a code grant, its own account (D185), `place: "shared"` unless it's the owner's.
   */
  async registration(shared?: string): Promise<string> {
    const owner = this.owner();
    const oh = shared ?? owner?.oh;
    if (!oh || (shared !== undefined && !this.trust(shared))) throw new AccountRefusal("account_off", "This assistant isn't on an account");
    const relayUrl = this.d.relayUrl();
    return sign(
      "lm-acctadd",
      {
        aid: this.d.identity.id,
        oh,
        name: this.d.assistantName(),
        ...(relayUrl ? { relayUrl } : {}),
        place: oh !== owner?.oh ? "shared" : owner.hosted ? "hosted" : "mac",
        iat: this.nowSeconds(),
        nonce: crypto.randomUUID(),
      },
      this.d.identity,
    );
  }

  status(): AccountStatus {
    const owner = this.owner();
    const ownerRow = owner ? this.row(owner.oh) : undefined;
    const guests = this.d.db.query("SELECT * FROM account_trust WHERE role = 'guest' ORDER BY set_at").all() as TrustRow[];
    const forgotten = this.d.db.query("SELECT 1 FROM account_trust WHERE role = 'forgotten'").get() !== null;
    const rows = [...(ownerRow ? [ownerRow] : []), ...guests];
    return {
      publicJwk: this.d.identity.publicJwk as PublicJwk,
      ...(owner
        ? {
            owner: {
              oh: owner.oh,
              ...(owner.root ? { root: owner.root } : {}),
              ...(ownerRow ? { setAt: ownerRow.set_at } : {}),
              ...(owner.hosted ? { hosted: true as const } : {}),
              autoJoin: owner.autoJoin,
            },
          }
        : {}),
      ...(forgotten && !owner ? { forgotten: true as const } : {}),
      guests: guests.map((g) => ({
        oh: g.oh,
        ...(g.root ? { root: g.root } : {}),
        grantedAt: g.set_at,
        ...(g.granted_by ? { grantedBy: g.granted_by } : {}),
        autoJoin: g.auto_join === 1,
      })),
      devices: this.d.devices.accountDevices(),
      log: rows.map((r) => ({
        oh: r.oh,
        ...(r.log_cursor ? { cursor: r.log_cursor } : {}),
        ...(r.log_synced_at ? { syncedAt: r.log_synced_at } : {}),
      })),
      removed: (this.d.db.query("SELECT COUNT(*) AS n FROM account_removals").get() as { n: number }).n,
    };
  }

  // ---- joins (§5.2) ----

  /**
   * A device joining through its account (its relay connect carried an lm-join for `oh`; its hello `join`). Throws
   * an AccountRefusal with the code the device is told; resolves with the token's iat once it may be admitted.
   * The device cap (D59) is checked before, by the session.
   */
  async admitJoin(j: {
    did: string;
    key: JWK;
    oh: string;
    join: JoinProof;
    name: string;
    platform: Platform;
  }): Promise<{ joinIat: number }> {
    if (!this.trust(j.oh)) throw new AccountRefusal("account_off");
    if (!(await this.fresh(j.oh))) throw new AccountRefusal("log_unavailable");
    // As the log left it (a forget, a setting).
    const trust = this.trust(j.oh);
    if (!trust) throw new AccountRefusal("account_off");
    const s = this.d.settings();
    const maxAge = s.tokenMaxAgeSeconds ?? 600;
    const pendingFor = (s.pendingJoinMinutes ?? PENDING_JOIN_MINUTES) * 60;
    const now = this.nowSeconds();
    const p = this.pending.get(j.did);
    const waiting = p && p.oh === j.oh && p.until >= now ? p : undefined;
    // D190: an account a purchase made has no Apple ID: its devices bring no token, and only their key and approval
    // count. The lm-join is the device's own signature, so nothing else may let one in: not the first-device rule,
    // not autoJoin (both lean on Apple's token saying whose device it is).
    if (trust.purchase && j.join.apple === undefined) {
      if (this.removedAt(j.oh, j.did) !== undefined) throw new AccountRefusal("removed_key");
      const ok = j.did === trust.root || (await chainApproves(j.join.chain, this.chainCheck(j.oh, trust.root, j.did)));
      if (!ok) {
        if (!waiting) this.tell(j.oh, j, false);
        this.pending.set(j.did, { oh: j.oh, hash: "", until: waiting?.until ?? now + pendingFor });
        throw new AccountRefusal("approval_needed");
      }
      this.pending.delete(j.did);
      // Approved by another device or the cloud (a restore): the account's devices here hear of it (D162).
      if (j.did !== trust.root) this.tell(j.oh, j, true);
      return { joinIat: now };
    }
    const nonce = await joinNonce(j.key);
    let t: CheckedToken;
    try {
      t = await this.d.tokens.check(j.join.apple, { nonce, oh: j.oh, purpose: "join" });
    } catch (err) {
      // The token it asked for approval with stays good while its join waits (D184: up to an hour).
      if (!(err instanceof AccountRefusal) || err.code !== "not_fresh" || !waiting) throw err;
      t = await this.d.tokens.check(j.join.apple, { nonce, oh: j.oh, purpose: "join", maxAgeSeconds: pendingFor + maxAge });
      if (t.hash !== waiting.hash) throw err;
    }
    const removed = this.removedAt(j.oh, j.did);
    if (removed !== undefined && removed >= t.iat) throw new AccountRefusal("removed_key");
    const firstHosted = !trust.root && !!trust.hosted && !this.d.devices.accountDevices().some((x) => x.oh === j.oh);
    const approved = j.did === trust.root || firstHosted || (await chainApproves(j.join.chain, this.chainCheck(j.oh, trust.root, j.did)));
    if (!approved && !trust.autoJoin) {
      // It comes back with its chain and the token it last asked with; one card per waiting device.
      this.pending.set(j.did, { oh: j.oh, hash: t.hash, until: waiting?.until ?? now + pendingFor });
      if (!waiting) this.tell(j.oh, j, false);
      throw new AccountRefusal("approval_needed");
    }
    // Hosted, the first device is the account's root until the admin pod writes it into the policy (§6).
    if (firstHosted) {
      this.ensureRow(j.oh, "owner");
      this.d.db.query("UPDATE account_trust SET root = ? WHERE oh = ?").run(j.did, j.oh);
    }
    this.d.tokens.use(t, "join", pendingFor + maxAge);
    this.pending.delete(j.did);
    if (!approved) this.tell(j.oh, j, true); // automatic join (D162): the account's other devices hear of it
    return { joinIat: t.iat };
  }

  /** §8, D162: one card per joining device on the account's devices here (deduplicated by the joining key). */
  private tell(oh: string, j: { did: string; name: string; platform: Platform }, joined: boolean) {
    const to = this.d.devices
      .accountDevices()
      .filter((x) => x.oh === oh)
      .map((x) => x.deviceId);
    if (!to.length || !this.d.push) return;
    const name = this.d.assistantName();
    this.d.push(to, {
      title: "KrewBot",
      body: joined
        ? `${j.name} signed in to your KrewBot account and joined ${name}.`
        : `${j.name} signed in with your Apple ID and wants to join ${name}. Allow?`,
      kind: "account-join",
      collapseId: `join:${j.did.slice(0, 16)}`,
      join: { did: j.did, name: j.name, platform: j.platform, oh, ...(joined ? { joined: true } : {}) },
    });
  }

  // ---- code pairing grants the account (§5.3, D178, D182) ----

  /**
   * A device signed in to its account paired with a code and sent `grant`: its account is recorded (merged into the
   * owner when it's the owner's, D178; a guest otherwise, D182) and the device counts as joined through it. A
   * refusal code when it doesn't check out (the pairing itself stands).
   */
  async grant(deviceId: string, did: string, key: JWK, proof: JoinProof): Promise<string | undefined> {
    let t: CheckedToken;
    try {
      t = await this.d.tokens.check(proof.apple, { nonce: await joinNonce(key), purpose: "grant" });
    } catch (err) {
      return err instanceof AccountRefusal ? err.code : "bad_token";
    }
    const chain = Array.isArray(proof.chain) ? proof.chain : [];
    const owner = this.owner();
    if (owner?.oh !== t.oh) {
      const root = chain.length ? await this.firstSigner(chain) : did;
      if (!root || !(await chainApproves(chain, this.chainCheck(t.oh, root, did)))) return "bad_token";
      const existing = this.row(t.oh);
      if (existing?.role !== "guest")
        this.d.db.transaction(() => {
          this.d.db.query("DELETE FROM account_trust WHERE oh = ?").run(t.oh);
          this.d.db
            .query("INSERT INTO account_trust (oh, role, root, set_at, granted_by) VALUES (?, 'guest', ?, ?, ?)")
            .run(t.oh, root, this.nowSeconds(), deviceId);
        })();
      log.info(existing?.role === "guest" ? "a shared account paired another device" : "shared with another account (a guest)");
    }
    try {
      this.d.tokens.use(t, "grant");
    } catch (err) {
      return err instanceof AccountRefusal ? err.code : "bad_token";
    }
    this.d.devices.setAccount(deviceId, { oh: t.oh, joinedVia: "code-grant", joinIat: t.iat });
    this.d.changed?.();
    return undefined;
  }

  /** The owner removes a guest account (Devices → "Remove {account}"): all its devices go, and the guest entry. */
  removeGuest(oh: string): void {
    if (this.row(oh)?.role !== "guest") throw new AccountRefusal("account_off", "That account isn't shared here");
    this.dropDevices(oh);
    this.d.db.query("DELETE FROM account_trust WHERE oh = ?").run(oh);
    this.d.db.query("DELETE FROM account_removals WHERE oh = ?").run(oh);
    this.d.changed?.();
  }

  /** The keys removed from trusted accounts and the guests' hashes, for the gateway's mirror (cloud §10). */
  mirror(): { removed: string[]; guests: string[] } {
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

  // ---- the account log (§7) ----

  /** Synced within account.logMaxAgeSeconds, or synced now. */
  private async fresh(oh: string): Promise<boolean> {
    const at = this.row(oh)?.log_synced_at;
    const maxAge = this.d.settings().logMaxAgeSeconds ?? LOG_MAX_AGE_SECONDS;
    if (at && this.nowSeconds() - at <= maxAge) return true;
    return this.sync(oh);
  }

  /** Syncs every trusted account's log (on wake/resume, relay reconnect). */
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
    if (!this.trust(oh)) return false;
    this.ensureRow(oh, "owner");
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

  /** One log entry: an lm-acctlog signed by a device of the account, or Apple's own notification (op `apple`). */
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
      // D168: Apple's Stop Using or a deleted Apple ID: every device of the account admitted before it goes.
      const n = await this.d.tokens.notification(entry);
      if (!n || n.oh !== oh) return;
      for (const did of this.d.devices
        .accountDevices()
        .filter((x) => x.oh === oh)
        .map((x) => this.d.devices.didOf(x.deviceId)))
        if (did) this.addRemoval(oh, did, n.at);
      this.addRemoval(oh, EVERY_KEY, n.at);
      this.dropDevices(oh, undefined, n.at);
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
    const { op, did, aid, value, iat } = claims;
    if (claims.oh !== oh || typeof iat !== "number") return;
    const self = op === "remove" && did === signer;
    if (!self) {
      const removed = this.removedAt(oh, signer, false);
      if (removed !== undefined && removed <= iat) return;
      if (signer !== trust.root && !(await chainApproves(claims.chain, this.chainCheck(oh, trust.root, signer)))) return;
    }
    if (op === "remove" && typeof did === "string") {
      this.addRemoval(oh, did, iat);
      this.dropDevices(oh, undefined, iat, did);
    } else if (op === "forget" && aid === this.d.identity.id) {
      if (trust.hosted) return; // D184: a hosted assistant is removed by an admin, not forgotten from a device
      this.dropDevices(oh, "account");
      this.d.devices.clearAccount(oh);
      if (trust.role === "owner") this.d.db.query("UPDATE account_trust SET role = 'forgotten' WHERE oh = ?").run(oh);
      else this.d.db.query("DELETE FROM account_trust WHERE oh = ?").run(oh);
      log.info(trust.role === "owner" ? "this assistant was forgotten from its account" : "a shared account forgot this assistant");
    } else if (op === "setting" && value && typeof value === "object" && typeof (value as { autoJoin?: unknown }).autoJoin === "boolean") {
      this.d.db
        .query("UPDATE account_trust SET auto_join = ?, auto_join_iat = ? WHERE oh = ? AND auto_join_iat < ?")
        .run((value as { autoJoin: boolean }).autoJoin ? 1 : 0, iat, oh, iat);
    }
  }

  private addRemoval(oh: string, did: string, at: number) {
    this.d.db
      .query(
        "INSERT INTO account_removals (oh, did, removed_at) VALUES (?, ?, ?) ON CONFLICT(oh, did) DO UPDATE SET removed_at = MAX(removed_at, excluded.removed_at)",
      )
      .run(oh, did, at);
    this.d.changed?.();
  }

  /** Removes devices admitted through `oh` (only those `joinedVia`, admitted by `before`, with key `did`). */
  private dropDevices(oh: string, joinedVia?: JoinedVia, before?: number, did?: string) {
    const n = this.d.devices.removeAccountDevices(oh, { joinedVia, before, did });
    if (n) log.info("devices left with their account", { n });
  }

  private chainCheck(oh: string, root: string | undefined, did: string) {
    const hosted = this.d.hosted();
    return {
      oh,
      root,
      did,
      removedAt: (signer: string) => this.removedAt(oh, signer, false),
      ...(hosted?.adminKey ? { adminKey: hosted.adminKey } : {}),
      nowSeconds: this.nowSeconds(),
    };
  }

  private async firstSigner(chain: string[]): Promise<string | undefined> {
    try {
      return (await verify("lm-approve", String(chain[0]), { now: this.nowSeconds() })).keyId;
    } catch {
      return undefined;
    }
  }
}
