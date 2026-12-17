// WebRTC sessions through the relay (the relay's device connect): for each
// device the link let in, the assistant offers a data channel, binds it to the keys with lm-dtls, and
// once it's open serves the app's usual JSON-RPC over it, like a WebSocket connection.
//
// On the channel, before any RPC: the device says {t:"hello", name, platform[, secret]}; the assistant answers
// {t:"pass", pass} (a fresh 30-day pass for the device's key; for a pass that has expired within its grace, that
// same pass, and the connection serves nothing but relay.enroll until it's renewed). Until then a message is at most 64 KiB and only
// a few may wait behind the hello. A device that came with a ticket is paired
// at that moment, if its hello carries the QR's secret (the relay never sees it). One that came with a join (signed
// in with Apple) is checked against its account at its hello, which carries its Apple token and approval chain
// (the cloud's account protocol); a code pairing's hello may carry a `grant` the same way.
//
// Nothing the relay sends can take the process down: every path ends the session on an error instead.
import nodeDataChannel from "node-datachannel";
import type { Account, Invitee } from "../account/account.ts";
import { AccountRefusal } from "../account/apple.ts";
import { logger } from "../core/log.ts";
import type { DeviceRegistry } from "../devices/device-registry.ts";
import type { DevicePeer } from "../http/server.ts";
import type { Device, Platform } from "../protocol/models.ts";
import { FILE_CHANNEL, MAX_FILE_CHANNELS, serveFileChannel, type ChannelFiles } from "./files.ts";
import { Joiner, MAX_JOINED_BYTES, MAX_JOINED_BYTES_BEFORE_PASS, splitMessage } from "./framing.ts";
import type { RelayGate } from "./gate.ts";
import type { RelayLink, Room, Via } from "./link.ts";
import { sign, verify, type Identity } from "./signed.ts";
import { addVideoTrack, type VideoTrack } from "./video-track.ts";

/** A friend invite's ticket (friends.md) has a jti with this prefix: it can only make a friend. */
export const FRIEND_TICKET_PREFIX = "friend:";

const { PeerConnection } = nodeDataChannel;
type Pc = InstanceType<typeof PeerConnection>;
type Dc = ReturnType<Pc["createDataChannel"]>;

const log = logger("relay");

/** Largest RPC frame on the channel (iOS WebRTC's SCTP limit). */
export const MAX_MESSAGE_BYTES = 256 * 1024;
const PLATFORMS = new Set<Platform>(["iphone", "android", "mac", "cli"]);
/** Live sessions at once, overall and for one device key: each holds a native PeerConnection. */
export const MAX_SESSIONS = 32;
/** Of those, at most this many from keys that aren't the owner's devices (friends' assistants, new pairings). */
export const MAX_OTHER_SESSIONS = 8;
/** Friends' assistants' sessions at once. */
export const MAX_FRIEND_SESSIONS = 6;
/** How long a connection may stay "disconnected" (WebRTC lost the peer) before the session ends. */
export const LOST_PEER_MS = 15_000;
export const MAX_SESSIONS_PER_DEVICE = 4;
/** From accept to the device's hello on an open channel. */
export const HELLO_TIMEOUT_MS = 30_000;
/** Once paired, each end sends PING this often, and ends a channel it has heard nothing on for SILENT_MS:
 * WebRTC itself can take half a minute to notice a peer that vanished (and never says "disconnected"). */
export const PING_MS = 5_000;
export const SILENT_MS = 15_000;
export const PING = "ping";
const REFUSE_GRACE_MS = 250;
/** Messages the device may send while its hello is still being handled (the apps wait for the pass). */
export const MAX_EARLY_MESSAGES = 4;

export interface IceServer {
  urls: string | string[];
  username?: string;
  credential?: string;
}

