import type { Db } from "../db/database.ts";
import type { EventHub } from "../core/events.ts";
import { newId, randomToken, sha256Hex } from "../core/ids.ts";
import { RpcError } from "../core/errors.ts";
import type { Device, MaxDevices, Platform } from "../protocol/models.ts";
import { deviceLabels } from "./names.ts";

interface DeviceRow {
  id: string;
  name: string;
  platform: Platform;
  is_host: number;
  paired_at: number;
  last_seen_at: number | null;
  did: string | null;
  account: string | null;
  joined_via: JoinedVia | null;
  join_iat: number | null;
  apple_email: string | null;
  apple_email_private: number | null;
}

/**
 * How a device came in through a KrewBot account (the cloud's apple-sign-in-spec.md §3): `account`, an Apple sign-in
 * join; `invite`, a hosted assistant's invite redeemed signed in with Apple (D196). `code-grant` and `host` were D182's
 * and D160's, before D193 and D196: kept on old records only.
 */
export type JoinedVia = "account" | "invite" | "code-grant" | "host";

/** A device's KrewBot account: its hash, how it came in, and the Apple token's iat it came in with. */
export interface DeviceAccount {
  oh: string;
  joinedVia: JoinedVia;
  joinIat?: number;
}

/** A platform as the user knows it, in "New device added: … (iPhone)". */
export const PLATFORM_NAMES: Record<Platform, string> = { iphone: "iPhone", mac: "Mac", cli: "CLI" };

export const PAIRING_CODE_TTL_MS = 5 * 60_000;
/** The longest a `krewbot pair --valid` code (and its relay ticket) lasts: 30 days (2026-11-22, for App Review). */
export const MAX_PAIRING_VALID_MS = 30 * 24 * 3_600_000;
/** Pairing refused where devices sign in another way (a gateway's Reachability). */
export const ORGANIZATION_SIGN_IN = "Devices sign in through your organization here, not with a pairing code";
/**
 * `krewbot pair` on a hosted assistant's machine (nobody is at its terminal): its devices sign in with Apple (the
 * cloud's D165), or a paired Mac adds one with a code.
 */
export const HOSTED_PAIR_HERE =
  "On a hosted assistant, sign in with Apple on the new device, or use Devices → Add device on your iPhone or Mac.";
/** A guest's device asking for an invite (D196): only the owner's devices add devices. */
export const SHARED_ADD_DEVICE = "This assistant is shared with you, so only its owner can add devices. Ask them for a code.";
/** A guest's device removing another device (D196): it can only leave. */
export const GUEST_REMOVE_DEVICE = "This assistant is shared with you, so only its owner can remove devices. You can leave it.";
/** A guest's device renaming or erasing the assistant (D196). */
export const GUEST_OWNER_ONLY = "This assistant is shared with you, so only its owner can do that.";
/** A hosted assistant's invite redeemed without Sign in with Apple (D196), e.g. by a direct pairing. */
export const HOSTED_INVITE_APPLE = "Sign in with Apple on this device first, then use the code again.";
/** Pairing on a hosted assistant goes through the relay only: said when its relay route isn't up yet. */
export const HOSTED_NO_RELAY = "Your assistant can't be reached through KrewBot right now. Try again in a minute.";

/** The relay's kind of each platform (PROTOCOL.md "Device cap"): an iPad pairs as an iPhone. The CLI has none. */
const KINDS: Partial<Record<Platform, keyof MaxDevices>> = { mac: "mac", iphone: "mobile" };

/** A kind of device that's full (D59, D88), said to a device that isn't paired: it can't reach Devices itself. */
export function tooManyDevices(cap: MaxDevices): string {
  const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
  return `You can have ${n(cap.mac, "Mac", "Macs")} and ${n(cap.mobile, "iPhone or iPad", "iPhones or iPads")} on this assistant. Remove one on your Mac or your other iPhone first.`;
}

/** A spent or expired code, said with what to do next (UX 11); the apps word it for where they pair from. */
export const PAIRING_CODE_SPENT =
  "This pairing code expired or was already used. Make a new one (Devices → Add device on another of your devices, or krewbot pair on the server) and try again.";

/**
 * An APNs address: the device token, the APNs environment it belongs to and the app's bundle ID; and, when the
 * device sent one, its push grant for the relay (design §16): the lm-pushgrant, its X25519 push key and the
 * device's relay key ID.
 */
