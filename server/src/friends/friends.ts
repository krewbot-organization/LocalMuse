// Friends (docs/localmuse/friends.md): other people's assistants, pinned by key and reached through the relay
// the way a device reaches us. Becoming friends: one owner makes a labelled invite (a friend ticket and
// secret); the other's assistant dials with it and says who it is in its hello (its key, a pass for us to dial
// it back). The invite is the inviting owner's consent: that hello makes them friends on both sides.
//
// Messages are stored on both sides and delivered by the sender: each assistant keeps an outbox and dials the
// other to empty it, retrying from each message's stored time while the other is unreachable, and giving up
// after 3 days. Whoever is dialed sends its own outbox back on the same channel, which stays open while a
// conversation is live. Every message carries an ID and is acknowledged, so a message delivered twice is
// handled once. The relay stores nothing.
import type { Db } from "../db/database.ts";
import { logger } from "../core/log.ts";
import type { EventHub } from "../core/events.ts";
import { RpcError } from "../core/errors.ts";
import type { DevicePeer } from "../http/server.ts";
import type { Friend, FriendConversation, FriendMessage, FriendMessageKind, FriendSharing, FriendStatus } from "../protocol/models.ts";
import { dial, DialError, type DialCredential, type Dialed } from "../relay/dialer.ts";
import { TICKET_TRIES } from "../relay/gate.ts";
import { keyId, verify, type Identity } from "../relay/signed.ts";

const log = logger("friends");

/** How long a friend invite works: it's sent by message, not scanned on the spot like a device's QR. */
export const FRIEND_INVITE_MS = 24 * 3600_000;
/** How long opening an invite asks again while their assistant is being woken, and how often (as pairing does). */
const WAKING_MS = 90_000;
const WAKING_RETRY_MS = 2_000;
export const DEFAULT_MAX_TURNS = 20;
export const DEFAULT_MAX_INBOUND_PER_HOUR = 30;
export const DEFAULT_MAX_CONCURRENT_ANSWERS = 2;
export const DEFAULT_MAX_ANSWERS_PER_HOUR = 60;
export const DEFAULT_MAX_OUTBOUND_PER_HOUR = 20;
/** Retries after a message was made: 1, 5 and 15 minutes, then hourly (each ±10%), until GIVE_UP_MS. */
export const RETRY_AT_MS = [60_000, 5 * 60_000, 15 * 60_000];
export const RETRY_HOURLY_MS = 3600_000;
export const GIVE_UP_MS = 3 * 24 * 3600_000;
/** A dialed channel hangs up this long after the last message, when no conversation with them is live. */
export const LINGER_MS = 3_000;
/** …and this long while one is (an answer is being written on one side). */
export const LIVE_LINGER_MS = 120_000;
/** No channel lives longer than this (a stuck one can't hold the outbox). */
export const MAX_CHANNEL_MS = 10 * 60_000;
/** A direct (no TURN) dial gets this long before trying again through TURN. */
const DIRECT_DIAL_MS = 8_000;
/** Biggest message text between assistants. */
export const MAX_TEXT = 16_000;
/** At most this many of one friend's messages, and conversations they started, are kept (#45). */
export const MAX_STORED_PER_FRIEND = { messages: 5000, conversations: 1000 };
/** Messages and conversations that ended this long ago are dropped. */
export const RETENTION_MS = 180 * 24 * 3600_000;
/** How often the answering queue looks again while questions wait. */
const PUMP_MS = 5_000;
/** OpenCode's free models refused a friend's run: friend sessions wait this long before trying again. */
export const FREE_LIMIT_PAUSE_MS = 15 * 60_000;

/**
 * A friend session's run was refused by OpenCode's free models (D148). Friends pause silently (decision of
 * 2026-11-25): the owner sees no warning or card, and the question is tried again later, within GIVE_UP_MS.
 */
export class FreeLimitError extends Error {
  constructor() {
    super("the free models are busy");
  }
}

export interface FriendRow {
  id: string;
  aid: string;
  jwk: string;
  relay_url: string;
  label: string;
  their_name: string;
  status: FriendStatus;
  pass: string | null;
  pending_invite: string | null;
  invite_expires_at: number | null;
  next_try_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface ConversationRow {
  id: string;
  friend_id: string;
  direction: "in" | "out";
  origin_chat_id: string | null;
  request: string | null;
  result: string | null;
  turns: number;
  state: "open" | "waiting" | "done";
  engine: string | null;
  engine_session: string | null;
  engine_seen: string | null;
  proposed: number;
  created_at: number;
  updated_at: number;
}

export interface MessageRow {
  id: string;
  friend_id: string;
  conversation_id: string | null;
  direction: "in" | "out";
  kind: FriendMessageKind;
  text: string;
  created_at: number;
  delivered_at: number | null;
  failed_at: number | null;
  answer_started_at: number | null;
  answered_at: number | null;
}

/**
 * How a side chat ended, for the owner's note and notification: `answer` (their assistant answered), `needs-you`
 * (only the owner can say something it needs), `failed` (it couldn't ask: unreachable, removed, an error).
 */
export type SideOutcome = "answer" | "needs-you" | "failed";

/** On the channel, after the pass. */
type Wire = { t: "msg"; id: string; conversation?: string; kind: FriendMessageKind; text: string; at: number } | { t: "ack"; id: string };

export interface FriendLimits {
  maxTurns: number;
  maxInboundPerHour: number;
  maxConcurrentAnswers: number;
  maxAnswersPerHour: number;
  maxOutboundPerHour: number;
}

export interface FriendsDeps {
  db: Db;
  events: EventHub;
  identity: Identity;
  gate: {
    issueTicket(expiresAtMs?: number, opts?: { friend?: boolean }): Promise<{ ticket: string; secret: string; jti: string }>;
    issuePass(did: string): Promise<string>;
    /** Spends a ticket now (a cancelled invite): no hello can use it after. False: it wasn't open. */
    spendTicket?(jti: string): boolean;
  };
  relayUrl(): string | undefined;
  /** The owner's name (settings.json user.name), said to a new friend (shown under the label they give us); "" unknown. */
  ownName(): string;
  /** The owner as friends hear of them: their name, else "<assistant>'s owner". */
  ownerName(): string;
  sharing(friendId: string): FriendSharing;
  /** Writes the friend's label into its settings.json entry (readable by hand), or drops the entry (Remove). */
  setSharingLabel(friendId: string, label: string): void;
  forgetSharing(friendId: string): void;
  limits(): FriendLimits;
  /** Their assistant asked: answer it from what they're shared (answer.ts). */
  answer(
    friend: FriendRow,
    conversation: ConversationRow,
    history: FriendMessage[],
  ): Promise<{ kind: "reply" | "waiting" | "end"; text: string }>;
  /** Messages a conversation's resumed engine session already has (its own reply, once stored). */
  seen?(conversationId: string, messageIds: string[]): void;
  /** Our side chat starts, or their assistant answered it: run our side once (answer.ts). */
  side(friend: FriendRow, conversation: ConversationRow, history: FriendMessage[]): Promise<void>;
  /**
   * A side chat ended: its result goes to the chat that asked, as quoted text that triggers nothing. `outcome`
   * says what the owner is told: their assistant answered, we need something from the owner, or it failed.
   */
  relay(friend: FriendRow, conversation: ConversationRow, text: string, outcome: SideOutcome): void;
  /** Tells the owner something they'd want to know (became friends, an invite couldn't be finished). */
  notify(text: string): void;
  /** Someone opened our invite: a notification (pushed when no app is open) that opens what to share with them. */
  friendAdded?(friend: FriendRow): void;
  /** Pending friend cards for this friend are expired (Remove). */
  expireCards(friendId: string): void;
  /**
   * Our assistant's own lm-attest (relay/attest.ts): a friend connect carries it, never a device's. `renewAttest`
   * renews it after the relay refused it (attest_required); true when there's a good one afterwards.
   */
  attest?(): string | undefined;
  renewAttest?(): Promise<boolean>;
  /** The relay says this assistant is banned (assistant_banned): no dialing until that's lifted (attest.ts). */
  banned?(): boolean;
  onBanned?(): void;
  /** A friend's status changed: the gateway mirror (gateway-mirror.ts friendsChanged) follows. */
  statusChanged?(): void;
  /**
   * Friends is an alpha feature (docs/localmuse/alpha-features.md): while this says false it's dormant: nothing
   * is dialed, answered, retried or given up on, their channels close, and its data waits. Absent: always on.
   */
  enabled?(): boolean;
  /** Tests point it at their own dialer. */
  dial?: typeof dial;
  now?: () => number;
}

export class Friends {
  private timer?: ReturnType<typeof setTimeout>;
  private timerAt?: number;
  private flushing = new Map<string, Promise<void>>();
  /** Open channels to each friend (dialed or dialed in), to send on while they're up. */
  private links = new Map<string, Set<LinkEnd>>();
  /** Inbound questions being answered (by conversation), and side chats running (by conversation). */
  private answering = new Map<string, Promise<void>>();
  private siding = new Map<string, Promise<void>>();
  /** Asks told "busy" already (once each). */
  private toldBusy = new Set<string>();
  private pumpTimer?: ReturnType<typeof setTimeout>;
  private pumpAt?: number;
  /** Friend sessions wait until then: the free models refused one (FreeLimitError). */
  private pausedUntil = 0;
  private stopped = false;