interface Session {
  id: string;
  did: string;
  /**
   * A pass, a ticket (its jti: a ticket session must show the QR's secret in its hello), or a pass that has
   * expired within its grace (renew: the session may only renew it).
   */
  via: Via;
  pc?: Pc;
  dc?: Dc;
  /** The live video track offered with the channel (only where the browser can be streamed as video). */
  video?: VideoTrack;
  serve?: { message(text: string): Promise<void>; closed(): void };
  /** The hello is being handled: later messages wait in `early` until it's served. */
  helloing?: boolean;
  early?: string[];
  /** Puts big messages' pieces back together (framing.ts); `sent` numbers the big ones this side sends. */
  joiner?: Joiner;
  /** When anything last came from the device, and the ping that checks it (once paired). */
  heardAt?: number;
  /** Refused (refuse): the channel closes in a moment; nothing more is handled. */
  refused?: boolean;
  pingTimer?: ReturnType<typeof setInterval>;
  sent?: number;
  /** File channels open now (files.ts): closed with the session. */
  files?: Set<{ close(): void }>;
  /** The DTLS fingerprint the device signed (lm-dtls), checked again against the handshake's. */
  fp?: string;
  helloTimer?: ReturnType<typeof setTimeout>;
  /** A friend's assistant (friends.md), not one of the owner's devices: no RPC, events or files. */
  friend?: boolean;
  /** WebRTC lost the peer for now: the session ends unless it comes back in time. */
  lostTimer?: ReturnType<typeof setTimeout>;
  /**
   * The channel is open and the relay was told (`connected`): the relay forgot the session, so it lives on
   * its own until the channel or the connection ends.
   */
  detached?: boolean;
  /**
   * The relay had no TURN for this session (its ice said `turn: "limited"` or `"unavailable"`): it goes on
   * with STUN only, which most networks connect with; the device says what to do if ICE then fails.
   */
  turn?: "limited" | "unavailable";
  /** Signals are handled in order: a candidate must wait for the answer it follows (verified async). */
  signals: Promise<void>;
  ended: boolean;
}

/** SDP's DTLS fingerprint: "sha-256 AB:CD:…" (the first; for our own offer). */
export function fingerprintOf(sdp: string): string | undefined {
  return /a=fingerprint:(\S+ \S+)/.exec(sdp)?.[1];
}

/** "sha-256 ab:cd" and "SHA-256 AB:CD" are the same fingerprint. */
export function normalizeFingerprint(fp: string): string {
  const [alg = "", value = ""] = fp.trim().split(/\s+/);
  return `${alg.toLowerCase()} ${value.toUpperCase()}`;
}

/**
 * The one DTLS fingerprint a remote description declares, or undefined when it has none or several that
 * differ: a peer may use any of them, so an extra line would let a relay slip its own certificate in.
 */
export function soleFingerprintOf(sdp: string): string | undefined {
  const all = new Set([...sdp.matchAll(/^a=fingerprint:[ \t]*(\S+[ \t]+\S+)/gim)].map((m) => normalizeFingerprint(m[1]!)));
  return all.size === 1 ? [...all][0] : undefined;
}

/** The relay's ice message, kept to well-formed entries (a bad one must not reach the native code). */
export function iceServersFrom(v: unknown): IceServer[] {
  if (!Array.isArray(v)) return [];
  const out: IceServer[] = [];
  for (const s of v.slice(0, 8)) {
    if (!s || typeof s !== "object") continue;
    const { urls, username, credential } = s as Record<string, unknown>;
    const list = (Array.isArray(urls) ? urls : [urls]).filter(
      (u): u is string => typeof u === "string" && /^(stun|stuns|turn|turns):[^\s]+$/i.test(u) && u.length < 512,
    );
    if (!list.length) continue;
    out.push({
      urls: list,
      ...(typeof username === "string" ? { username } : {}),
      ...(typeof credential === "string" ? { credential } : {}),
    });
  }
  return out;
}

/** libdatachannel takes "turn:user:pass@host:port?transport=udp" strings. */
export function iceServerStrings(servers: IceServer[]): string[] {
  const out: string[] = [];
  for (const s of servers)
    for (const u of Array.isArray(s.urls) ? s.urls : [s.urls]) {
      if (!s.username) out.push(u);
      else {
        const [scheme, rest] = u.split(/:(.*)/s);
        out.push(`${scheme}:${encodeURIComponent(s.username)}:${encodeURIComponent(s.credential ?? "")}@${rest}`);
      }
    }
  return out;
}

export class RelaySessions {
  private sessions = new Map<string, Session>();