export interface PushAddress {
  token: string;
  environment: "sandbox" | "production";
  topic: string;
  relay?: { grant: string; pushKey: string; did: string };
}

/**
 * Paired devices and pairing codes (design §4). Device tokens never expire and aren't rotated; only
 * their SHA-256 is stored. Pairing codes are single use and valid for 5 minutes (a server's first-run code for
 * 24 hours); once a device pairs, every other open code is dropped.
 */
export class DeviceRegistry {
  /** Device id → number of open connections; maintained by the WebSocket layer. */
  private connections = new Map<string, number>();
  /** Listeners told when a device is removed, so its sockets can be closed. */
  private removedListeners = new Set<(deviceId: string) => void>();
  private changedListeners = new Set<() => void>();
  /** Listeners told when a device the user hasn't had here before is added (not the host, not a re-pair). */
  private newListeners = new Set<(device: Device) => void>();

  /** Off where devices sign in another way (a gateway's Reachability): no code is made or taken, by any path. */
  private pairingAllowed = true;
  private pairingOff = ORGANIZATION_SIGN_IN;
  /** The relay's device cap (D59: the link's); none: no cap. */
  relayCap: () => MaxDevices | undefined = () => undefined;

  constructor(
    private readonly db: Db,
    private readonly events: EventHub,
  ) {}

  /** Turns pairing off for good (set at start from Reachability.pairing, or hosted), saying why when asked. */
  disablePairing(why: string = ORGANIZATION_SIGN_IN): void {
    this.pairingAllowed = false;
    this.pairingOff = why;
  }

  /** Why pairing is off (undefined: it's on). */
  get pairingOffReason(): string | undefined {
    return this.pairingAllowed ? undefined : this.pairingOff;
  }

  /** Whether pairing codes can be made and taken here. */
  get pairingOn(): boolean {
    return this.pairingAllowed;
  }

  private checkPairing(): void {
    if (!this.pairingAllowed) throw RpcError.forbidden(this.pairingOff);
  }

  /**
   * The relay's cap when a new device with key `did` (it will use the relay) of this platform would go past it
   * (D59): devices of its kind that use the relay, other than the host and the key itself (a device paired again).
   * Undefined when there's room, no cap, or no key (it won't use the relay).
   */
  full(platform: Platform, did: string | undefined): MaxDevices | undefined {
    const cap = this.relayCap();
    const kind = KINDS[platform];
    if (!cap || !kind || !did) return undefined;
    const platforms = Object.keys(KINDS).filter((p) => KINDS[p as Platform] === kind);
    const { n } = this.db
      .query(
        `SELECT COUNT(*) AS n FROM devices WHERE removed_at IS NULL AND is_host = 0 AND did IS NOT NULL AND did != ? AND platform IN (${platforms.map(() => "?").join(", ")})`,
      )
      .get(did, ...platforms) as { n: number };
    return n >= cap[kind] ? cap : undefined;
  }

  /** Devices of each kind that count against the relay's cap (as `full` counts them: not the host, with a key). */
  relayUse(): MaxDevices {
    const rows = this.db
      .query("SELECT platform, COUNT(*) AS n FROM devices WHERE removed_at IS NULL AND is_host = 0 AND did IS NOT NULL GROUP BY platform")
      .all() as Array<{ platform: Platform; n: number }>;
    const use: MaxDevices = { mac: 0, mobile: 0 };
    for (const r of rows) {
      const kind = KINDS[r.platform];
      if (kind) use[kind] += r.n;
    }
    return use;
  }

  async createPairingCode(createdBy?: string, ttlMs = PAIRING_CODE_TTL_MS): Promise<{ code: string; expiresAt: number }> {
    this.checkPairing();
    this.db.query("DELETE FROM pairing_codes WHERE expires_at < ?").run(Date.now());
    const code = randomToken(18);
    const expiresAt = ttlMs === Infinity ? Number.MAX_SAFE_INTEGER : Date.now() + ttlMs;
    this.db
      .query("INSERT INTO pairing_codes (code_hash, expires_at, created_by) VALUES (?, ?, ?)")
      .run(await sha256Hex(code), expiresAt, createdBy ?? null);
    return { code, expiresAt };
  }

