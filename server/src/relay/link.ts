// The assistant's link to the relay (the relay's protocol): one
// WebSocket while awake. The relay challenges, the assistant signs an lm-hello; then the relay forwards
// devices asking to connect, and the assistant decides on each itself (the relay is never trusted with
// identity): its proof, and its pass or ticket, through the Gate. Signaling for accepted sessions goes to
// `onSignal`; the WebRTC side is elsewhere.
import type { JWK } from "jose";
import { logger } from "../core/log.ts";
import type { MaxDevices } from "../protocol/models.ts";
import { sign, verify, SignedError, type Identity } from "./signed.ts";

const log = logger("relay");

/**
 * What a device brought: a pass (seen before), a ticket (first contact from a QR code), or a join (lm-join: it signed
 * in with Apple and joins through its account).
 */
export type Credential = { pass: string } | { ticket: string } | { join: string };

/**
 * `ticket`: the jti a ticket admission used (its secret is checked at the hello).
 *
 * A refusal's code goes to the relay in `{t:"reject", session, code}`, which passes `bad_pass`,
 * `unknown_device`, `busy` and `too_many` on to the device and sends `rejected` for anything else
 * (the relay's protocol). A device gives up for good only on `bad_pass` and
 * `unknown_device` (and `bad_secret` on the channel): never say those for something that may pass.
 * - `bad_pass`: the pass doesn't check out (not ours, another device's, expired past its grace), or a ticket
 *   that isn't ours or is malformed;
 * - `unknown_device`: a pass we signed, for a device that's gone (removed, or this server was reset);
 * - `busy` / `too_many`: no room for the session (RejectForRoom);
 * - `bad_proof`, `expired` (a ticket or join), `rejected` (a ticket out of tries or spent): retried.
 * - `account_off`: a join for an account this assistant isn't on (or was forgotten from); the device stops.
 */
export type RefusalCode = "bad_proof" | "bad_pass" | "expired" | "rejected" | "unknown_device" | "busy" | "too_many" | "account_off";
/**
 * `renew`: the pass has expired (within its grace): the session may only renew it (sessions.ts). `join`: the account
 * (oh) a join came for; the hello brings its Apple token.
 */
export type Admission = { ok: true; ticket?: string; renew?: true; join?: string } | { ok: false; code: RefusalCode };

/**
 * How a session was let in: its pass; a ticket admission's jti (its secret is checked at the hello); a pass
 * that has expired within its grace (kept, to answer the hello with), on a session that may only renew it; or a
 * join's account (its Apple token is checked at the hello). `key`: the device's public key, as its proof gave it
 * (an Apple token's nonce is bound to it).
 */
export type Via = "pass" | { ticket: string; key?: JWK } | { renew: string } | { join: string; key: JWK };

/**
 * Room for a session: true; "evict" when only the device's own cap is in the way (a pass may bump its oldest
 * session); "busy" when it can't be taken now (its id is in use); "too_many" when the assistant is at its cap.
 */
export type Room = true | "evict" | "busy" | "too_many";

/** Decides whether a device may connect (implemented by the device registry: tickets, passes, removals). */
export interface Gate {
  /** `peer`: the relay says a friend's assistant dials (`peer: "assistant"`): let in only as a friend. */
  admit(did: string, credential: Credential, nowSeconds: number, peer?: "assistant"): Promise<Admission>;
}

export interface LinkState {
  state: "off" | "connecting" | "ready" | "error";
  error?: string;
}

const PROOF_MAX_AGE_SECONDS = 60;
/** How long a push waits for the relay's `pushed` (the relay gives APNs 10 s). */
const PUSH_TIMEOUT_MS = 15_000;
/**
 * Relink delays (each fully jittered). The first step spreads over 0–10 s: a relay deploy drops every
 * assistant's link at once, and they shouldn't all come back in the same second.
 */
const BACKOFF_MS = [10_000, 10_000, 15_000, 30_000, 60_000];
/** Not ready this long after opening: the attempt has stalled (seen live: 25 s before a 1006), so try again. */
const HANDSHAKE_MS = 10_000;
/**
 * While linked, the text keepalive (the relay's protocol; the relay answers "pong" without waking the room)
 * this often: a link silent for 3 minutes is presumed dead at the next knock (a machine frozen mid-link).
 */
const KEEPALIVE_MS = 60_000;
/**
 * Refused as unregistered (`unknown_assistant`): registering is what lets it in, and `relink()` links at once
 * when it succeeds; until then it tries now and then (a gateway's registration and the first link can race).
 */