  constructor(
    private readonly d: {
      identity: Identity;
      link: Pick<RelayLink, "send">;
      gate: Pick<RelayGate, "issuePass" | "redeemTicket">;
      devices: Pick<DeviceRegistry, "byDid" | "get" | "addRelayDevice" | "full"> & Partial<Pick<DeviceRegistry, "setAccount">>;
      /** The KrewBot account (hosted only): joins and invites redeemed signed in with Apple. */
      account?: Pick<Account, "admitJoin" | "announceJoin" | "checkInvite" | "admitInvite" | "hosted">;
      /**
       * Serves the app's RPC on a connection (HttpServers.attachPeer); `renewFirst`: only relay.enroll until it
       * has renewed the pass.
       */
      attach: (peer: DevicePeer, opts?: { renewFirst?: boolean }) => { message(text: string): Promise<void>; closed(): void };
      /** Attachments and Library files, for the device's file channels (files.ts). */
      files?: () => ChannelFiles | undefined;
      /**
       * Friends' assistants (friends.md): a hello with `role: "friend"` is theirs. `admit` checks it (a friend
       * ticket's hello asks to become friends) and answers a refusal code, or undefined to go on; `attach` serves
       * the friends link on the channel. Friends never reach the app's RPC, events or files.
       */
      friends?: {
        /** `ticket`: the jti of the invite it came with (asks to become friends); absent: it came with a pass. */
        /** Friends is off (alpha): every friend's assistant is refused "unavailable", before any ticket is spent. */
        dormant?(): boolean;
        admit(did: string, hello: Record<string, unknown>, ticket: string | undefined): Promise<string | undefined>;
        attach(did: string, peer: DevicePeer): { message(text: string): Promise<void>; closed(): void };
      };
      /** The browser can be streamed as video here (a hosted server's screen): sessions offer a video track. */
      video?: () => boolean;
      now?: () => number;
      /** Tests shorten it. */
      helloTimeoutMs?: number;
      lostPeerMs?: number;
      pingMs?: number;
      silentMs?: number;
    },
  ) {}

  /** Live sessions (tests and status). */
  get count(): number {
    return this.sessions.size;
  }

  /**
   * Whether a new session may start (checked before accepting): its id is new ("busy" if not) and the caps
   * leave room ("too_many" at the overall cap); "evict" when only the device's own cap is in the way: a device
   * coming back with its pass (after a network change, say) may take the place of its oldest session, which
   * is most likely the dead one. Both refusals are retried by the device.
   */
  canAccept(session: string, did: string): Room {
    if (this.sessions.has(session)) return "busy";
    // Keys that aren't our devices (friends, a pairing) share a smaller room, so they can't lock a device out.
    const device = this.d.devices.byDid(did);
    if (!device || device.removed) {
      let others = 0;
      for (const o of this.sessions.values()) {
        const d = this.d.devices.byDid(o.did);
        if (!d || d.removed) others++;
      }
      if (others >= MAX_OTHER_SESSIONS) return "too_many";
    } else {
      let devices = 0;
      for (const o of this.sessions.values()) {
        const d = this.d.devices.byDid(o.did);
        if (d && !d.removed) devices++;
      }
      if (devices >= MAX_SESSIONS - MAX_OTHER_SESSIONS) return "too_many";
    }
    let mine = 0;
    for (const s of this.sessions.values()) if (s.did === did) mine++;
    return mine < MAX_SESSIONS_PER_DEVICE || "evict";
  }

  /** Ends the device's oldest session, to make room for its new one (its pass was checked). */
  evictOldest(did: string): void {
    for (const s of this.sessions.values()) if (s.did === did) return this.end(s, "replaced by the device's new connection"); // Map order: oldest first
  }

  accepted(session: string, did: string, via: Via): void {
    if (this.canAccept(session, did) !== true) return; // never replaces a live session
    const s: Session = { id: session, did, via, signals: Promise.resolve(), ended: false };
    s.helloTimer = setTimeout(() => this.end(s, "no hello in time"), this.d.helloTimeoutMs ?? HELLO_TIMEOUT_MS);
    this.sessions.set(session, s);
  }

  /** A message from the relay for a session: ice, signal or close. */
  message(m: { t: string; session: string; [k: string]: unknown }): void {
    const s = this.sessions.get(m.session);
    // Connected: the relay forgot the session and has no say in it any more; only the peers end it (a replayed
    // signal could otherwise end a live channel).
    if (!s || s.detached) return;
    try {
      if (m.t === "ice") {
        if (m.turn === "limited" || m.turn === "unavailable") {
          s.turn = m.turn;
          log.info("relay session has STUN only (no TURN)", { turn: m.turn });
        }
        this.offer(s, iceServersFrom(m.iceServers));
      } else if (m.t === "signal")
        s.signals = s.signals
          .then(() => this.signal(s, m.data as Record<string, unknown>))
          .catch((err) => this.end(s, `bad signal: ${String(err)}`));
      else if (m.t === "close") this.end(s, "closed by the device");
    } catch (err) {
      this.end(s, `relay message failed: ${String(err)}`);
    }
  }