  /** A relay ticket issued with this pairing code (one QR, both routes): using either spends the other. */
  async bindTicket(code: string, jti: string): Promise<void> {
    this.db.query("UPDATE pairing_codes SET ticket_jti = ? WHERE code_hash = ?").run(jti, await sha256Hex(code));
  }

  /**
   * Exchange a pairing code for a new device and its token. The code is consumed, and so is a relay ticket that
   * came with it. `did`: the device's relay key ID, when it sent its key (it can then use the relay route too).
   */
  async pair(code: string, name: string, platform: Platform, did?: string): Promise<{ device: Device; token: string }> {
    this.checkPairing();
    // Checked before the code is spent: the Host Mac's key is never moved (C1); and the relay's cap (D59).
    if (did) this.checkKeyMovable(did);
    const cap = this.full(platform, did);
    if (cap) throw RpcError.conflict(tooManyDevices(cap));
    const hash = await sha256Hex(code);
    const row = this.db.query("DELETE FROM pairing_codes WHERE code_hash = ? RETURNING expires_at, ticket_jti").get(hash) as {
      expires_at: number;
      ticket_jti: string | null;
    } | null;
    if (row?.ticket_jti) this.db.query("UPDATE relay_tickets SET secret_hash = NULL WHERE jti = ?").run(row.ticket_jti);
    if (!row || row.expires_at < Date.now()) throw RpcError.forbidden(PAIRING_CODE_SPENT);
    // The caller proved it holds this key, so it is the device that had it (paired again, e.g. after its app
    // forgot the pairing): that old record is retired. A removed one lets go of it.
    const retired = did ? this.retireKeyHolder(did) : false;
    const paired = await this.addDevice(name, platform, false, did);
    this.dropOpenCodes();
    if (!retired) for (const l of this.newListeners) l(paired.device);
    return paired;
  }

  /**
   * Every open pairing code goes, with the relay ticket each came with (S4): after a device pairs (by either
   * route), and before a server's first-run code is made. A code shown somewhere else must be made again.
   */
  dropOpenCodes(): void {
    const rows = this.db.query("DELETE FROM pairing_codes RETURNING ticket_jti").all() as { ticket_jti: string | null }[];
    for (const r of rows) if (r.ticket_jti) this.db.query("UPDATE relay_tickets SET secret_hash = NULL WHERE jti = ?").run(r.ticket_jti);
  }

  /** Refuses the Host Mac's relay key: it runs the server, and is never retired by another record (C1). */
  private checkKeyMovable(did: string, self?: string): void {
    const owner = this.db.query("SELECT id, is_host FROM devices WHERE did = ? AND removed_at IS NULL").get(did) as {
      id: string;
      is_host: number;
    } | null;
    if (owner && owner.id !== self && owner.is_host) throw RpcError.conflict("This relay key belongs to the Mac that runs this server.");
  }

  /**
   * A relay key's holder proved it holds it (a key proof), so any other record with that key is the same device
   * from before: that record is removed (its sockets close, its passes stop admitting it), and every record but
   * `self` lets go of the key. Replaces C1's refusal (S1, 2026-11-13). True if a record was retired.
   */
  private retireKeyHolder(did: string, self?: string): boolean {
    this.checkKeyMovable(did, self);
    const old = this.db.query("SELECT id FROM devices WHERE did = ? AND removed_at IS NULL").get(did) as { id: string } | null;
    if (old && old.id !== self) this.remove(old.id);
    this.db.query("UPDATE devices SET did = NULL WHERE did = ? AND id IS NOT ?").run(did, self ?? null);
    return !!old && old.id !== self;
  }

  /** The Host Mac pairs itself locally: one host device, created on first start. */
  async ensureHostDevice(name: string, platform: Platform = "mac"): Promise<{ device: Device; token: string } | undefined> {
    const existing = this.db.query("SELECT id FROM devices WHERE is_host = 1 AND removed_at IS NULL").get();
    if (existing) return undefined;
    return this.addDevice(name, platform, true);
  }

  /** Replace the host device's token (the token file was lost). */
  async resetHostToken(): Promise<string | undefined> {
    const row = this.db.query("SELECT id FROM devices WHERE is_host = 1 AND removed_at IS NULL").get() as { id: string } | null;
    if (!row) return undefined;
    const token = randomToken();
    this.db.query("UPDATE devices SET token_hash = ? WHERE id = ?").run(await sha256Hex(token), row.id);
    return token;
  }