const UNREGISTERED_BACKOFF_MS = [5000, 30_000, 120_000, 600_000];

/** The cap a `ready` carries (`{mac, mobile}`, whole numbers); anything else: no cap. */
function deviceCap(v: unknown): MaxDevices | undefined {
  const c = v as Partial<MaxDevices> | null | undefined;
  const ok = (n: unknown) => Number.isInteger(n) && (n as number) >= 0;
  return c && typeof c === "object" && ok(c.mac) && ok(c.mobile) ? { mac: c.mac!, mobile: c.mobile! } : undefined;
}

/**
 * Full jitter: anywhere from nothing up to the step's delay, so a relay deploy that drops every link doesn't
 * bring them all back in step.
 */
export function jittered(stepMs: number, random: () => number = Math.random): number {
  return Math.floor(random() * stepMs);
}

export class RelayLink {
  private ws?: WebSocket;
  private stopped = true;
  private attempts = 0;
  /** The relay said this aid isn't registered (unknown_assistant) on the last try. */
  private unregistered = false;
  /** The relay refused the last hello's lm-attest (attest_required). */
  private attestRequired = false;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private handshakeTimer?: ReturnType<typeof setTimeout>;
  private keepalive?: ReturnType<typeof setInterval>;
  private current: LinkState = { state: "off" };
  private listeners = new Set<(s: LinkState) => void>();
  /** Proofs already used (each is good once), until they'd have expired anyway. */
  private usedProofs = new Map<string, number>();
  /** Pushes sent and not yet answered, by their id. */
  private pendingPushes = new Map<string, (answer: { code?: string }) => void>();
  private pushSeq = 0;
  /** The relay's device cap from the last `ready`: kept while relinking; none: the relay keeps none. */
  private cap?: MaxDevices;
  /** Removed devices' notes sent on this link and not answered yet. */
  private forgetting = new Set<string>();

  constructor(
    private readonly d: {
      identity: Identity;
      url: () => string | undefined;
      gate: Gate;
      /** A device was let in: a session starts (a ticket: it's new; a pass: it's paired). */
      onAccepted?: (session: string, did: string, via: Via) => void;
      /** A message for an accepted session (signal, close, ice). */
      onSession?: (m: { t: string; session: string; [k: string]: unknown }) => void;
      /** Room for the session (Room); refused with its code if there's none. */
      canAccept?: (session: string, did: string) => Room;
      evictOldest?: (did: string) => void;
      now?: () => number;
      /** Retry delays (tests shorten them); each is jittered. */
      backoffMs?: number[];
      /** How long an attempt may take to be ready before it's given up and retried (tests shorten it). */
      handshakeMs?: number;
      /** How often to send the text keepalive while linked (tests shorten it). */
      keepaliveMs?: number;
      /** Retry delays while the relay says this aid isn't registered. */
      unregisteredBackoffMs?: number[];
      random?: () => number;
      /** The assistant's lm-attest for the hello ("Assistant attestation"), when it holds a good one. */
      attest?: () => string | undefined;
      /**
       * The relay refused the hello's lm-attest (`attest_required`): renew it, or admit afresh. True when there's a
       * new one to link with (the link tries again at once); otherwise it waits as after any refusal.
       */
      onAttestRequired?: () => Promise<boolean>;
      /** This assistant is banned (`assistant_banned`, terminal): it doesn't link. Persisted by the caller. */
      banned?: () => boolean;
      onBanned?: () => void;
      /**
       * Devices removed here whose place at the relay isn't freed yet (their keys), and the relay having freed
       * one. Kept by the caller until then, so a note that couldn't go (the link down, or `failed`) goes on the
       * next link.
       */
      forgets?: { pending(): string[]; forgotten(did: string): void };
    },
  ) {}

  state(): LinkState {
    return this.current;
  }

  /** The relay's device cap, as it said when this assistant last linked; undefined: no cap. */
  get maxDevices(): MaxDevices | undefined {
    return this.cap;
  }