  constructor(private readonly d: FriendsDeps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }

  /** Off (alpha, docs/localmuse/alpha-features.md): nothing runs, nothing is lost. */
  private get dormant(): boolean {
    return !(this.d.enabled?.() ?? true);
  }

  /**
   * Friends turned on or off. Off: timers stop and every open channel closes (a friend's assistant then finds us
   * unreachable and tries again later). On: what waited is delivered and answered (`link`: this server may link).
   */
  setEnabled(on: boolean, link: boolean): void {
    if (this.stopped) return;
    if (!on) {
      clearTimeout(this.timer);
      clearTimeout(this.pumpTimer);
      this.timer = this.timerAt = this.pumpTimer = this.pumpAt = undefined;
      for (const set of this.links.values()) for (const l of set) l.close();
      return;
    }
    if (link) this.flushAll();
    else {
      this.pump();
      this.schedule();
    }
  }

  // ---- who our friends are ----

  list(): Friend[] {
    return (this.d.db.query("SELECT * FROM friends WHERE status != 'removed' ORDER BY label").all() as FriendRow[]).map((r) =>
      this.toFriend(r),
    );
  }

  get(id: string): FriendRow {
    const row = this.d.db.query("SELECT * FROM friends WHERE id = ?").get(id) as FriendRow | null;
    if (!row) throw RpcError.notFound("Friend");
    return row;
  }

  /**
   * A friend by id or by name (what the agent says), among those we're friends with: exact matches only, and
   * a name two friends share is refused (say which one).
   */
  find(idOrName: string): FriendRow | undefined {
    const all = this.d.db.query("SELECT * FROM friends WHERE status = 'friends'").all() as FriendRow[];
    const byId = all.find((f) => f.id === idOrName);
    if (byId) return byId;
    const q = idOrName.trim().toLowerCase();
    let hits = all.filter((f) => f.label.toLowerCase() === q);
    if (!hits.length) hits = all.filter((f) => f.their_name.toLowerCase() === q);
    if (hits.length > 1)
      throw RpcError.conflict(
        `More than one friend is called "${idOrName}": ${hits.map((f) => `${f.label} (${f.id})`).join(", ")}. Use the id.`,
      );
    return hits[0];
  }

  byAid(aid: string): FriendRow | undefined {
    return (this.d.db.query("SELECT * FROM friends WHERE aid = ?").get(aid) as FriendRow | null) ?? undefined;
  }

  /** The relay gate: a friend's pass admits it while we're friends (a removed key is refused). */
  isFriend(aid: string): boolean {
    const f = this.byAid(aid);
    return !!f && (f.status === "friends" || f.status === "invited");
  }

  toFriend(r: FriendRow): Friend {
    return {
      id: r.id,
      name: r.label,
      theirName: r.their_name,
      status: r.status,
      sharing: this.d.sharing(r.id),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      ...this.activity(r.id),
    };
  }

  /** The friend row's activity line: the last message, and the last week's questions each way. */
  private activity(id: string): Pick<Friend, "activity"> {
    const week = this.now() - 7 * 24 * 3600_000;
    const a = this.d.db
      .query(
        `SELECT (SELECT MAX(created_at) FROM friend_messages WHERE friend_id = $id) AS lastAt,
           (SELECT COUNT(*) FROM friend_messages WHERE friend_id = $id AND direction = 'in' AND kind = 'ask' AND created_at >= $week) AS askedYou,
           (SELECT COUNT(*) FROM friend_conversations WHERE friend_id = $id AND direction = 'out' AND created_at >= $week) AS youAsked`,
      )
      .get({ id, week }) as { lastAt: number | null; askedYou: number; youAsked: number };
    return a.lastAt ? { activity: { lastAt: a.lastAt, askedYou: a.askedYou, youAsked: a.youAsked } } : {};
  }

  private setStatus(f: FriendRow, status: FriendStatus): FriendRow {
    const row = this.d.db
      .query("UPDATE friends SET status = ?, updated_at = ? WHERE id = ? RETURNING *")
      .get(status, this.now(), f.id) as FriendRow;
    this.changed(row);
    return row;
  }

  private changed(row: FriendRow) {
    this.d.events.publish({ type: "friend.upserted", friend: this.toFriend(row) });
    this.onFriendStatusChanged();
  }

  /** The gateway mirror follows our friends' keys (only `friends`, and removed ones to refuse). */
  private onFriendStatusChanged() {
    try {
      this.d.statusChanged?.();
    } catch (err) {
      log.warn("telling the gateway mirror failed", { error: String(err) });
    }
  }

  rename(id: string, name: string): Friend {
    const label = cleanName(name);
    if (!label) throw RpcError.invalidParams("Give them a name");
    const row = this.d.db
      .query("UPDATE friends SET label = ?, updated_at = ? WHERE id = ? RETURNING *")
      .get(label, this.now(), this.get(id).id) as FriendRow;
    this.d.setSharingLabel(row.id, label);
    this.d.events.publish({ type: "friend.upserted", friend: this.toFriend(row) });
    return this.toFriend(row);
  }

  // ---- becoming friends ----

  /** A one-time invite link for `label` (24 hours, single use): whoever opens it becomes your friend. */
  async createInvite(label: string): Promise<{ link: string; expiresAt: number }> {
    const relayUrl = this.d.relayUrl();
    if (!relayUrl) throw RpcError.invalidParams("Friends talk through the relay, and it's turned off (relay.url in settings.json)");
    const name = cleanName(label);
    if (!name) throw RpcError.invalidParams("Say who the invite is for");
    // The invite carries the owner's name: the friend lists us under it (decision of 2026-11-26).
    const own = cleanName(this.d.ownName());
    if (!own) throw RpcError.invalidParams("Say your name first: your friend sees it on the invite");
    const expiresAt = this.now() + FRIEND_INVITE_MS;
    const { ticket, secret, jti } = await this.d.gate.issueTicket(expiresAt, { friend: true });
    this.d.db
      .query("INSERT INTO friend_invites (jti, label, created_at, expires_at) VALUES (?, ?, ?, ?)")
      .run(jti, name, this.now(), expiresAt);
    const q = new URLSearchParams({
      a: this.d.identity.id,
      k: Buffer.from(JSON.stringify(this.d.identity.publicJwk)).toString("base64url"),
      t: ticket,
      s: secret,
      r: relayUrl,
      n: own,
    });
    return { link: `krewbot://friend?${q}`, expiresAt };
  }

  /**
   * Our invites nobody has opened yet (friends.md, 2026-11-27): their ticket is unspent, has tries left and
   * hasn't expired. Newest first.
   */
  openInvites(): Array<{ id: string; label: string; createdAt: number; expiresAt: number }> {
    const rows = this.d.db
      .query(
        `SELECT i.jti, i.label, i.created_at, i.expires_at FROM friend_invites i JOIN relay_tickets t ON t.jti = i.jti
         WHERE t.secret_hash IS NOT NULL AND t.tries < ? AND t.expires_at >= ? AND i.expires_at > ? ORDER BY i.created_at DESC, i.rowid DESC`,
      )
      .all(TICKET_TRIES, Math.floor(this.now() / 1000), this.now()) as Array<{
      jti: string;
      label: string;
      created_at: number;
      expires_at: number;
    }>;
    return rows.map((r) => ({ id: r.jti, label: r.label, createdAt: r.created_at, expiresAt: r.expires_at }));
  }

  /**
   * Cancels an open invite: its ticket is spent now, so the link stops working at once, here and (the spent
   * tickets are mirrored) at the gateway, which no longer wakes a hosted assistant for it.
   */
  cancelInvite(id: string): void {
    if (!this.openInvites().some((i) => i.id === id) || !this.d.gate.spendTicket?.(id)) throw RpcError.notFound("Invite");
    log.info("friend invite cancelled");
    this.onFriendStatusChanged();
  }

