// Dialing an assistant through the relay (localmuse-relay PROTOCOL.md "Device connect"), as the apps do: proof
// + ticket or pass, ICE from the relay, the assistant's offer checked against its pinned key (lm-dtls), an
// answer bound to our own key, then hello → pass. The test devices use it, and so does an assistant reaching
// a friend's assistant (friends.md): to the relay, a friend is just another key with a pass.
import nodeDataChannel from "node-datachannel";
import { Joiner, splitMessage } from "./framing.ts";
import { fingerprintOf, iceServerStrings, normalizeFingerprint, PING, PING_MS, soleFingerprintOf, type IceServer } from "./sessions.ts";
import { sign, verify, type Identity } from "./signed.ts";

const { PeerConnection } = nodeDataChannel;
export type Pc = InstanceType<typeof PeerConnection>;
export type Dc = ReturnType<Pc["createDataChannel"]>;

/**
 * A pass, a QR's ticket, or a join (lm-join: signed in with Apple). A secret, or the Apple token, goes only into the
 * hello, never to the relay.
 */
export type DialCredential = { ticket: string } | { pass: string } | { join: string };

export interface Dialed {
  /** The channel as a WebSocket-like object: pings, and big messages in pieces (framing.ts). */
  socket: ChannelSocket;
  /** The assistant's answer to the hello: `{t:"pass", pass, …}`. */
  reply: Record<string, unknown> & { pass: string };
  pc: Pc;
  close(): void;
  /** Settles when the channel closes, from either side. */
  closed: Promise<void>;
}