  /**
   * A device that came through the relay with a ticket, or by its account (`account`): known from now on by its key's
   * ID. An account join posts no "New device added" here: its account's other devices hear of it instead (D162).
   */
  async addRelayDevice(did: string, name: string, platform: Platform, account?: DeviceAccount): Promise<Device> {
    // Removed before and paired again with a new QR code: the same key comes back as a fresh device.
    this.db.query("UPDATE devices SET did = NULL WHERE did = ? AND removed_at IS NOT NULL").run(did);
    let { device } = await this.addDevice(name, platform, false, did);
    if (account) device = this.setAccount(device.id, account);
    else this.dropOpenCodes();
    if (!account) for (const l of this.newListeners) l(device);
    return device;
  }

  /** The device came in through this account (or, null, through none). */
  setAccount(id: string, a: DeviceAccount | null): Device {
    this.db
      .query("UPDATE devices SET account = ?, joined_via = ?, join_iat = ? WHERE id = ?")
      .run(a?.oh ?? null, a?.joinedVia ?? null, a?.joinIat ?? null, id);
    const device = this.get(id);
    this.events.publish({ type: "device.upserted", device });
    return device;
  }

  /**
   * A guest device's Apple email (D196), as its Apple sign-in gave it (none when it shared none), and whether it's
   * Apple's private relay address: shown to the owner's devices.
   */
  setAppleEmail(id: string, email: string | undefined, isPrivate: boolean | undefined): Device {
    this.db.query("UPDATE devices SET apple_email = ?, apple_email_private = ? WHERE id = ?").run(email ?? null, isPrivate ? 1 : null, id);
    const device = this.get(id);
    this.events.publish({ type: "device.upserted", device });
    return device;
  }

  /** Devices still here that came in through an account. */
  accountDevices(): Array<{ deviceId: string; name: string; oh: string; joinedVia: JoinedVia; joinIat?: number }> {
    const rows = this.db
      .query(
        "SELECT id, name, account, joined_via, join_iat FROM devices WHERE removed_at IS NULL AND account IS NOT NULL ORDER BY paired_at",
      )
      .all() as Array<{ id: string; name: string; account: string; joined_via: JoinedVia; join_iat: number | null }>;
    return rows.map((r) => ({
      deviceId: r.id,
      name: r.name,
      oh: r.account,
      joinedVia: r.joined_via,
      ...(r.join_iat ? { joinIat: r.join_iat } : {}),
    }));
  }

  /**
   * Dated removals (D181): removes the devices that came in through account `oh`, only those `joinedVia` that way,
   * paired at or before `before` (seconds: a key admitted again after its removal stays), with key `did`. Never the
   * host. Returns how many.
   */
  removeAccountDevices(oh: string, o: { joinedVia?: JoinedVia; before?: number; did?: string } = {}): number {
    const rows = this.db
      .query(
        `SELECT id FROM devices WHERE removed_at IS NULL AND is_host = 0 AND account = ?4
         AND (?1 IS NULL OR joined_via = ?1) AND (?2 IS NULL OR paired_at <= ?2) AND (?3 IS NULL OR did = ?3)`,
      )
      .all(o.joinedVia ?? null, o.before === undefined ? null : o.before * 1000, o.did ?? null, oh) as { id: string }[];
    for (const r of rows) this.remove(r.id);
    return rows.length;
  }

  /** Devices of account `oh` no longer count as having come in through it (its assistant was forgotten, D177). */
  clearAccount(oh: string): void {
    for (const r of this.db.query("SELECT id FROM devices WHERE removed_at IS NULL AND account = ?").all(oh) as { id: string }[])
      this.setAccount(r.id, null);
  }

  /**
   * A device paired directly before this server joined a relay gives its relay key (relay.enroll): it's known by
   * it from now on, as if it had sent it when pairing. It proved it holds the key, so another record with it is
   * this same device from before, and is retired (S1).
   */
  setDid(id: string, did: string): Device {
    this.get(id);
    this.retireKeyHolder(did, id);
    this.db.query("UPDATE devices SET did = ? WHERE id = ?").run(did, id);
    const device = this.get(id);
    this.events.publish({ type: "device.upserted", device });
    for (const l of this.changedListeners) l();
    return device;
  }