  /**
   * Opens a friend's invite: dials their assistant with it and introduces ours. Done: we're friends. Their
   * assistant asleep or offline: we keep the invite and finish it on retry, until it expires.
   */
  async useInvite(link: string): Promise<Friend> {
    const inv = await parseInvite(link);
    if (inv.aid === this.d.identity.id) throw RpcError.invalidParams("That's your own invite");
    const ourRelay = this.d.relayUrl();
    if (!ourRelay) throw RpcError.invalidParams("Friends talk through the relay, and it's turned off (relay.url in settings.json)");
    if (!sameRelay(inv.relayUrl, ourRelay)) throw RpcError.invalidParams("That invite is for another relay than yours");
    const existing = this.byAid(inv.aid);
    if (existing?.status === "friends") return this.toFriend(existing);
    const now = this.now();
    const expires = now + FRIEND_INVITE_MS;
    const row = existing
      ? (this.d.db
          .query(
            "UPDATE friends SET jwk = ?, relay_url = ?, label = ?, their_name = ?, status = 'invited', pass = NULL, pending_invite = ?, invite_expires_at = ?, updated_at = ? WHERE id = ? RETURNING *",
          )
          .get(JSON.stringify(inv.key), inv.relayUrl, inv.name, inv.name, link.trim(), expires, now, existing.id) as FriendRow)
      : (this.d.db
          .query(
            "INSERT INTO friends (id, aid, jwk, relay_url, label, their_name, status, pending_invite, invite_expires_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'invited', ?, ?, ?, ?) RETURNING *",
          )
          .get(newId(), inv.aid, JSON.stringify(inv.key), inv.relayUrl, inv.name, inv.name, link.trim(), expires, now, now) as FriendRow);
    this.changed(row);
    const done = await this.finishInvite(row, { fromUser: true });
    return this.toFriend(done);
  }

  /**
   * Asks again while the relay answers `asleep`: their hosted assistant is being woken for the invite (the
   * gateway wakes for a friend ticket) and its first boot can outlast the relay's 15 s wake hold. Every 2 s for
   * up to 90 s, as the apps' pairing does; an `asleep` costs none of the ticket's tries. Any other answer at once.
   */
  private async whileWaking<T>(dial: () => Promise<T>): Promise<T> {
    const until = Date.now() + WAKING_MS;
    for (;;) {
      try {
        return await dial();
      } catch (err) {
        if (!(err instanceof DialError) || err.code !== "asleep" || this.stopped || Date.now() + WAKING_RETRY_MS > until) throw err;
        await Bun.sleep(WAKING_RETRY_MS);
      }
    }
  }

  /** Dials with a kept invite. A refused invite throws (from the user) or is dropped; unreachable: retried. */
  private async finishInvite(f: FriendRow, o: { fromUser: boolean }): Promise<FriendRow> {
    if (!f.pending_invite) return f;
    const inv = await parseInvite(f.pending_invite);
    const ourRelay = this.d.relayUrl();
    if (!ourRelay) return f;
    const hello = {
      role: "friend",
      secret: inv.secret,
      name: cleanName(this.d.ownerName()) || "A friend",
      key: this.d.identity.publicJwk,
      relay: ourRelay,
      pass: await this.d.gate.issuePass(inv.aid),
    };
    let dialed: Dialed;
    try {
      dialed = await this.whileWaking(() =>
        this.dialFriend({ relayUrl: inv.relayUrl, aid: inv.aid, credential: { ticket: inv.ticket }, hello }),
      );
    } catch (err) {
      const code = err instanceof DialError ? err.code : undefined;
      if (code === "rejected" || code === "bad_pass" || code === "bad_secret" || code === "unknown_device") {
        this.d.db.query("UPDATE friends SET pending_invite = NULL, invite_expires_at = NULL WHERE id = ?").run(f.id);
        const gone = this.setStatus(this.get(f.id), "removed");
        if (o.fromUser) throw RpcError.invalidParams("That invite has expired or was already used: ask for a new one");
        this.d.notify(`The invite from ${gone.label} had expired or was already used: ask them for a new one.`);
        return gone;
      }
      // About us (banned, or no good lm-attest yet): not the invite's fault. While banned nothing is dialed; the
      // link coming back (the ban lifted) tries again.
      if (this.refusedUs(code)) {
        log.info("friend invite: can't reach friends from the relay right now", { friend: f.id, code });
        if (!this.d.banned?.()) this.tryAgain(f.id, f.updated_at);
        if (o.fromUser && code === "assistant_banned")
          throw RpcError.invalidParams("This assistant can't reach friends right now (the relay refused it).");
        return f;
      }
      log.info("friend invite: their assistant is unreachable; will retry", { friend: f.id, code: code ?? String(err) });
      this.tryAgain(f.id, f.updated_at);
      this.schedule();
      return this.get(f.id);
    }
    dialed.close();
    const row = this.d.db
      .query(
        "UPDATE friends SET status = 'friends', pass = ?, pending_invite = NULL, invite_expires_at = NULL, next_try_at = NULL, updated_at = ? WHERE id = ? RETURNING *",
      )
      .get(dialed.reply.pass, this.now(), f.id) as FriendRow;
    this.d.setSharingLabel(row.id, row.label);
    this.changed(row);
    this.d.notify(`You and ${row.label} are now friends. Choose what to share with them in Friends.`);
    log.info("became friends (their invite)", { friend: row.id });
    return row;
  }

  /**
   * A friend's assistant says hello on a relay channel (sessions.ts). With our invite's ticket (`jti`) it
   * becomes our friend (checked: its key is the one it connected with, its pass is signed by it for us, and
   * it uses our relay); with a pass it must be a friend still. A refusal code, or undefined to go on.
   */
  async admit(did: string, hello: Record<string, unknown>, jti: string | undefined): Promise<string | undefined> {
    try {
      return await this.admitting(did, hello, jti);
    } finally {
      // The hello spent our invite's ticket (sessions.ts redeems it first), whatever came of it: the gateway
      // mirror sends the spent tickets, so a used invite stops waking a hosted machine (gateway-mirror.ts).
      if (jti !== undefined) this.onFriendStatusChanged();
    }
  }

  private async admitting(did: string, hello: Record<string, unknown>, jti: string | undefined): Promise<string | undefined> {
    const known = this.byAid(did);
    if (jti === undefined) {
      if (!known || (known.status !== "friends" && known.status !== "invited")) return "unknown_device";
      // We opened their invite and they let us in (our side missed it): we're friends.
      if (known.status === "invited") {
        this.d.db.query("UPDATE friends SET pending_invite = NULL, invite_expires_at = NULL WHERE id = ?").run(known.id);
        this.setStatus(this.get(known.id), "friends");
      }
      return undefined;
    }
    const invite = this.d.db.query("SELECT * FROM friend_invites WHERE jti = ?").get(jti) as {
      label: string;
      created_at: number;
    } | null;
    if (!invite) return "rejected";
    // An invite made before we removed this key never brings it back; only a new one does.
    if (known?.status === "removed" && invite.created_at < known.updated_at) return "rejected";
    const { key, relay, pass, name } = hello;
    if (!key || typeof key !== "object" || typeof relay !== "string" || typeof pass !== "string") return "bad_hello";
    const ourRelay = this.d.relayUrl();
    if (!ourRelay || !sameRelay(relay, ourRelay)) return "bad_hello";
    try {
      if ((await keyId(key as never)) !== did) return "bad_hello";
      const { claims } = await verify("lm-pass", pass, { now: Math.floor(this.now() / 1000), id: did });
      if (claims.aid !== did || claims.did !== this.d.identity.id) return "bad_hello";
    } catch {
      return "bad_hello";
    }
    const theirName = cleanName(typeof name === "string" ? name : "") || "A friend";
    const now = this.now();
    if (known?.status === "friends") {
      // Already friends (they lost our pass, or set up again): keep the friendship, take the new way back.
      this.d.db
        .query("UPDATE friends SET jwk = ?, relay_url = ?, pass = ?, updated_at = ? WHERE id = ?")
        .run(JSON.stringify(key), relay, pass, now, known.id);
      return undefined;
    }
    // A fresh friendship, even with a key we removed before: nothing is shared until the owner chooses.
    if (known) this.d.forgetSharing(known.id);
    const row = known
      ? (this.d.db
          .query(
            "UPDATE friends SET jwk = ?, relay_url = ?, label = ?, their_name = ?, status = 'friends', pass = ?, pending_invite = NULL, invite_expires_at = NULL, updated_at = ? WHERE id = ? RETURNING *",
          )
          .get(JSON.stringify(key), relay, invite.label, theirName, pass, now, known.id) as FriendRow)
      : (this.d.db
          .query(
            "INSERT INTO friends (id, aid, jwk, relay_url, label, their_name, status, pass, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 'friends', ?, ?, ?) RETURNING *",
          )
          .get(newId(), did, JSON.stringify(key), relay, invite.label, theirName, pass, now, now) as FriendRow);
    this.d.setSharingLabel(row.id, row.label);
    this.changed(row);
    log.info("became friends (our invite)", { friend: row.id });
    this.d.notify(`${row.label} opened your invite: you're now friends. Choose what to share with them in Friends.`);
    try {
      this.d.friendAdded?.(row);
    } catch (err) {
      log.warn("telling the owner about a new friend failed", { error: String(err) });
    }
    return undefined;
  }