  closeAll(): void {
    for (const s of [...this.sessions.values()]) this.end(s, "server stopping");
  }

  private offer(s: Session, iceServers: IceServer[]) {
    if (s.pc || s.ended) return;
    const pc = new PeerConnection(`lm-${s.id}`, { iceServers: iceServerStrings(iceServers), maxMessageSize: MAX_MESSAGE_BYTES });
    s.pc = pc;
    // Signing the offer is async; candidates found meanwhile go out after it, in order.
    let out = Promise.resolve();
    pc.onLocalDescription((sdp, type) => {
      out = out.then(async () => {
        const fp = fingerprintOf(sdp);
        const dtls = await sign("lm-dtls", { aid: this.d.identity.id, did: s.did, session: s.id, fp }, this.d.identity);
        this.d.link.send({ t: "signal", session: s.id, data: { type, sdp, dtls } });
      });
      out = out.catch((err) => this.end(s, `offer failed: ${String(err)}`));
    });
    pc.onLocalCandidate((candidate, mid) => {
      out = out.then(() => void this.d.link.send({ t: "signal", session: s.id, data: { candidate, mid } }));
    });
    pc.onStateChange((state) => {
      if (state === "failed" || state === "closed")
        return this.end(s, `connection ${state}${state === "failed" && s.turn ? ` (STUN only: TURN ${s.turn})` : ""}`);
      clearTimeout(s.lostTimer);
      if (state === "disconnected") s.lostTimer = setTimeout(() => this.end(s, "peer lost"), this.d.lostPeerMs ?? LOST_PEER_MS);
    });
    // Before the channel, so one offer has both. An app that can't play video rejects it (and gets JPEG frames).
    if (this.d.video?.()) s.video = addVideoTrack(pc);
    const dc = pc.createDataChannel("rpc");
    s.dc = dc;
    dc.onOpen(() => {
      // Again on the handshake itself: the certificate the device used is the one it signed.
      if (!this.handshakeMatches(s)) return this.end(s, "DTLS certificate isn't the signed one");
      // Connected: the relay's part is done. It forgets the session; the channel lives on its own.
      if (s.ended) return;
      s.detached = true;
      this.d.link.send({ t: "connected", session: s.id });
    });
    dc.onMessage((msg: string | Buffer | ArrayBuffer) => {
      this.incoming(s, typeof msg === "string" ? msg : Buffer.from(msg as ArrayBuffer).toString("utf8"));
    });
    dc.onClosed(() => this.end(s, "channel closed"));
    pc.onDataChannel((ch) => this.fileChannel(s, ch));
  }

  /**
   * A data channel the device opened: a file transfer (files.ts), once it's past its hello, as the HTTP file
   * routes need a paired device's token. Anything else is closed.
   */
  private fileChannel(s: Session, ch: Dc) {
    const files = this.d.files?.();
    if (s.ended || !s.serve || s.friend || !files || ch.getLabel() !== FILE_CHANNEL) {
      try {
        ch.close();
      } catch {
        // gone already
      }
      return;
    }
    const open = (s.files ??= new Set());
    if (open.size >= MAX_FILE_CHANNELS) {
      try {
        ch.sendMessage(JSON.stringify({ error: "Too many transfers at once", status: 429 }));
      } catch {
        // gone already
      }
      return; // the device closes it on the answer
    }
    const transfer = serveFileChannel(ch, {
      files,
      // As each HTTP request checks the token: the session's device, unless it was removed since.
      deviceId: () => {
        const d = this.d.devices.byDid(s.did);
        return d && !d.removed ? d.id : undefined;
      },
      heard: () => void (s.heardAt = Date.now()),
      ended: () => open.delete(transfer),
    });
    open.add(transfer);
  }

