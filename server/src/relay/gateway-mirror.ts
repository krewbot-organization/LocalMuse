// A hosted assistant's device list, mirrored at its gateway (the cloud's protocol, `lm-devices`):
// the gateway wakes the machine only for devices on it, so a removed device can't keep waking it. Sent through
// the gateway envelope (gateway.ts) on start and on resume (the up report, even when nothing changed) and
// whenever a device is added or removed. It also names each listed device as the apps list it (`names`),
// which the admin console shows next to the device's key.
// And the keys of friends' assistants (docs/localmuse/friends.md "Reachability and transport"), apart from the
// devices: `friends: [{did, state}]`, "friend" for every friend in status `friends` (they wake the machine on
// their own budget) and "removed" for removed ones (refused without a wake, answered unknown_device). Never
// invited or requested ones, never names. The Friends service calls friendsChanged() on every status change,
// so Remove unmirrors at once.
// And the friend invites' tickets used up here and not yet expired (`spentFriendTickets`, their full jti,
// "friend:…", at most 100): a friend invite's ticket wakes the machine (the friends' wake budget) until then,
// A ticket is spent by the hello that makes the friend, which changes a status
// (friendsChanged), so the gateway learns it at once.
// While Friends (an alpha feature, docs/localmuse/alpha-features.md) is off, every active friend is mirrored as
// "paused" and the list says `friendsPaused: true`: the gateway wakes the machine neither for a friend's key nor for
// a friend invite's ticket and answers a plain "refused" (the friend's side tries again later). Turned back on,
// the next list has them as "friend" again and no `friendsPaused`.
// And, hosted, what the boot's storage step did when it wasn't a plain mount (`storage`: a repair of the folder's
// index, or the folder off and where): the cloud alerts once per boot.
// And the assistant's own name (`assistantName`): the cloud keeps a copy for the account page while the
// assistant sleeps, never set apart from it. Sent with every list, and again whenever the name changes.
import { logger } from "../core/log.ts";
import type { Db } from "../db/database.ts";
import type { DeviceRegistry } from "../devices/device-registry.ts";
import type { StorageBoot } from "../core/paths.ts";
import type { Gateway } from "./gateway.ts";

const log = logger("gateway");

/** Answers that sending the same list again won't change: not hosted, this machine refused, or a bug of ours. */
const FINAL = new Set(["not_hosted", "no_generation", "stale_generation", "unknown_assistant", "bad_request"]);

export interface GatewayMirrorOptions {
  gateway: Pick<Gateway, "send">;
  devices: Pick<DeviceRegistry, "relayDids" | "relayNames" | "onChanged">;
  /** Friends' assistant keys to mirror (friendKeysFrom(db)); absent: none. */
  friends?: () => FriendKey[];
  /** The jti of friend invites' tickets used up here and not expired (spentFriendTicketsFrom(db)). */
  spentFriendTickets?: () => string[];
  /** Friends (alpha) is off: friends are mirrored as "paused", with `friendsPaused: true`. */
  friendsPaused?: () => boolean;
  /**
   * The KrewBot account (the cloud's protocol): keys removed from its accounts (refused a join's
   * wake) and the guest accounts' hashes (whose joins may wake it, besides the owner's).
   */
  account?: () => { removed: string[]; guests: string[] };
  /** The assistant's name (settings.json `assistantName`), copied by the cloud for the account page. */
  assistantName?: () => string;
  /** Hosted: the boot's storage step (storageBoot()). */
  storage?: StorageBoot;
  /** The first retry's wait (default 30 s); each failure after doubles it, up to 20 times the first (10 minutes). */
  retryMs?: number;
  /** The gateway's answer to a list it took (`parkedSince` while the cloud has the assistant parked). */
  answered?: (answer: Record<string, unknown>) => void;
}

/** A friend's assistant key as the gateway mirrors it. */
export interface FriendKey {
  did: string;
  state: "friend" | "paused" | "removed";
}

/** The longest assistant name the cloud keeps (the gateway's limit); settings allow 60. */
export const MAX_ASSISTANT_NAME = 64;
/** The gateway's limit on friend keys in one list . */
export const MAX_FRIEND_KEYS = 1000;
/** The gateway's limit on spent friend tickets in one list . */
export const MAX_SPENT_FRIEND_TICKETS = 100;
/** A friend invite's ticket jti starts with this (relay/sessions.ts FRIEND_TICKET_PREFIX). */
const FRIEND_JTI_PREFIX = "friend:";
/** Tries a ticket gets (relay/gate.ts TICKET_TRIES): one with all of them used can't admit anyone either. */
const TICKET_TRIES = 3;

/**
 * The friend keys to mirror, from the friends table: every active friend ("friend"), then removed ones
 * ("removed"), most recently changed first, up to MAX_FRIEND_KEYS in all.
 */