  /**
   * Remove (silent: they aren't told): their key is refused from now on, open channels close, their pending
   * cards expire, what was shared with them is forgotten. Only a new invite from us makes them a friend again.
   */
  remove(id: string): void {
    const f = this.get(id);
    if (f.status === "removed") return;
    this.d.db.query("UPDATE friends SET pass = NULL, pending_invite = NULL, invite_expires_at = NULL WHERE id = ?").run(f.id);
    this.setStatus(this.get(f.id), "removed");
    this.dropAll(f.id);
    this.d.expireCards(f.id);
    this.d.forgetSharing(f.id);
  }

  /** Nothing more goes to or comes from this friend: the outbox, open conversations and channels end. */
  private dropAll(friendId: string) {
    const now = this.now();
    this.d.db
      .query(
        "UPDATE friend_messages SET failed_at = ? WHERE friend_id = ? AND direction = 'out' AND delivered_at IS NULL AND failed_at IS NULL",
      )
      .run(now, friendId);
    this.d.db
      .query("UPDATE friend_messages SET answered_at = ? WHERE friend_id = ? AND direction = 'in' AND kind = 'ask' AND answered_at IS NULL")
      .run(now, friendId);
    const open = this.d.db
      .query("UPDATE friend_conversations SET state = 'done', updated_at = ? WHERE friend_id = ? AND state != 'done' RETURNING *")
      .all(now, friendId) as ConversationRow[];
    for (const c of open) this.publishConversation(c);
    for (const l of this.links.get(friendId) ?? []) l.close();
  }

  // ---- asking (our side chats) ----

  /**
   * The owner asks a friend something (friend_ask, or a Feed suggestion): a side chat starts, which writes
   * to their assistant from only what we share with them, and relays the result to `originChatId`.
   */
  ask(friend: FriendRow, request: string, originChatId: string | null): ConversationRow {
    if (friend.status !== "friends") throw RpcError.conflict(`You and ${friend.label} aren't friends`);
    const now = this.now();
    const started = this.d.db
      .query("SELECT COUNT(*) AS n FROM friend_conversations WHERE direction = 'out' AND created_at > ?")
      .get(now - 3600_000) as { n: number };
    if (started.n >= this.d.limits().maxOutboundPerHour)
      throw RpcError.conflict(`That's ${this.d.limits().maxOutboundPerHour} conversations with friends this hour; try again later`);
    const conv = this.d.db
      .query(
        "INSERT INTO friend_conversations (id, friend_id, direction, origin_chat_id, request, turns, state, created_at, updated_at) VALUES (?, ?, 'out', ?, ?, 0, 'open', ?, ?) RETURNING *",
      )
      .get(newId(), friend.id, originChatId, request.slice(0, 4000), now, now) as ConversationRow;
    this.publishConversation(conv);
    this.runSide(friend.id, conv.id);
    return conv;
  }

  /** The side chat writes its next message to their assistant (one per answer it got). */
  sendAsk(conversationId: string, text: string): string | undefined {
    const c = this.conversation(conversationId);
    const f = this.get(c.friend_id);
    if (c.direction !== "out" || c.state === "done" || f.status !== "friends") return "This conversation is over.";
    if (c.turns >= this.d.limits().maxTurns) return `That's ${this.d.limits().maxTurns} exchanges: finish with what you have.`;
    if (this.awaitingReply(c)) return "Wait for their answer first.";
    const conv = this.d.db
      .query("UPDATE friend_conversations SET turns = turns + 1, state = 'open', updated_at = ? WHERE id = ? RETURNING *")
      .get(this.now(), c.id) as ConversationRow;
    this.publishConversation(conv);
    this.enqueue(f, { kind: "ask", text: text.slice(0, MAX_TEXT), conversationId: c.id });
    return undefined;
  }

  /** The side chat is done: the result goes to the chat that asked, and their assistant is told it ended. */
  finish(conversationId: string, result: string, outcome: SideOutcome = "answer"): void {
    const c = this.conversation(conversationId);
    if (c.direction !== "out" || c.state === "done") return;
    const conv = this.d.db
      .query("UPDATE friend_conversations SET state = 'done', result = ?, updated_at = ? WHERE id = ? RETURNING *")
      .get(result.slice(0, 4000), this.now(), c.id) as ConversationRow;
    this.publishConversation(conv);
    const f = this.get(c.friend_id);
    if (f.status === "friends" && c.turns > 0) this.enqueue(f, { kind: "end", text: "", conversationId: c.id });
    this.d.relay(f, conv, result, outcome);
  }

  /** Our ask is out and its answer hasn't come. */
  private awaitingReply(c: ConversationRow): boolean {
    const n = this.d.db
      .query(
        "SELECT SUM(direction = 'out' AND kind = 'ask') AS asks, SUM(direction = 'in' AND kind IN ('reply', 'end')) AS answers FROM friend_messages WHERE conversation_id = ? AND friend_id = ?",
      )
      .get(c.id, c.friend_id) as { asks: number | null; answers: number | null };
    return (n.asks ?? 0) > (n.answers ?? 0);
  }

  private runSide(friendId: string, conversationId: string) {
    const prev = this.siding.get(conversationId) ?? Promise.resolve();
    const next = prev
      .then(async () => {
        const c = this.conversation(conversationId);
        const f = this.get(friendId);
        if (c.state === "done" || f.status !== "friends") return;
        await this.d.side(f, c, this.messages(f.id, { conversationId }));
      })
      .catch((err) => {
        if (err instanceof FreeLimitError) return this.sideLater(friendId, conversationId);
        log.warn("a side chat failed", { conversation: conversationId, error: String(err) });
        this.finish(conversationId, "Something went wrong on my side, so I couldn't finish asking. Try again.", "failed");
      })
      .finally(() => {
        if (this.siding.get(conversationId) === next) this.siding.delete(conversationId);
      });
    this.siding.set(conversationId, next);
  }

  /** The free models refused the side chat's run: it runs again after the pause, until GIVE_UP_MS. */
  private sideLater(friendId: string, conversationId: string) {
    this.pause();
    const c = this.conversation(conversationId);
    if (c.state === "done") return;
    if (this.now() - c.created_at >= GIVE_UP_MS)
      return this.finish(conversationId, "I couldn't get an answer in 3 days. Try asking again.", "failed");
    const t = setTimeout(
      () => {
        if (!this.stopped) this.runSide(friendId, conversationId);
      },
      Math.max(0, this.pausedUntil - this.now()),
    );
    t.unref?.();
  }

  private pause() {
    this.pausedUntil = Math.max(this.pausedUntil, this.now() + FREE_LIMIT_PAUSE_MS);
    log.info("the free models refused a friend session; friends wait", { until: this.pausedUntil });
  }

  // ---- answering (theirs) ----

  /** Our side's late answer (the owner sent a drafted answer, or declined): into an inbound conversation. */
  sendReply(conversationId: string, text: string): boolean {
    const c = this.conversation(conversationId);
    const f = this.get(c.friend_id);
    if (c.direction !== "in" || c.state === "done" || f.status !== "friends") return false;
    const conv = this.d.db
      .query("UPDATE friend_conversations SET state = 'open', updated_at = ? WHERE id = ? RETURNING *")
      .get(this.now(), c.id) as ConversationRow;
    this.publishConversation(conv);
    this.enqueue(f, { kind: "reply", text: text.slice(0, MAX_TEXT), conversationId: c.id });
    return true;
  }