  private async signal(s: Session, data: Record<string, unknown>) {
    if (!s.pc || !data || s.ended) return;
    if (typeof data.sdp === "string") {
      // The answer's DTLS fingerprint is signed by the key that was let in, for this session.
      try {
        const { claims } = await verify("lm-dtls", String(data.dtls), { now: this.nowSeconds(), id: s.did });
        const fp = soleFingerprintOf(data.sdp);
        if (
          claims.aid !== this.d.identity.id ||
          claims.did !== s.did ||
          claims.session !== s.id ||
          typeof claims.fp !== "string" ||
          !fp ||
          normalizeFingerprint(claims.fp) !== fp
        )
          throw new Error("lm-dtls doesn't match the answer");
        s.fp = fp;
      } catch (err) {
        log.warn("relay session refused: its DTLS fingerprint isn't bound to the device's key", { error: String(err) });
        return this.end(s, "bad lm-dtls");
      }
      if (s.ended) return;
      s.pc.setRemoteDescription(data.sdp, "answer");
    } else if (typeof data.candidate === "string") {
      if (!s.fp) return; // only after the answer it belongs to
      s.pc.addRemoteCandidate(data.candidate, String(data.mid ?? "0"));
    }
  }

  /** The DTLS handshake's remote certificate is the fingerprint the device signed for this session. */
  private handshakeMatches(s: Session): boolean {
    try {
      const r = s.pc?.remoteFingerprint();
      return !!r && !!s.fp && normalizeFingerprint(`${r.algorithm} ${r.value}`) === s.fp;
    } catch {
      return false;
    }
  }

  /** A message off the channel: a big one's pieces are put back together first (framing.ts). */
  private incoming(s: Session, text: string): void {
    s.heardAt = Date.now();
    if (text === PING) return;
    let whole: string | undefined;
    try {
      // Until the device has its pass, a message is at most 64 KiB; its full size once it's served.
      whole = (s.joiner ??= new Joiner(MAX_JOINED_BYTES_BEFORE_PASS)).push(text);
    } catch (err) {
      return this.end(s, `bad message: ${String(err)}`);
    }
    if (whole !== undefined) void this.received(s, whole);
  }

  /** A channel message; an error in it ends the session (never the process). */
  private received(s: Session, text: string): Promise<void> {
    return this.channelMessage(s, text).catch((err) => this.end(s, `channel message failed: ${String(err)}`));
  }