  /** The device with this key, and whether it was removed (its passes no longer admit it). */
  byDid(did: string): { id: string; removed: boolean } | undefined {
    const row = this.db.query("SELECT id, removed_at FROM devices WHERE did = ?").get(did) as {
      id: string;
      removed_at: number | null;
    } | null;
    return row ? { id: row.id, removed: row.removed_at !== null } : undefined;
  }

  private async addDevice(name: string, platform: Platform, isHost: boolean, did?: string) {
    const id = newId();
    // A relay device signs in with its key, not a token: it gets one anyway (the column needs it), never shown.
    const token = randomToken();
    this.db
      .query("INSERT INTO devices (id, name, platform, is_host, token_hash, paired_at, did) VALUES (?, ?, ?, ?, ?, ?, ?)")
      .run(id, name.slice(0, 100), platform, isHost ? 1 : 0, await sha256Hex(token), Date.now(), did ?? null);
    const device = this.get(id);
    this.events.publish({ type: "device.upserted", device });
    for (const l of this.changedListeners) l();
    return { device, token };
  }

  /**
   * Look up a device by token. Removed devices are remembered so their apps can show "this device was
   * removed" instead of a generic error (design §4).
   */
  async authenticate(token: string | null | undefined): Promise<{ device: Device } | { error: "unauthorized" | "device_removed" }> {
    if (!token) return { error: "unauthorized" };
    const row = this.db.query("SELECT * FROM devices WHERE token_hash = ?").get(await sha256Hex(token)) as
      (DeviceRow & { removed_at: number | null }) | null;
    if (!row) return { error: "unauthorized" };
    if (row.removed_at) return { error: "device_removed" };
    return { device: this.toDevice(row) };
  }

  list(): Device[] {
    return (this.db.query("SELECT * FROM devices WHERE removed_at IS NULL ORDER BY paired_at").all() as DeviceRow[]).map((r) =>
      this.toDevice(r),
    );
  }

  get(id: string): Device {
    const row = this.db.query("SELECT * FROM devices WHERE id = ? AND removed_at IS NULL").get(id) as DeviceRow | null;
    if (!row) throw RpcError.notFound("Device");
    return this.toDevice(row);
  }

  remove(id: string): void {
    const device = this.get(id);
    if (device.isHost) throw RpcError.forbidden("The host Mac can't be removed");
    this.db
      .query("UPDATE devices SET removed_at = ?, push_token = NULL, push_grant = NULL, push_key = NULL WHERE id = ?")
      .run(Date.now(), id);
    this.events.publish({ type: "device.removed", deviceId: id });
    for (const l of this.removedListeners) l(id);
    for (const l of this.changedListeners) l();
  }

  /** Where to push this device's notifications (design §16); null forgets it (e.g. APNs says it's gone). */
  setPushAddress(id: string, address: PushAddress | null): void {
    // One phone, one push address: a phone paired again (e.g. after a reinstall, or LocalMuse becoming KrewBot)
    // takes its token from its old entry, which would otherwise get every alert too.
    if (address?.token)
      this.db
        .query("UPDATE devices SET push_token = NULL, push_grant = NULL, push_key = NULL WHERE push_token = ? AND id != ?")
        .run(address.token, id);
    this.db
      .query("UPDATE devices SET push_token = ?, push_env = ?, push_topic = ?, push_grant = ?, push_key = ? WHERE id = ?")
      .run(
        address?.token ?? null,
        address?.environment ?? null,
        address?.topic ?? null,
        address?.relay?.grant ?? null,
        address?.relay?.pushKey ?? null,
        id,
      );
  }

  /** The device's relay key ID, if it has one (a grant must be signed by it). */
  didOf(id: string): string | undefined {
    return (this.db.query("SELECT did FROM devices WHERE id = ?").get(id) as { did: string | null } | null)?.did ?? undefined;
  }