  conversation(id: string): ConversationRow {
    const c = this.d.db.query("SELECT * FROM friend_conversations WHERE id = ?").get(id) as ConversationRow | null;
    if (!c) throw RpcError.notFound("Conversation");
    return c;
  }

  conversations(friendId: string): FriendConversation[] {
    return (
      this.d.db
        .query("SELECT * FROM friend_conversations WHERE friend_id = ? ORDER BY updated_at DESC LIMIT 200")
        .all(friendId) as ConversationRow[]
    ).map(toConversation);
  }

  private publishConversation(c: ConversationRow) {
    this.d.events.publish({ type: "friend.conversation", conversation: toConversation(c) });
  }

  /** A friend's log, newest last (`before`: older pages). */
  messages(friendId: string, opts: { conversationId?: string; limit?: number; before?: number } = {}): FriendMessage[] {
    const params: Array<string | number> = [
      friendId,
      ...(opts.conversationId ? [opts.conversationId] : []),
      opts.before ?? Number.MAX_SAFE_INTEGER,
      opts.limit ?? 200,
    ];
    const rows = this.d.db
      .query(
        `SELECT * FROM friend_messages WHERE friend_id = ? ${opts.conversationId ? "AND conversation_id = ?" : ""} AND created_at < ?
         ORDER BY created_at DESC, rowid DESC LIMIT ?`,
      )
      .all(...params) as MessageRow[];
    return rows.reverse().map(toMessage);
  }

  private enqueue(friend: FriendRow, m: { kind: FriendMessageKind; text?: string; conversationId?: string }): MessageRow {
    const row = this.d.db
      .query(
        "INSERT INTO friend_messages (id, friend_id, conversation_id, direction, kind, text, created_at) VALUES (?, ?, ?, 'out', ?, ?, ?) RETURNING *",
      )
      .get(newId(), friend.id, m.conversationId ?? null, m.kind, m.text ?? "", this.now()) as MessageRow;
    this.d.events.publish({ type: "friend.message", message: toMessage(row) });
    // An open channel takes it now; otherwise dial.
    const open = [...(this.links.get(friend.id) ?? [])];
    if (open.length) open[open.length - 1]!.send(row);
    else void this.flush(friend.id);
    return row;
  }

  // ---- delivery ----

  /** Every friend with something waiting, spread over a few seconds (at start, and when the relay comes back). */
  flushAll(spreadMs = 5_000): void {
    if (this.dormant) return;
    this.prune();
    this.giveUp();
    const ids = this.d.db
      .query("SELECT DISTINCT friend_id FROM friend_messages WHERE direction = 'out' AND delivered_at IS NULL AND failed_at IS NULL")
      .all() as { friend_id: string }[];
    const invited = this.d.db.query("SELECT id FROM friends WHERE status = 'invited'").all() as { id: string }[];
    for (const { friend_id } of ids) this.later(() => void this.flush(friend_id), Math.random() * spreadMs);
    for (const { id } of invited) this.later(() => void this.retryInvite(id), Math.random() * spreadMs);
    this.pump();
    this.schedule();
  }

  private later(f: () => void, ms: number) {
    const t = setTimeout(() => !this.stopped && f(), ms);
    t.unref?.();
  }

  private async retryInvite(id: string) {
    const f = this.get(id);
    if (f.status !== "invited" || this.dormant) return;
    if ((f.invite_expires_at ?? 0) <= this.now()) {
      this.d.db.query("UPDATE friends SET pending_invite = NULL, invite_expires_at = NULL WHERE id = ?").run(f.id);
      this.setStatus(this.get(f.id), "removed");
      this.d.notify(`Couldn't reach ${f.label}'s assistant before their invite expired: ask them for a new one.`);
      return;
    }
    try {
      await this.finishInvite(f, { fromUser: false });
    } catch (err) {
      log.warn("finishing an invite failed", { friend: id, error: String(err) });
    }
  }

  /** Dials the friend and delivers its outbox; on failure, the schedule tries again. */
  flush(friendId: string): Promise<void> {
    const running = this.flushing.get(friendId);
    if (running) return running;
    const p = this.deliver(friendId)
      .catch((err) => log.warn("delivering to a friend failed", { friend: friendId, error: String(err) }))
      .finally(() => {
        this.flushing.delete(friendId);
        this.schedule();
      });
    this.flushing.set(friendId, p);
    return p;
  }

  private outbox(friendId: string): MessageRow[] {
    return this.d.db
      .query(
        "SELECT * FROM friend_messages WHERE friend_id = ? AND direction = 'out' AND delivered_at IS NULL AND failed_at IS NULL ORDER BY created_at, rowid",
      )
      .all(friendId) as MessageRow[];
  }

  /** A friend dial: direct first (no TURN), then through TURN. Told it's an assistant, not a device. */
  private async dialFriend(o: {
    relayUrl: string;
    aid: string;
    credential: DialCredential;
    hello: Record<string, unknown>;
  }): Promise<Dialed> {
    if (this.d.banned?.()) throw new DialError("this assistant is banned at the relay", "assistant_banned");
    try {
      return await this.dialOnce(o);
    } catch (err) {
      // The relay refused our lm-attest (missing, expired): renew it, then once more.
      if (!(err instanceof DialError) || err.code !== "attest_required" || !this.d.renewAttest) throw err;
      if (!(await this.d.renewAttest())) throw err;
      return this.dialOnce(o);
    }
  }

  private async dialOnce(o: {
    relayUrl: string;
    aid: string;
    credential: DialCredential;
    hello: Record<string, unknown>;
  }): Promise<Dialed> {
    const d = this.d.dial ?? dial;
    // Our assistant's own lm-attest, never a device's (localmuse-relay PROTOCOL.md, friend connects).
    const base = { ...o, identity: this.d.identity, peer: "assistant" as const, attest: this.d.attest?.() ?? "" };
    try {
      return await d({ ...base, turn: false, timeoutMs: DIRECT_DIAL_MS });
    } catch (err) {
      // Refusals are final; only a path that didn't work is tried again through TURN.
      if (err instanceof DialError && err.code !== "timeout" && err.code !== "closed" && err.code !== undefined) throw err;
      return d(base);
    }
  }

  /** A refusal that's about us at the relay, not the friend: never read as "they removed us". */
  private refusedUs(code: string | undefined): boolean {
    if (code === "assistant_banned") {
      this.d.onBanned?.();
      return true;
    }
    return code === "attest_required";
  }

  private async deliver(friendId: string): Promise<void> {
    if (this.stopped || this.dormant || !this.d.relayUrl()) return;
    const f = this.get(friendId);
    if (!this.outbox(friendId).length) return;
    if (f.status !== "friends" || !f.pass) return;
    let dialed: Dialed;
    try {
      dialed = await this.dialFriend({ relayUrl: f.relay_url, aid: f.aid, credential: { pass: f.pass }, hello: { role: "friend" } });
    } catch (err) {
      const code = err instanceof DialError ? err.code : undefined;
      // About us (no good lm-attest yet, or banned): not about them. Tried again later; while banned, the link
      // coming back (the ban lifted) flushes everything.
      if (this.refusedUs(code)) {
        log.info("can't reach friends from the relay right now", { friend: f.id, code });
        if (!this.d.banned?.()) this.tryAgain(f.id, this.outbox(f.id)[0]?.created_at ?? this.now());
        return;
      }
      // They removed us (or reset): stop trying, and say so where we were asking.
      if (code === "unknown_device" || code === "bad_pass") {
        log.info("friend refused us; marking removed", { friend: f.id, code });
        this.theyRemovedUs(f);
        return;
      }
      log.info("friend unreachable; will retry", { friend: f.id, code: code ?? String(err) });
      this.tryAgain(f.id, this.outbox(f.id)[0]?.created_at ?? this.now());
      return;
    }
    this.d.db.query("UPDATE friends SET next_try_at = NULL WHERE id = ?").run(f.id);
    if (typeof dialed.reply.pass === "string") this.d.db.query("UPDATE friends SET pass = ? WHERE id = ?").run(dialed.reply.pass, f.id);
    const end = new LinkEnd(
      this,
      f.id,
      (t) => dialed.socket.send(t),
      () => dialed.close(),
    );
    dialed.socket.addEventListener("message", (e) => void end.received(String((e as MessageEvent).data)));
    void dialed.closed.then(() => end.closed());
    end.open({ linger: true });
    await dialed.closed;
    const left = this.outbox(f.id)[0];
    if (left && !this.stopped) this.tryAgain(f.id, left.created_at);
  }