  onChange(l: (s: LinkState) => void): () => void {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  /** Opens the link when a relay is set; call again after relay.url changes. */
  start(): void {
    this.stopped = false;
    this.cap = undefined; // a new relay (or none) says its own on the next ready
    this.close();
    this.attempts = 0;
    this.connect();
  }

  /** Registered just now: link at once rather than at the next retry (unless already linked). */
  relink(): void {
    if (this.stopped || this.current.state === "ready") return;
    this.close();
    this.attempts = 0;
    this.connect();
  }

  /** Links again now, keeping the backoff's count (a refusal that a fresh lm-attest answers). */
  private retrySoon(): void {
    if (this.stopped || this.current.state === "ready" || this.ws) return;
    clearTimeout(this.retryTimer);
    this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.cap = undefined;
    this.close();
    this.set({ state: "off" });
  }

  /**
   * A push for the published app (the relay's protocol): sent on the link, resolved with the
   * relay's answer (no code: APNs took it). A link that isn't ready yet (relinking after a wake, say) is waited
   * for, within the same 15 s; `not_linked` when it isn't ready by then, `timeout` with no answer.
   */
  async push(
    m: { grant: string; pass: string; sealed?: string; activity?: string; collapseId?: string },
    timeoutMs = PUSH_TIMEOUT_MS,
  ): Promise<{ code?: string }> {
    const deadline = Date.now() + timeoutMs;
    if (!(await this.ready(timeoutMs))) return { code: "not_linked" };
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return { code: "not_linked" };
    return this.sendPush(ws, m, Math.max(1, deadline - Date.now()));
  }

  /** Resolves true once the link is ready (at once if it is), false after `ms` or when it's stopped. */
  private ready(ms: number): Promise<boolean> {
    const isReady = () => this.current.state === "ready" && this.ws?.readyState === WebSocket.OPEN;
    if (isReady()) return Promise.resolve(true);
    if (this.stopped) return Promise.resolve(false);
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(timer);
        off();
        resolve(ok);
      };
      const timer = setTimeout(() => done(false), ms);
      const off = this.onChange((s) => {
        if (s.state === "ready") done(isReady());
        else if (s.state === "off") done(false);
      });
    });
  }

  private sendPush(ws: WebSocket, m: object, timeoutMs: number): Promise<{ code?: string }> {
    const id = `p${++this.pushSeq}`;
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.answerPush(id, { code: "timeout" }), timeoutMs);
      this.pendingPushes.set(id, (answer) => {
        clearTimeout(timer);
        resolve(answer);
      });
      ws.send(JSON.stringify({ t: "push", id, ...m }));
    });
  }

  private answerPush(id: string, answer: { code?: string }) {
    const done = this.pendingPushes.get(id);
    this.pendingPushes.delete(id);
    done?.(answer);
  }

  /** The link went: pushes still waiting won't be answered on it. */
  private dropPushes() {
    for (const id of [...this.pendingPushes.keys()]) this.answerPush(id, { code: "not_linked" });
  }

  /**
   * Frees the relay places of devices removed here: `{t:"forget", note: lm-forget}` for each, on the link if
   * it's ready (else on the next one). Each stays pending until the relay answers it done.
   */
  async forgetRemoved(): Promise<void> {
    const ws = this.ws;
    if (this.current.state !== "ready" || !ws) return;
    for (const did of this.d.forgets?.pending() ?? []) {
      if (this.forgetting.has(did)) continue;
      this.forgetting.add(did);
      const iat = Math.floor((this.d.now ?? Date.now)() / 1000);
      const note = await sign("lm-forget", { aid: this.d.identity.id, did, iat }, this.d.identity);
      // Paired again with the same key meanwhile (retired, not removed): its place stays.
      if (this.ws !== ws || ws.readyState !== WebSocket.OPEN || !this.d.forgets?.pending().includes(did)) {
        this.forgetting.delete(did);
        continue;
      }
      ws.send(JSON.stringify({ t: "forget", note }));
    }
  }

  /** Sends to the relay for a session (accept/reject are sent by the link itself). */
  send(m: object): void {
    if (this.ws?.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }

  private close() {
    clearTimeout(this.retryTimer);
    clearTimeout(this.handshakeTimer);
    clearInterval(this.keepalive);
    const ws = this.ws;
    this.ws = undefined;
    ws?.close(1000);
    this.dropPushes();
    this.forgetting.clear();
  }

  private connect() {
    const base = this.d.url();
    if (!base || this.stopped) return this.set({ state: "off" });
    // Banned by the relay: home network only; nothing is retried (a registration that succeeds relinks).
    if (this.d.banned?.()) return this.set({ state: "error", error: "assistant_banned" });
    const url = new URL("/v1/assistant", base);
    url.searchParams.set("aid", this.d.identity.id);
    this.set({ state: "connecting" });
    const ws = new WebSocket(url.toString());
    this.ws = ws;
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.handle(ws, String(e.data)).catch((err) => log.warn("relay message failed", { error: String(err) }));
    };
    const lost = (e: { code: number; reason: string }) => {
      clearTimeout(this.handshakeTimer);
      if (this.ws === ws) clearInterval(this.keepalive);
      if (this.ws !== ws || this.stopped) return;
      this.ws = undefined;
      this.dropPushes();
      this.forgetting.clear();
      if (this.d.banned?.()) return this.set({ state: "error", error: "assistant_banned" });
      // 4000: a newer link for this aid replaced this one (another copy of this assistant is running).
      const why = e.code === 4000 ? "another copy of this assistant took over the link" : `closed (${e.code})`;
      const backoff = this.unregistered ? (this.d.unregisteredBackoffMs ?? UNREGISTERED_BACKOFF_MS) : (this.d.backoffMs ?? BACKOFF_MS);
      const delay = jittered(backoff[Math.min(this.attempts++, backoff.length - 1)]!, this.d.random);
      log.info("relay link closed; linking again", { code: e.code, reason: e.reason, after: this.attempts, inMs: delay });
      this.set({ state: "error", error: this.unregistered ? "unknown_assistant" : this.attestRequired ? "attest_required" : why });
      this.retryTimer = setTimeout(() => this.connect(), delay);
    };
    ws.onclose = lost;
    clearTimeout(this.handshakeTimer);
    this.handshakeTimer = setTimeout(() => {
      if (this.ws !== ws || this.current.state === "ready") return;
      ws.onclose = null;
      try {
        ws.close();
      } catch {
        // still connecting
      }
      lost({ code: 4408, reason: "handshake timed out" });
    }, this.d.handshakeMs ?? HANDSHAKE_MS);
  }

  private async handle(ws: WebSocket, text: string) {
    let m: Record<string, unknown>;
    try {
      m = JSON.parse(text) as Record<string, unknown>;
    } catch {
      return;
    }
    const nowSeconds = Math.floor((this.d.now ?? Date.now)() / 1000);
    switch (m.t) {
      case "challenge": {
        const jws = await sign("lm-hello", { aid: this.d.identity.id, nonce: m.nonce, iat: nowSeconds }, this.d.identity);
        const attest = this.d.attest?.();
        // Always the field, empty without one (item 7 of the review of 2026-11-16): the relay answers a hello
        // without it `unsupported_version`, so servers from before attestation are told to update.
        ws.send(JSON.stringify({ t: "hello", jws, attest: attest ?? "" }));
        return;
      }
      case "ready":
        clearTimeout(this.handshakeTimer);
        clearInterval(this.keepalive);
        this.keepalive = setInterval(() => {
          if (this.ws === ws && ws.readyState === WebSocket.OPEN) ws.send("ping");
        }, this.d.keepaliveMs ?? KEEPALIVE_MS);
        this.attempts = 0;
        this.unregistered = false;
        this.attestRequired = false;
        this.cap = deviceCap(m.maxDevices);
        log.info("linked to the relay", { url: this.d.url(), ...(this.cap ? { maxDevices: this.cap } : {}) });
        this.set({ state: "ready" });
        return this.forgetRemoved();
      case "connect": {
        const session = String(m.session);
        // The caps first: a session that can't be taken mustn't spend one of a ticket's tries. A device at its
        // own cap that comes back with its pass takes its oldest session's place (once the pass is checked).
        // A ticket never bumps a session: at the device's cap it's "too many" for now.
        const room = this.d.canAccept?.(session, String(m.did)) ?? true;
        const { admission: r, key } =
          room === "busy" || room === "too_many"
            ? { admission: { ok: false, code: room } as Admission }
            : room === "evict" && typeof m.pass !== "string"
              ? { admission: { ok: false, code: "too_many" } as Admission }
              : await this.admit(m, nowSeconds);
        if (r.ok && room === "evict") this.d.evictOldest?.(String(m.did));
        if (!r.ok) log.info("device refused", { did: m.did, code: r.code });
        ws.send(JSON.stringify(r.ok ? { t: "accept", session } : { t: "reject", session, code: r.code }));
        if (r.ok)
          this.d.onAccepted?.(
            session,
            String(m.did),
            r.join && key
              ? { join: r.join, key }
              : r.ticket
                ? { ticket: r.ticket, ...(key ? { key } : {}) }
                : r.renew
                  ? { renew: String(m.pass) }
                  : "pass",
          );
        return;
      }
      case "forgotten":
        // Done: the place is free. `failed`: kept, and sent again on the next link; a note the relay couldn't read
        // (no did) stays pending the same way.
        if (typeof m.did !== "string") return log.warn("the relay couldn't read a forget note", { code: m.code });
        this.forgetting.delete(m.did);
        if (m.code === undefined) return this.d.forgets?.forgotten(m.did);
        return log.info("the relay didn't free a removed device's place yet", { code: m.code });
      case "pushed":
        if (typeof m.id === "string") this.answerPush(m.id, typeof m.code === "string" ? { code: m.code } : {});
        return;
      case "error":
        if (m.code === "unknown_assistant") {
          // Not registered (yet): not worth a warning each time; registering relinks at once.
          if (!this.unregistered) log.info("the relay doesn't know this assistant yet");
          this.unregistered = true;
          return this.set({ state: "error", error: "unknown_assistant" });
        }
        if (m.code === "assistant_banned") {
          // Terminal: the relay closes the socket, and this assistant doesn't link again (design §4).
          this.d.onBanned?.();
          return this.set({ state: "error", error: "assistant_banned" });
        }
        if (m.code === "attest_required") {
          // Renewed or admitted afresh: link again at once (once per refusal; the backoff stands otherwise).
          if (!this.attestRequired) log.info("the relay asks for this assistant's lm-attest: renewing it");
          this.attestRequired = true;
          this.set({ state: "error", error: "attest_required" });
          const fresh = await (this.d.onAttestRequired?.() ?? Promise.resolve(false)).catch(() => false);
          if (fresh && !this.stopped && this.ws !== ws) this.retrySoon();
          return;
        }
        log.warn("relay error", { code: m.code });
        return this.set({ state: "error", error: String(m.code) });
      default:
        if (typeof m.session === "string") this.d.onSession?.(m as { t: string; session: string });
    }
  }

  /** Checks the device ourselves: the proof is its key's, for us and recent; then its pass, ticket or join. */
  private async admit(m: Record<string, unknown>, nowSeconds: number): Promise<{ admission: Admission; key?: JWK }> {
    const no = (code: RefusalCode) => ({ admission: { ok: false, code } as Admission });
    const did = m.did;
    if (typeof did !== "string") return no("bad_proof");
    let key: JWK;
    try {
      const p = await verify("lm-proof", String(m.proof), { now: nowSeconds, id: did, maxAgeSeconds: PROOF_MAX_AGE_SECONDS });
      if (p.claims.aid !== this.d.identity.id || p.claims.did !== did) return no("bad_proof");
      if (!this.useProof(String(m.proof), nowSeconds)) return no("bad_proof");
      key = p.publicJwk;
    } catch {
      return no("bad_proof");
    }
    // Exactly one credential (the relay's protocol).
    const given = [m.pass, m.ticket, m.join].filter((c) => c !== undefined).length;
    const credential: Credential | undefined =
      given !== 1
        ? undefined
        : typeof m.pass === "string"
          ? { pass: m.pass }
          : typeof m.ticket === "string"
            ? { ticket: m.ticket }
            : typeof m.join === "string"
              ? { join: m.join }
              : undefined;
    if (!credential) return no("bad_pass");
    try {
      return { admission: await this.d.gate.admit(did, credential, nowSeconds, m.peer === "assistant" ? "assistant" : undefined), key };
    } catch (e) {
      // A pass that doesn't verify (expired past its grace, not ours, malformed) can't be renewed: the device
      // pairs again.
      if ("pass" in credential) return no("bad_pass");
      return no(e instanceof SignedError && e.code === "expired" ? "expired" : "bad_pass");
    }
  }

  /** False if this proof was used already (a relay replaying a device's connect). */
  private useProof(proof: string, nowSeconds: number): boolean {
    for (const [p, until] of this.usedProofs) if (until < nowSeconds) this.usedProofs.delete(p);
    if (this.usedProofs.has(proof)) return false;
    this.usedProofs.set(proof, nowSeconds + PROOF_MAX_AGE_SECONDS + 5);
    return true;
  }

  private set(s: LinkState) {
    if (JSON.stringify(s) === JSON.stringify(this.current)) return;
    this.current = s;
    for (const l of this.listeners) l(s);
  }
}