  /** Devices that can be pushed to, and whether each has a live connection right now. */
  pushTargets(): Array<{ deviceId: string; connected: boolean; address: PushAddress }> {
    const rows = this.db
      .query(
        "SELECT id, did, push_token, push_env, push_topic, push_grant, push_key FROM devices WHERE removed_at IS NULL AND push_token IS NOT NULL",
      )
      .all() as Array<{
      id: string;
      did: string | null;
      push_token: string;
      push_env: PushAddress["environment"];
      push_topic: string;
      push_grant: string | null;
      push_key: string | null;
    }>;
    return rows.map((r) => ({
      deviceId: r.id,
      connected: (this.connections.get(r.id) ?? 0) > 0,
      address: {
        token: r.push_token,
        environment: r.push_env,
        topic: r.push_topic,
        ...(r.push_grant && r.push_key && r.did ? { relay: { grant: r.push_grant, pushKey: r.push_key, did: r.did } } : {}),
      },
    }));
  }

  /** Keys of the devices that reach this assistant through the relay and aren't removed. */
  relayDids(): string[] {
    return (
      this.db.query("SELECT did FROM devices WHERE did IS NOT NULL AND removed_at IS NULL ORDER BY did").all() as { did: string }[]
    ).map((r) => r.did);
  }

  /**
   * D144: the names of the devices relayDids lists, by key, as the apps list them (deviceLabels: "iPhone", "iPhone
   * (2)"), cut to 64 characters: sent with the device list to a hosted assistant's gateway for the admin console.
   */
  relayNames(): Record<string, string> {
    const rows = this.db.query("SELECT id, name, paired_at, did FROM devices WHERE removed_at IS NULL").all() as {
      id: string;
      name: string;
      paired_at: number;
      did: string | null;
    }[];
    const labels = deviceLabels(rows.map((r) => ({ id: r.id, name: r.name, pairedAt: r.paired_at })));
    const out: Record<string, string> = {};
    for (const r of rows) {
      const label = Array.from(labels.get(r.id) ?? r.name)
        .slice(0, 64)
        .join("")
        .trim();
      if (r.did && label) out[r.did] = label;
    }
    return out;
  }

  /**
   * Keys of removed devices whose place at the relay isn't freed yet (D57): a removed device keeps its key until the
   * relay says it forgot it (`forgotten`). Nothing else reads a removed device's key but to refuse it, which no key
   * does just as well.
   */
  pendingForgets(): string[] {
    return (this.db.query("SELECT did FROM devices WHERE did IS NOT NULL AND removed_at IS NOT NULL").all() as { did: string }[]).map(
      (r) => r.did,
    );
  }

  /** The relay freed this removed device's place. */
  forgotten(did: string): void {
    this.db.query("UPDATE devices SET did = NULL WHERE did = ? AND removed_at IS NOT NULL").run(did);
  }

  /** Any device added or removed. */
  onChanged(listener: () => void): () => void {
    this.changedListeners.add(listener);
    return () => this.changedListeners.delete(listener);
  }

  /**
   * A new device was added: paired with a code or a relay ticket; not the host, not a device proving the key
   * of one already here (that one is retired and replaced).
   */
  onNew(listener: (device: Device) => void): () => void {
    this.newListeners.add(listener);
    return () => this.newListeners.delete(listener);
  }

  onRemoved(listener: (deviceId: string) => void): () => void {
    this.removedListeners.add(listener);
    return () => this.removedListeners.delete(listener);
  }

  connected(id: string): void {
    this.connections.set(id, (this.connections.get(id) ?? 0) + 1);
    this.touch(id);
  }

  disconnected(id: string): void {
    const n = (this.connections.get(id) ?? 1) - 1;
    if (n <= 0) this.connections.delete(id);
    else this.connections.set(id, n);
    this.touch(id);
  }

  private touch(id: string) {
    const res = this.db.query("UPDATE devices SET last_seen_at = ? WHERE id = ? AND removed_at IS NULL").run(Date.now(), id);
    if (res.changes) this.events.publish({ type: "device.upserted", device: this.get(id) });
  }

  private toDevice(row: DeviceRow): Device {
    const d: Device = {
      id: row.id,
      name: row.name,
      platform: row.platform,
      isHost: row.is_host === 1,
      pairedAt: row.paired_at,
      connected: (this.connections.get(row.id) ?? 0) > 0,
    };
    if (row.last_seen_at) d.lastSeenAt = row.last_seen_at;
    if (row.did) d.relay = true;
    if (row.account) d.account = row.account;
    if (row.joined_via) d.joinedVia = row.joined_via;
    if (row.account && row.did) d.did = row.did;
    if (row.apple_email) d.email = row.apple_email;
    if (row.apple_email_private) d.emailPrivate = true;
    return d;
  }
}