  private async channelMessage(s: Session, text: string) {
    if (s.ended || s.refused) return;
    if (s.serve) return s.serve.message(text);
    if (Buffer.byteLength(text, "utf8") > MAX_JOINED_BYTES_BEFORE_PASS) return this.end(s, "message too big before the pass");
    if (s.helloing) {
      if ((s.early ??= []).push(text) > MAX_EARLY_MESSAGES) this.end(s, "too many messages before the pass");
      return;
    }
    if (!this.handshakeMatches(s)) return this.end(s, "DTLS certificate isn't the signed one");
    s.helloing = true;
    // The first message: who the device is. A ticket pairs it now.
    let hello: { t?: string; name?: unknown; platform?: unknown; secret?: unknown; role?: unknown; join?: unknown; grant?: unknown };
    try {
      hello = JSON.parse(text);
    } catch {
      return this.refuse(s, "no_hello");
    }
    if (hello.t !== "hello") return this.refuse(s, "no_hello");
    // A ticket pairs only with the QR's secret, which the relay never saw: whoever merely forwarded (or
    // copied) the ticket can't pair with it. A wrong secret ends this session; the ticket keeps its other tries.
    const ticket = typeof s.via === "object" && "ticket" in s.via ? s.via.ticket : undefined;
    // A friend invite's ticket makes a friend, never a device, and a device's QR never makes a friend.
    const friendTicket = ticket?.startsWith(FRIEND_TICKET_PREFIX) ?? false;
    const join = typeof s.via === "object" && "join" in s.via ? s.via : undefined;
    if (join && hello.role === "friend") return this.refuse(s, "unknown_device"); // a join is only a person's device
    if (hello.role === "friend" || friendTicket) {
      if (hello.role !== "friend" || (ticket !== undefined && !friendTicket) || !this.d.friends) return this.refuse(s, "unknown_device");
      // Friends off (an alpha feature, docs/localmuse/alpha-features.md): as if we were unreachable, so their side
      // tries again later rather than reading it as removed (friends.ts deliver); an invite's ticket isn't spent.
      if (this.d.friends.dormant?.()) return this.refuse(s, "unavailable");
      if (ticket !== undefined && !(await this.d.gate.redeemTicket(ticket, hello.secret))) return this.refuse(s, "bad_secret");
      if (s.ended) return;
      // Friends' assistants have their own cap: they can never take the owner's devices' room.
      let friendSessions = 0;
      for (const o of this.sessions.values()) if (o.friend) friendSessions++;
      if (friendSessions >= MAX_FRIEND_SESSIONS) return this.refuse(s, "too_many");
      const refusal = await this.d.friends.admit(s.did, hello as Record<string, unknown>, ticket);
      if (refusal) return this.refuse(s, refusal);
      const pass = await this.d.gate.issuePass(s.did);
      if (s.ended) return;
      s.friend = true;
      s.dc!.sendMessage(JSON.stringify({ t: "pass", pass }));
      const friends = this.d.friends;
      return this.serveChannel(s, (peer) => friends.attach(s.did, peer));
    }
    const known = this.d.devices.byDid(s.did);
    const platform = PLATFORMS.has(hello.platform as Platform) ? (hello.platform as Platform) : "iphone";
    // A new device of a kind that's full at the relay: refused before the ticket is spent, nothing paired.
    const isNew = !known || known.removed;
    const cap = (ticket !== undefined || join) && isNew ? this.d.devices.full(platform, s.did) : undefined;
    if (cap) return this.refuse(s, "too_many_devices", { maxDevices: cap });
    // A hosted assistant's invite is redeemed signed in with Apple: checked before the code is spent, so
    // a device told `sign_in_needed` signs in and uses the same code again.
    const key = typeof s.via === "object" && "ticket" in s.via ? s.via.key : undefined;
    let invitee: Invitee | undefined;
    if (ticket !== undefined && isNew && this.d.account?.hosted) {
      if (!key) return this.refuse(s, "sign_in_needed");
      try {
        invitee = await this.d.account.checkInvite(key, hello.grant);
      } catch (err) {
        if (err instanceof AccountRefusal) return this.refuse(s, err.code, undefined, err);
        throw err;
      }
      if (s.ended) return;
    }
    if (ticket !== undefined && !(await this.d.gate.redeemTicket(ticket, hello.secret))) return this.refuse(s, "bad_secret");
    if (s.ended) return;
    const name = typeof hello.name === "string" && hello.name.trim() ? hello.name.trim() : "Device";
    let device: Device;
    let joinIat: number | undefined;
    let announce: true | undefined;
    if (join) {
      if (!this.d.account) return this.refuse(s, "account_off");
      try {
        const proof = (hello.join ?? {}) as { apple?: unknown; chain?: unknown };
        ({ joinIat, announce } = await this.d.account.admitJoin({ did: s.did, key: join.key, oh: join.join, join: proof, name, platform }));
      } catch (err) {
        if (err instanceof AccountRefusal) return this.refuse(s, err.code, undefined, err);
        throw err;
      }
      if (s.ended) return;
    }
    if (join && isNew) {
      device = await this.d.devices.addRelayDevice(s.did, name, platform, { oh: join.join, joinedVia: "account", joinIat });
      log.info("device joined through its account", { device: device.id });
      if (announce) this.d.account!.announceJoin(join.join, { did: s.did, name, platform });
    } else if (join) {
      device = this.d.devices.setAccount?.(known!.id, { oh: join.join, joinedVia: "account", joinIat }) ?? this.d.devices.get(known!.id);
    } else if (ticket !== undefined && isNew) {
      device = await this.d.devices.addRelayDevice(s.did, name, platform);
      log.info("device paired through the relay", { device: device.id });
    } else if (known && !known.removed) {
      device = this.d.devices.get(known.id);
    } else return this.refuse(s, "unknown_device");
    // A pass that has expired (within its grace) comes back as it is: only relay.enroll renews it, on this
    // connection, before anything else is served.
    const renew = typeof s.via === "object" && "renew" in s.via ? s.via.renew : undefined;
    const pass = renew ?? (await this.d.gate.issuePass(s.did));
    // The invite's device came in through its Apple account: the owner's, or a guest's. The pairing stands
    // either way; `grant` says whether that did ("ok", or its refusal code), as it did for the earlier grants.
    let grant: string | undefined;
    if (invitee && this.d.account) {
      try {
        this.d.account.admitInvite(device.id, invitee);
        grant = "ok";
      } catch (err) {
        if (!(err instanceof AccountRefusal)) throw err;
        grant = err.code;
      }
    }
    if (s.ended) return;
    s.dc!.sendMessage(JSON.stringify({ t: "pass", pass, deviceId: device.id, ...(grant ? { grant } : {}) }));
    await this.serveChannel(s, (peer) => this.d.attach(peer, renew !== undefined ? { renewFirst: true } : undefined), device);
  }