export function friendKeysFrom(db: Db): FriendKey[] {
  const rows = db
    .query(
      `SELECT aid, status FROM friends WHERE status IN ('friends', 'removed')
       ORDER BY status = 'friends' DESC, updated_at DESC LIMIT ?`,
    )
    .all(MAX_FRIEND_KEYS) as Array<{ aid: string; status: string }>;
  return rows.map((r) => ({ did: r.aid, state: r.status === "friends" ? "friend" : "removed" }));
}

/**
 * The friend invites' tickets (full jti, "friend:…") that can't admit anyone any more but haven't expired:
 * spent by the hello that made the friend, or out of tries. Newest first, at most `limit`. The gateway then
 * refuses wakes for them, so a leaked invite stops waking the machine once it's used.
 */
export function spentFriendTicketsFrom(db: Db, nowSeconds = Math.floor(Date.now() / 1000), limit = MAX_SPENT_FRIEND_TICKETS): string[] {
  const rows = db
    .query(
      `SELECT jti FROM relay_tickets WHERE substr(jti, 1, ?) = ? AND (secret_hash IS NULL OR tries >= ?) AND expires_at >= ?
       ORDER BY expires_at DESC LIMIT ?`,
    )
    .all(FRIEND_JTI_PREFIX.length, FRIEND_JTI_PREFIX, TICKET_TRIES, nowSeconds, limit) as { jti: string }[];
  return rows.map((r) => r.jti);
}

export class GatewayMirror {
  private timer?: ReturnType<typeof setTimeout>;
  private sending?: Promise<void>;
  private again = false;
  private stopped = false;
  private failures = 0;
  private off?: () => void;
  /** The last send's outcome, for status and tests. */
  lastError?: string;
  sent = 0;

  constructor(private readonly o: GatewayMirrorOptions) {}

  start(): void {
    this.stopped = false;
    this.off = this.o.devices.onChanged(() => this.push());
    this.push();
  }

  stop(): void {
    this.stopped = true;
    this.off?.();
    clearTimeout(this.timer);
  }

  /** Sends the current list now (or right after the send in flight); retries with backoff until it lands. */
  push(): void {
    if (this.stopped) return;
    clearTimeout(this.timer);
    if (this.sending) {
      this.again = true;
      return;
    }
    this.sending = this.send().finally(() => {
      this.sending = undefined;
      if (this.again) {
        this.again = false;
        this.push();
      }
    });
  }

  /**
   * A friend's status changed (became friends, removed) or a friend invite's ticket was used: sends the list
   * now, so a removed friend stops waking the machine at once and a used invite's ticket is reported spent.
   */
  friendsChanged(): void {
    this.push();
  }

  /** The assistant was renamed: the cloud's copy follows now. */
  nameChanged(): void {
    if (this.off) this.push(); // only once started (not while a migration's standby holds it back)
  }

  /** Resolves once nothing is being sent (tests). */
  async settled(): Promise<void> {
    while (this.sending) await this.sending;
  }

  private async send(): Promise<void> {
    const dids = this.o.devices.relayDids();
    const all = this.o.devices.relayNames();
    const names = Object.fromEntries(dids.filter((d) => all[d]).map((d) => [d, all[d]!]));
    const paused = this.o.friendsPaused?.() ?? false;
    const friends = (this.o.friends?.().slice(0, MAX_FRIEND_KEYS) ?? []).map((f) =>
      paused && f.state === "friend" ? { ...f, state: "paused" as const } : f,
    );
    const spentFriendTickets = this.o.spentFriendTickets?.().slice(0, MAX_SPENT_FRIEND_TICKETS) ?? [];
    const { removed = [], guests = [] } = this.o.account?.() ?? {};
    const assistantName = this.o.assistantName?.().trim().slice(0, MAX_ASSISTANT_NAME);
    const r = await this.o.gateway.send("lm-devices", {
      dids,
      ...(Object.keys(names).length ? { names } : {}),
      ...(friends.length ? { friends } : {}),
      ...(paused ? { friendsPaused: true } : {}),
      ...(spentFriendTickets.length ? { spentFriendTickets } : {}),
      ...(removed.length ? { removed } : {}),
      ...(guests.length ? { guests } : {}),
      ...(assistantName ? { assistantName } : {}),
      ...(this.o.storage && this.o.storage.result !== "on" ? { storage: this.o.storage } : {}),
    });
    if (r.ok) {
      this.o.answered?.(r.body);
      this.lastError = undefined;
      this.failures = 0;
      this.sent++;
      return;
    }
    this.lastError = r.error;
    if (FINAL.has(r.error) || this.stopped) return;
    const first = this.o.retryMs ?? 30_000;
    const wait = Math.min(first * 2 ** this.failures++, first * 20);
    log.warn("couldn't send the device list to the gateway; retrying", { error: r.error, inMs: wait });
    this.timer = setTimeout(() => this.push(), wait);
  }
}