  private theyRemovedUs(f: FriendRow) {
    const open = this.d.db
      .query("SELECT * FROM friend_conversations WHERE friend_id = ? AND direction = 'out' AND state != 'done'")
      .all(f.id) as ConversationRow[];
    this.d.db.query("UPDATE friends SET pass = NULL WHERE id = ?").run(f.id);
    this.setStatus(this.get(f.id), "removed");
    this.dropAll(f.id);
    // What to do next, too: they're gone from Friends, and only a new invite brings them back.
    for (const c of open)
      this.d.relay(
        f,
        c,
        `${f.label}'s assistant isn't taking messages, so ${f.label} is no longer in your Friends. A new invite can make you friends again.`,
        "failed",
      );
  }

  /** The next time something is due: a retry, a give-up, an invite to expire (the wake clock). */
  nextDueAt(): number | undefined {
    if (this.dormant) return undefined;
    const r = this.d.db
      .query(
        `SELECT MIN(t) AS at FROM (
           SELECT next_try_at AS t FROM friends WHERE status IN ('friends', 'invited') AND next_try_at IS NOT NULL
           UNION ALL SELECT invite_expires_at FROM friends WHERE status = 'invited' AND invite_expires_at IS NOT NULL
           UNION ALL SELECT MIN(created_at) + ${GIVE_UP_MS} FROM friend_messages WHERE direction = 'out' AND delivered_at IS NULL AND failed_at IS NULL)`,
      )
      .get() as { at: number | null };
    return r.at ?? undefined;
  }

  /** When questions waiting for room (the answering caps, a free-models pause) are next looked at: due work (wake clock). */
  nextAnswerAt(): number | undefined {
    return this.dormant ? undefined : this.pumpAt;
  }

  /** A try didn't get through: the next one, from the oldest waiting message's (or the invite's) time. */
  private tryAgain(friendId: string, since: number) {
    this.d.db
      .query("UPDATE friends SET next_try_at = ? WHERE id = ?")
      .run(Math.max(nextRetryAt(since, this.now()), this.now() + 30_000), friendId);
  }

  /** One timer for every friend: at the next due time, retry what's due and give up what's too old. */
  private schedule() {
    if (this.stopped) return;
    const at = this.nextDueAt(); // none while dormant
    if (at === undefined) {
      clearTimeout(this.timer);
      this.timer = this.timerAt = undefined;
      return;
    }
    if (this.timer && this.timerAt === at) return;
    clearTimeout(this.timer);
    this.timerAt = at;
    this.timer = setTimeout(
      () => {
        this.timer = this.timerAt = undefined;
        this.due();
      },
      Math.min(Math.max(0, at - this.now()), 2 ** 31 - 1),
    );
    this.timer.unref?.();
  }

  private due() {
    if (this.stopped || this.dormant) return;
    this.giveUp();
    const now = this.now();
    const rows = this.d.db
      .query(
        "SELECT id, status, invite_expires_at FROM friends WHERE status IN ('friends', 'invited') AND (next_try_at <= ? OR invite_expires_at <= ?)",
      )
      .all(now, now) as { id: string; status: FriendStatus }[];
    for (const r of rows) {
      this.d.db.query("UPDATE friends SET next_try_at = NULL WHERE id = ?").run(r.id);
      if (r.status === "invited") void this.retryInvite(r.id);
      else void this.flush(r.id);
    }
    this.schedule();
  }

  /** Messages older than GIVE_UP_MS aren't sent any more; a side chat that was waiting on one says so. */
  private giveUp() {
    const now = this.now();
    const failed = this.d.db
      .query(
        "UPDATE friend_messages SET failed_at = ? WHERE direction = 'out' AND delivered_at IS NULL AND failed_at IS NULL AND created_at <= ? RETURNING *",
      )
      .all(now, now - GIVE_UP_MS) as MessageRow[];
    const convs = new Set(failed.filter((m) => m.kind === "ask" && m.conversation_id).map((m) => m.conversation_id!));
    for (const id of convs) {
      const c = this.d.db.query("SELECT * FROM friend_conversations WHERE id = ?").get(id) as ConversationRow | null;
      if (!c || c.state === "done") continue;
      const f = this.get(c.friend_id);
      this.finish(c.id, `Couldn't reach ${f.label}'s assistant (tried for 3 days).`, "failed");
    }
    for (const m of failed) this.d.events.publish({ type: "friend.message", message: toMessage(m) });
  }

  /** Conversations that ended long ago, and their messages, are dropped. */
  private prune() {
    const before = this.now() - RETENTION_MS;
    this.d.db
      .query(
        "DELETE FROM friend_messages WHERE created_at < ? AND (conversation_id IS NULL OR conversation_id IN (SELECT id FROM friend_conversations WHERE state = 'done' AND updated_at < ?))",
      )
      .run(before, before);
    this.d.db.query("DELETE FROM friend_conversations WHERE state = 'done' AND updated_at < ?").run(before);
    this.d.db.query("DELETE FROM friend_invites WHERE expires_at < ?").run(before);
  }

  /** A friend's assistant dialed in (sessions.ts): serve the friends link on that channel. */
  attach(did: string, peer: DevicePeer): { message(text: string): Promise<void>; closed(): void } {
    const f = this.byAid(did);
    if (!f || f.status !== "friends" || this.dormant) {
      peer.close();
      return { message: async () => {}, closed: () => {} };
    }
    const end = new LinkEnd(
      this,
      f.id,
      (t) => peer.send(t),
      () => peer.close(),
    );
    end.open({ linger: false });
    return { message: (t) => end.received(t), closed: () => end.closed() };
  }

  /** @internal LinkEnd */
  register(friendId: string, end: LinkEnd, open: boolean) {
    const set = this.links.get(friendId) ?? new Set();
    if (open) set.add(end);
    else set.delete(end);
    if (set.size) this.links.set(friendId, set);
    else this.links.delete(friendId);
  }

  /** @internal LinkEnd: what to send when a channel opens. */
  pendingFor(friendId: string): MessageRow[] {
    if (this.get(friendId).status !== "friends") return [];
    return this.outbox(friendId);
  }

  /** @internal LinkEnd: whether a conversation with them is live (an answer is coming on one side). */
  live(friendId: string): boolean {
    const waiting = this.d.db
      .query(
        `SELECT 1 FROM friend_conversations c WHERE c.friend_id = ? AND c.state = 'open' AND c.direction = 'out'
           AND (SELECT COUNT(*) FROM friend_messages WHERE conversation_id = c.id AND direction = 'out' AND kind = 'ask')
             > (SELECT COUNT(*) FROM friend_messages WHERE conversation_id = c.id AND direction = 'in' AND kind IN ('reply', 'end'))
         LIMIT 1`,
      )
      .get(friendId);
    if (waiting) return true;
    return !!this.d.db
      .query("SELECT 1 FROM friend_messages WHERE friend_id = ? AND direction = 'in' AND kind = 'ask' AND answered_at IS NULL LIMIT 1")
      .get(friendId);
  }

  /** @internal LinkEnd: a channel closed with messages of ours unacknowledged: send them again soon. */
  unacked(friendId: string) {
    if (this.stopped) return;
    this.later(() => void this.flush(friendId), 2_000);
  }

  /** @internal LinkEnd */
  delivered(id: string) {
    const row = this.d.db
      .query("UPDATE friend_messages SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL RETURNING *")
      .get(this.now(), id) as MessageRow | null;
    if (row) this.d.events.publish({ type: "friend.message", message: toMessage(row) });
  }

  /** @internal LinkEnd: a message from their assistant; false = refused (not stored, not acknowledged). */
  receive(friendId: string, w: Extract<Wire, { t: "msg" }>): boolean {
    const f = this.get(friendId);
    if (f.status !== "friends") return false;
    if (typeof w.id !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(w.id) || typeof w.text !== "string") return false;
    if (!["ask", "reply", "waiting", "end"].includes(w.kind)) return false;
    if (typeof w.conversation !== "string" || !/^[A-Za-z0-9_-]{8,64}$/.test(w.conversation)) return false;
    const id = `${f.id}.${w.id}`;
    // Message IDs are the sender's: one sent twice is stored (and handled) once.
    if (this.d.db.query("SELECT 1 FROM friend_messages WHERE id = ?").get(id)) return true;
    if (w.kind !== "ask" && !this.acceptsAnswer(f, w.conversation, w.kind)) return false;
    if (w.kind === "ask" && !this.roomForAsk(f, w.conversation)) return false;
    const row = this.d.db
      .query(
        "INSERT INTO friend_messages (id, friend_id, conversation_id, direction, kind, text, created_at, delivered_at) VALUES (?, ?, ?, 'in', ?, ?, ?, ?) RETURNING *",
      )
      .get(id, f.id, w.conversation, w.kind, w.text.slice(0, MAX_TEXT), this.now(), this.now()) as MessageRow;
    const message = toMessage(row);
    this.d.events.publish({ type: "friend.message", message });
    if (w.kind === "ask") this.inboundAsk(f, row);
    else this.answerCame(f, message);
    return true;
  }