  /** Past the hello: serves the channel (the app's RPC, or the friends link), pings it, and lets in what waited. */
  private async serveChannel(
    s: Session,
    attach: (peer: DevicePeer) => { message(text: string): Promise<void>; closed(): void },
    device?: Device,
  ) {
    const dc = s.dc!;
    const peer: DevicePeer = {
      data: { device: device as Device },
      get readyState() {
        return dc.isOpen() ? 1 : 3;
      },
      // A channel that just closed (the peer is gone, its close not seen yet) ends the session; it never
      // throws into whoever is broadcasting.
      send: (t: string) => {
        try {
          // Over one message's limit: in pieces, one after another (framing.ts).
          for (const m of splitMessage(t, (s.sent = (s.sent ?? 0) + 1))) dc.sendMessage(m);
        } catch (err) {
          this.end(s, `send failed: ${String(err)}`);
        }
      },
      close: () => this.end(s, "closed by the server"),
      terminate: () => this.end(s, "closed by the server"),
      getBufferedAmount: () => dc.bufferedAmount(),
      ...(s.video ? { video: s.video } : {}),
    };
    s.serve = attach(peer);
    if (s.joiner) s.joiner.maxBytes = MAX_JOINED_BYTES;
    clearTimeout(s.helloTimer);
    // Paired: ping, and end the channel when the device goes silent (it pings too).
    s.heardAt = Date.now();
    s.pingTimer = setInterval(() => {
      if (Date.now() - (s.heardAt ?? 0) > (this.d.silentMs ?? SILENT_MS)) return this.end(s, "peer silent");
      peer.send(PING);
    }, this.d.pingMs ?? PING_MS);
    for (const text of s.early?.splice(0) ?? []) await s.serve.message(text);
  }

  /**
   * A refusal in the handshake, said on the channel before it closes: `{t:"refused", code}`. The same codes
   * as the link's rejects (link.ts RefusalCode): `bad_secret` and `unknown_device` mean pair again (the app
   * stops trying); `too_many_devices` (with `maxDevices`) means remove one first, as the relay's own refusal
   * does; `no_hello` is retried, like a bare close.
   */
  /** `why`: an account check's refusal, whose detail (which check: "nonce", "used already", …; never the token) is
   *  logged, not sent (2026-12-02: seven bad_token refusals in a row said nothing more). */
  private refuse(s: Session, code: string, more?: object, why?: AccountRefusal) {
    if (s.ended || s.refused) return;
    s.refused = true;
    try {
      s.dc?.sendMessage(JSON.stringify({ t: "refused", code, ...more }));
    } catch {
      // closed already: the device sees a drop and tries again, which is refused again
    }
    if (why && why.message !== code) log.warn("relay session refused", { code, detail: why.message });
    else log.info("relay session refused", { code });
    // A moment for the message to go out before the channel closes.
    setTimeout(() => this.end(s, `refused: ${code}`), REFUSE_GRACE_MS);
  }

  private end(s: Session, why: string) {
    if (s.ended) return;
    s.ended = true;
    clearTimeout(s.helloTimer);
    clearTimeout(s.lostTimer);
    clearInterval(s.pingTimer);
    for (const f of [...(s.files ?? [])]) f.close();
    if (this.sessions.get(s.id) === s) this.sessions.delete(s.id);
    try {
      s.serve?.closed();
    } catch {
      // the RPC side is gone already
    }
    try {
      s.dc?.close();
      s.pc?.close();
    } catch {
      // already gone
    }
    if (!s.detached) this.d.link.send({ t: "close", session: s.id }); // a detached one the relay forgot
    log.info("relay session ended", { why });
  }

  private nowSeconds() {
    return Math.floor((this.d.now ?? Date.now)() / 1000);
  }
}