/** Refused by the relay or the assistant: `code` is the protocol's (unknown_device, bad_secret, …). */
export class DialError extends Error {
  constructor(
    message: string,
    readonly code?: string,
    /** The assistant's whole refusal (`{t:"refused", code, …}`, e.g. maxDevices), when it refused the hello. */
    readonly refused?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/**
 * Connects to `aid` through the relay at `relayUrl` and says `hello` on the channel. Rejects with a DialError
 * carrying the relay's or the assistant's code.
 */
export function dial(o: {
  relayUrl: string;
  aid: string;
  identity: Identity;
  credential: DialCredential;
  hello: Record<string, unknown>;
  /** false: no TURN, the direct path only (the relay counts no TURN session; tried first between assistants). */
  turn?: boolean;
  /** "assistant": an assistant dialing a friend's, not a device (the relay counts it apart from devices). */
  peer?: "assistant";
  /** The lm-attest the connect carries (a friend dial: our assistant's own, never a device's). */
  attest?: string;
  /** Tests only: sign the answer's DTLS fingerprint with this key instead (a man in the middle). */
  dtlsKey?: Identity;
  timeoutMs?: number;
}): Promise<Dialed> {
  const { aid, identity, credential } = o;
  const did = identity.id;
  const url = new URL("/v1/device", o.relayUrl);
  url.searchParams.set("aid", aid);
  // The relay counts assistant-to-assistant dials apart from devices: said in the URL and in the connect.
  if (o.peer) url.searchParams.set("peer", o.peer);
  const ws = new WebSocket(url.toString());
  const now = () => Math.floor(Date.now() / 1000);
  let pc: Pc | undefined;
  const pendingSignals: Record<string, unknown>[] = [];
  let session: string | undefined;
  /** The offer's one DTLS fingerprint, as its lm-dtls signs it: the handshake must pin this certificate (R5). */
  let signedFp: string | undefined;
  let onDead: (() => void) | undefined;

  return new Promise<Dialed>((resolve, reject) => {
    let done = false;
    const fail = (e: Error) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      pc?.close();
      ws.close();
      reject(e);
    };
    const timer = setTimeout(() => fail(new DialError("timed out connecting through the relay", "timeout")), o.timeoutMs ?? 20_000);
    let signals = Promise.resolve();
    const handleSignal = async (data: Record<string, unknown>) => {
      if (!pc) return void pendingSignals.push(data);
      if (typeof data.sdp === "string") {
        // The offer must be bound to the assistant's pinned key (R5): one fingerprint, the signed one (an extra
        // line would let the relay slip its own certificate in), as sessions.ts and the apps check.
        const { claims } = await verify("lm-dtls", String(data.dtls), { now: now(), id: aid });
        const fp = soleFingerprintOf(data.sdp);
        if (claims.aid !== aid || claims.did !== did || typeof claims.fp !== "string" || !fp || normalizeFingerprint(claims.fp) !== fp)
          return fail(new DialError("offer not bound to the assistant's key"));
        signedFp = fp;
        session = String(claims.session);
        pc.setRemoteDescription(data.sdp, data.type as "offer");
      } else if (typeof data.candidate === "string") pc.addRemoteCandidate(data.candidate, String(data.mid ?? "0"));
    };
    // After `connected` the relay lets the socket go: that's no failure, the channel carries on.
    ws.onclose = (e) => (e.reason === "connected" ? undefined : fail(new DialError(`relay closed (${e.code})`, "relay_closed")));
    ws.onerror = () => fail(new DialError("can't reach the relay", "relay_unreachable"));
    ws.onmessage = async (e) => {
      const m = JSON.parse(String(e.data)) as Record<string, unknown>;
      if (m.t === "challenge") {
        const proof = await sign("lm-proof", { did, aid, nonce: m.nonce, iat: now() }, identity);
        ws.send(
          JSON.stringify({
            t: "connect",
            proof,
            // Always the field (the relay answers a connect without it unsupported_version): a device's own
            // lm-attest, or for an assistant dialing a friend (peer) our assistant's lm-attest; "" when none.
            attest: o.attest ?? "",
            ...credential,
            ...(o.turn === false ? { turn: false } : {}),
            ...(o.peer ? { peer: o.peer } : {}),
          }),
        );
      } else if (m.t === "connected") ws.onclose = null;
      else if (m.t === "error") fail(new DialError(String(m.code), String(m.code)));
      else if (m.t === "ice") {
        pc = new PeerConnection(`dial-${did.slice(0, 6)}`, { iceServers: iceServerStrings((m.iceServers as IceServer[]) ?? []) });
        let out = Promise.resolve();
        pc.onLocalDescription((sdp, type) => {
          out = out.then(async () => {
            const dtls = await sign("lm-dtls", { aid, did, session, fp: fingerprintOf(sdp) }, o.dtlsKey ?? identity);
            ws.send(JSON.stringify({ t: "signal", data: { type, sdp, dtls } }));
          });
        });
        pc.onLocalCandidate((candidate, mid) => {
          out = out.then(() => void ws.send(JSON.stringify({ t: "signal", data: { candidate, mid } })));
        });
        // A path that failed ends the dial (or the channel), rather than waiting for a timeout.
        pc.onStateChange((state) => {
          if (state !== "failed" && state !== "closed") return;
          if (!done) fail(new DialError(`connection ${state}`, "closed"));
          else onDead?.();
        });
        pc.onDataChannel((dc) => {
          dc.onOpen?.(() => {});
          dc.onClosed(() => fail(new DialError("channel closed before the pass", "closed")));
          // hello, then the pass; after that the channel is the caller's.
          dc.onMessage((first: string | Buffer | ArrayBuffer) => {
            const r = JSON.parse(String(first)) as Record<string, unknown>;
            if (r.t === "refused") return fail(new DialError(`refused: ${String(r.code)}`, String(r.code), r));
            if (r.t !== "pass" || typeof r.pass !== "string") return fail(new DialError("expected a pass"));
            done = true;
            clearTimeout(timer);
            ws.onclose = null;
            const socket = new ChannelSocket(dc);
            onDead = () => socket.close();
            const closed = new Promise<void>((res) => socket.addEventListener("close", () => res()));
            resolve({
              socket,
              reply: r as Dialed["reply"],
              pc: pc!,
              closed,
              close: () => {
                socket.close();
                pc?.close();
                ws.close();
              },
            });
          });
          // The handshake's certificate must be the signed one before anything (an invite's secret) goes out.
          if (!handshakeMatches(pc!, signedFp)) return fail(new DialError("DTLS certificate isn't the signed one"));
          dc.sendMessage(JSON.stringify({ t: "hello", ...o.hello }));
        });
        for (const d of pendingSignals.splice(0)) signals = signals.then(() => handleSignal(d)).catch(fail);
      } else if (m.t === "signal") {
        const data = m.data as Record<string, unknown>;
        signals = signals.then(() => handleSignal(data)).catch(fail);
      }
    };
  });
}

/** The DTLS handshake's remote certificate is `fp` (the one the offer's lm-dtls signs). */
function handshakeMatches(pc: Pc, fp: string | undefined): boolean {
  try {
    const r = pc.remoteFingerprint();
    return !!r && !!fp && normalizeFingerprint(`${r.algorithm} ${r.value}`) === fp;
  } catch {
    return false;
  }
}

/**
 * A data channel dressed as a WebSocket, so LocalMuseClient (or the friends link) can run on it. Like the apps:
 * it pings, drops the assistant's pings, and sends and joins big frames in pieces (framing.ts).
 */
export class ChannelSocket extends EventTarget {
  readyState = 1;
  private readonly joiner = new Joiner();
  private sent = 0;
  private readonly pinger: ReturnType<typeof setInterval>;
  constructor(private readonly dc: Dc) {
    super();
    this.pinger = setInterval(() => {
      try {
        dc.sendMessage(PING);
      } catch {
        // closing
      }
    }, PING_MS);
    dc.onMessage((m: string | Buffer | ArrayBuffer) => {
      const text = typeof m === "string" ? m : Buffer.from(m as ArrayBuffer).toString("utf8");
      if (text === PING) return;
      const whole = this.joiner.push(text);
      if (whole !== undefined) this.dispatchEvent(new MessageEvent("message", { data: whole }));
    });
    dc.onClosed(() => {
      clearInterval(this.pinger);
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.dispatchEvent(new CloseEvent("close", { code: 1000 }));
    });
  }
  send(text: string) {
    for (const m of splitMessage(text, ++this.sent)) this.dc.sendMessage(m);
  }
  close() {
    clearInterval(this.pinger);
    if (this.readyState === 3) return;
    this.readyState = 3;
    try {
      this.dc.close();
    } catch {
      // already closed
    }
    this.dispatchEvent(new CloseEvent("close", { code: 1000 }));
  }
}