  /**
   * Checked before a question is stored (#45): past the hourly limit one more is kept and told "too many"
   * (inboundAsk), the rest are refused (their assistant tries again later); and a friend's stored messages and
   * conversations are capped.
   */
  private roomForAsk(f: FriendRow, conversationId: string): boolean {
    const q = <T>(sql: string, ...args: Array<string | number>) => this.d.db.query(sql).get(...args) as T;
    const asked = q<{ n: number }>(
      "SELECT COUNT(*) AS n FROM friend_messages WHERE friend_id = ? AND direction = 'in' AND kind = 'ask' AND created_at > ?",
      f.id,
      this.now() - 3600_000,
    );
    if (asked.n > this.d.limits().maxInboundPerHour) return false;
    const stored = q<{ n: number }>("SELECT COUNT(*) AS n FROM friend_messages WHERE friend_id = ? AND direction = 'in'", f.id);
    if (stored.n >= MAX_STORED_PER_FRIEND.messages) return false;
    if (q("SELECT 1 FROM friend_conversations WHERE id = ?", conversationId)) return true;
    const started = q<{ n: number }>("SELECT COUNT(*) AS n FROM friend_conversations WHERE friend_id = ? AND direction = 'in'", f.id);
    return started.n < MAX_STORED_PER_FRIEND.conversations;
  }

  /** An answer only for a side chat of ours that's waiting for one, at most one per message we sent. */
  private acceptsAnswer(f: FriendRow, conversationId: string, kind: FriendMessageKind): boolean {
    const c = this.d.db
      .query("SELECT * FROM friend_conversations WHERE id = ? AND friend_id = ? AND direction = 'out'")
      .get(conversationId, f.id) as ConversationRow | null;
    if (!c || c.state === "done") return false;
    const n = this.d.db
      .query(
        `SELECT SUM(direction = 'out' AND kind = 'ask') AS asks, SUM(direction = 'in' AND kind IN ('reply', 'end')) AS answers,
                SUM(direction = 'in' AND kind = 'waiting') AS waits FROM friend_messages WHERE conversation_id = ?`,
      )
      .get(c.id) as { asks: number | null; answers: number | null; waits: number | null };
    if (kind === "waiting") return (n.waits ?? 0) < (n.asks ?? 0) * 2;
    return (n.answers ?? 0) < (n.asks ?? 0);
  }

  private answerCame(f: FriendRow, m: FriendMessage) {
    const c = this.conversation(m.conversationId!);
    const state = m.kind === "waiting" ? "waiting" : "open";
    const conv = this.d.db
      .query("UPDATE friend_conversations SET state = ?, updated_at = ? WHERE id = ? RETURNING *")
      .get(state, this.now(), c.id) as ConversationRow;
    this.publishConversation(conv);
    // "Checking with their owner" or "busy": the side chat waits for the answer itself.
    if (m.kind === "waiting") return;
    this.runSide(f.id, c.id);
  }

  private inboundAsk(f: FriendRow, m: MessageRow) {
    const id = m.conversation_id!;
    const now = this.now();
    const limits = this.d.limits();
    let conv = this.d.db.query("SELECT * FROM friend_conversations WHERE id = ?").get(id) as ConversationRow | null;
    const done = (text: string) => {
      this.d.db.query("UPDATE friend_messages SET answered_at = ? WHERE id = ?").run(now, m.id);
      if (!conv)
        this.d.db
          .query(
            "INSERT OR IGNORE INTO friend_conversations (id, friend_id, direction, turns, state, created_at, updated_at) VALUES (?, ?, 'in', 0, 'done', ?, ?)",
          )
          .run(id, f.id, now, now);
      this.enqueue(f, { kind: "end", text, conversationId: id });
    };
    if (conv && (conv.friend_id !== f.id || conv.direction !== "in")) {
      this.d.db.query("UPDATE friend_messages SET answered_at = ? WHERE id = ?").run(now, m.id);
      return;
    }
    const asked = this.d.db
      .query(
        "SELECT COUNT(*) AS n FROM friend_messages WHERE friend_id = ? AND direction = 'in' AND kind = 'ask' AND created_at > ? AND id != ?",
      )
      .get(f.id, now - 3600_000, m.id) as { n: number };
    if (asked.n >= limits.maxInboundPerHour) return done("Too many questions this hour; try again later.");
    if (!conv)
      conv = this.d.db
        .query(
          "INSERT INTO friend_conversations (id, friend_id, direction, origin_chat_id, turns, state, created_at, updated_at) VALUES (?, ?, 'in', NULL, 0, 'open', ?, ?) RETURNING *",
        )
        .get(id, f.id, now, now) as ConversationRow;
    if (conv.state === "done") return done("That conversation is over; start a new one.");
    if (conv.turns >= limits.maxTurns) return done(`That's ${limits.maxTurns} exchanges; start a new conversation.`);
    conv = this.d.db
      .query("UPDATE friend_conversations SET turns = turns + 1, updated_at = ? WHERE id = ? RETURNING *")
      .get(now, id) as ConversationRow;
    this.publishConversation(conv);
    this.pump();
  }

  /**
   * The answering queue: the oldest unanswered questions start while there's room across all friends
   * (maxConcurrentAnswers at once, maxAnswersPerHour). They run in parallel with the owner's own chats and
   * workers (decision of 2026-11-25: their own sessions, their own cap). Questions that must wait are told
   * "busy" once. Unanswered questions survive a restart (answered_at).
   */
  private pump() {
    if (this.stopped || this.dormant) return;
    clearTimeout(this.pumpTimer);
    this.pumpTimer = this.pumpAt = undefined;
    const limits = this.d.limits();
    const waiting = this.d.db
      .query(
        `SELECT m.* FROM friend_messages m JOIN friends f ON f.id = m.friend_id
         WHERE m.direction = 'in' AND m.kind = 'ask' AND m.answered_at IS NULL AND f.status = 'friends' ORDER BY m.created_at, m.rowid`,
      )
      .all() as MessageRow[];
    if (!waiting.length) return;
    // Waiting since GIVE_UP_MS (the free models kept refusing): they hear "couldn't get an answer".
    const stale = waiting.filter((m) => m.created_at <= this.now() - GIVE_UP_MS && !this.answering.has(m.conversation_id!));
    for (const m of stale) {
      m.answered_at = this.now();
      this.d.db.query("UPDATE friend_messages SET answered_at = ? WHERE id = ?").run(this.now(), m.id);
      this.toldBusy.delete(m.id);
      this.enqueue(this.get(m.friend_id), { kind: "reply", text: "Sorry, I couldn't get an answer.", conversationId: m.conversation_id! });
    }
    const paused = this.pausedUntil > this.now();
    const hour = this.d.db
      .query("SELECT COUNT(*) AS n FROM friend_messages WHERE direction = 'in' AND kind = 'ask' AND answer_started_at > ?")
      .get(this.now() - 3600_000) as { n: number };
    let started = hour.n;
    for (const m of waiting) {
      if (this.answering.has(m.conversation_id!) || m.answered_at) continue;
      const room = !paused && this.answering.size < limits.maxConcurrentAnswers && started < limits.maxAnswersPerHour;
      if (!room) {
        if (!this.toldBusy.has(m.id)) {
          this.toldBusy.add(m.id);
          this.enqueue(this.get(m.friend_id), {
            kind: "waiting",
            // Said by our assistant itself: no owner's name to get wrong ("My owner", decision of 2026-11-26).
            text: "I'm busy right now; I'll answer shortly.",
            conversationId: m.conversation_id!,
          });
        }
        continue;
      }
      started++;
      this.startAnswer(m);
    }
    if (waiting.some((m) => !this.answering.has(m.conversation_id!) && !m.answered_at)) {
      const wait = paused ? this.pausedUntil - this.now() : PUMP_MS;
      this.pumpAt = this.now() + wait;
      this.pumpTimer = setTimeout(() => this.pump(), wait);
      this.pumpTimer.unref?.();
    }
  }

  private startAnswer(m: MessageRow) {
    const id = m.conversation_id!;
    this.d.db.query("UPDATE friend_messages SET answer_started_at = ? WHERE id = ?").run(this.now(), m.id);
    const run = (async () => {
      const f = this.get(m.friend_id);
      const conv = this.conversation(id);
      const out = await this.d.answer(f, conv, this.messages(f.id, { conversationId: id }));
      this.d.db.query("UPDATE friend_messages SET answered_at = ? WHERE id = ?").run(this.now(), m.id);
      if (this.get(f.id).status !== "friends") return;
      const c = this.d.db
        .query("UPDATE friend_conversations SET state = ?, updated_at = ? WHERE id = ? RETURNING *")
        .get(out.kind === "waiting" ? "waiting" : out.kind === "end" ? "done" : "open", this.now(), id) as ConversationRow;
      this.publishConversation(c);
      const sent = this.enqueue(this.get(f.id), { kind: out.kind, text: out.text, conversationId: id });
      // Its own reply: a resumed session already has it.
      this.d.seen?.(id, [sent.id]);
    })()
      .catch((err) => {
        if (err instanceof FreeLimitError) {
          // Not answered, and not counted against the hour: it's tried again after the pause.
          this.pause();
          this.d.db.query("UPDATE friend_messages SET answer_started_at = NULL WHERE id = ?").run(m.id);
          return;
        }
        log.warn("answering a friend failed", { friend: m.friend_id, error: String(err) });
        this.d.db.query("UPDATE friend_messages SET answered_at = ? WHERE id = ?").run(this.now(), m.id);
        const f = this.get(m.friend_id);
        if (f.status === "friends") this.enqueue(f, { kind: "reply", text: "Sorry, I couldn't answer that just now.", conversationId: id });
      })
      .finally(() => {
        this.answering.delete(id);
        const done = this.d.db.query("SELECT answered_at FROM friend_messages WHERE id = ?").get(m.id) as {
          answered_at: number | null;
        } | null;
        if (done?.answered_at) this.toldBusy.delete(m.id);
        this.pump();
      });
    this.answering.set(id, run);
  }

  /** Settles once every answer and side chat in progress is done (tests). */
  async idle(): Promise<void> {
    while (this.answering.size || this.flushing.size || this.siding.size)
      await Promise.all([...this.answering.values(), ...this.flushing.values(), ...this.siding.values()]);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearTimeout(this.pumpTimer);
    this.pumpAt = undefined;
    for (const set of this.links.values()) for (const l of set) l.close();
  }
}

/** When to try again a message made at `createdAt`: 1, 5, 15 minutes after, then on the hour, with jitter. */
export function nextRetryAt(createdAt: number, now: number): number {
  const jitter = (ms: number) => ms * (Math.random() - 0.5) * 0.2;
  for (const at of RETRY_AT_MS) if (createdAt + at > now) return createdAt + at + jitter(at);
  const at = (Math.floor((now - createdAt) / RETRY_HOURLY_MS) + 1) * RETRY_HOURLY_MS;
  return createdAt + at + jitter(RETRY_HOURLY_MS);
}

/** One end of a channel between two friends' assistants: sends our outbox, takes theirs, acknowledges both. */
export class LinkEnd {
  private sentIds = new Set<string>();
  private lingerTimer?: ReturnType<typeof setTimeout>;
  private deadline?: ReturnType<typeof setTimeout>;
  private lingering = false;
  private ended = false;

  constructor(
    private readonly friends: Friends,
    private readonly friendId: string,
    private readonly write: (text: string) => void,
    private readonly shut: () => void,
  ) {}

  open(o: { linger: boolean }) {
    this.lingering = o.linger;
    this.friends.register(this.friendId, this, true);
    this.deadline = setTimeout(() => this.close(), MAX_CHANNEL_MS);
    this.deadline.unref?.();
    for (const m of this.friends.pendingFor(this.friendId)) this.send(m);
    this.touch();
  }

  send(m: MessageRow) {
    if (this.ended || this.sentIds.has(m.id)) return;
    this.sentIds.add(m.id);
    const w: Wire = {
      t: "msg",
      id: m.id,
      kind: m.kind,
      text: m.text,
      at: m.created_at,
      ...(m.conversation_id ? { conversation: m.conversation_id } : {}),
    };
    try {
      this.write(JSON.stringify(w));
    } catch {
      this.close();
    }
    this.touch();
  }

  async received(text: string) {
    if (this.ended) return;
    let w: Wire;
    try {
      w = JSON.parse(text) as Wire;
    } catch {
      return this.close();
    }
    if (w.t === "ack" && typeof w.id === "string") {
      if (this.sentIds.has(w.id)) this.friends.delivered(w.id);
    } else if (w.t === "msg") {
      if (this.friends.receive(this.friendId, w)) this.write(JSON.stringify({ t: "ack", id: w.id }));
    } else return this.close();
    this.touch();
  }

  /**
   * The dialing end hangs up once nothing has moved either way for LINGER_MS (LIVE_LINGER_MS while a
   * conversation with them is live) and nothing of ours is unacknowledged.
   */
  private touch() {
    if (!this.lingering || this.ended) return;
    clearTimeout(this.lingerTimer);
    const wait = this.friends.live(this.friendId) ? LIVE_LINGER_MS : LINGER_MS;
    this.lingerTimer = setTimeout(() => {
      if (this.unacked()) return this.touch();
      if (this.friends.live(this.friendId) && wait === LINGER_MS) return this.touch();
      this.close();
    }, wait);
  }

  private unacked(): boolean {
    return this.friends.pendingFor(this.friendId).some((m) => this.sentIds.has(m.id));
  }

  close() {
    if (this.ended) return;
    this.closed();
    this.shut();
  }

  closed() {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.lingerTimer);
    clearTimeout(this.deadline);
    this.friends.register(this.friendId, this, false);
    // Sent but not acknowledged (the channel dropped): sent again.
    if (this.unacked()) this.friends.unacked(this.friendId);
  }
}

function toMessage(r: MessageRow): FriendMessage {
  return {
    id: r.id,
    friendId: r.friend_id,
    ...(r.conversation_id ? { conversationId: r.conversation_id } : {}),
    direction: r.direction,
    kind: r.kind,
    text: r.text,
    createdAt: r.created_at,
    delivered: r.direction === "in" || r.delivered_at !== null,
  };
}

export function toConversation(c: ConversationRow): FriendConversation {
  return {
    id: c.id,
    friendId: c.friend_id,
    direction: c.direction,
    state: c.state,
    turns: c.turns,
    ...(c.request ? { request: c.request } : {}),
    ...(c.result ? { result: c.result } : {}),
    createdAt: c.created_at,
    updatedAt: c.updated_at,
  };
}

function newId(): string {
  return crypto.randomUUID().replaceAll("-", "");
}

/** A name from the other side (or typed): no control characters or quotes, one line, at most 60 characters. */
export function cleanName(s: string): string {
  return s
    .replace(/\s+/g, " ")
    .replace(/[\p{Cc}\p{Cf}"'`<>\\]/gu, "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60);
}

function sameRelay(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.protocol === y.protocol && x.host === y.host;
  } catch {
    return false;
  }
}

export interface FriendInvite {
  aid: string;
  key: JsonWebKey;
  ticket: string;
  secret: string;
  relayUrl: string;
  name: string;
}

/** Reads a friend invite link and checks its key is the one it names. */
export async function parseInvite(link: string): Promise<FriendInvite> {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    throw RpcError.invalidParams("That isn't a KrewBot friend invite");
  }
  const q = (k: string) => u.searchParams.get(k) ?? "";
  if (u.protocol !== "krewbot:" || u.host !== "friend") throw RpcError.invalidParams("That isn't a KrewBot friend invite");
  let key: JsonWebKey;
  try {
    key = JSON.parse(Buffer.from(q("k"), "base64url").toString("utf8")) as JsonWebKey;
  } catch {
    throw RpcError.invalidParams("That friend invite is damaged");
  }
  const aid = q("a");
  if (!aid || !q("t") || !q("s") || !/^wss?:\/\//.test(q("r")) || (await keyId(key as never).catch(() => "")) !== aid)
    throw RpcError.invalidParams("That friend invite is damaged");
  return { aid, key, ticket: q("t"), secret: q("s"), relayUrl: q("r"), name: cleanName(q("n")) || "A friend" };
}
