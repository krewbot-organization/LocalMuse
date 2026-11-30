// The assistant's WebRTC sessions against a relay that misbehaves (localmuse-relay PROTOCOL.md R5): a relay
// that grafts its own DTLS certificate onto a device's signed answer gets nothing, and nothing the relay or a
// device sends can take the process down.
import { describe, expect, test } from "bun:test";
import nodeDataChannel from "node-datachannel";
import type { DevicePeer } from "../../src/http/server.ts";
import type { Device } from "../../src/protocol/models.ts";
import {
  iceServersFrom,
  MAX_EARLY_MESSAGES,
  MAX_MESSAGE_BYTES,
  MAX_SESSIONS_PER_DEVICE,
  normalizeFingerprint,
  RelaySessions,
  soleFingerprintOf,
} from "../../src/relay/sessions.ts";
import { Joiner, splitMessage } from "../../src/relay/framing.ts";
import { generateIdentity, sign, type Identity } from "../../src/relay/signed.ts";

const { PeerConnection } = nodeDataChannel;
type Pc = InstanceType<typeof PeerConnection>;
const fpLine = (sdp: string) => /a=fingerprint:(\S+ \S+)/.exec(sdp)![1]!;
const description = (pc: Pc) => new Promise<string>((r) => pc.onLocalDescription((sdp) => r(sdp)));
const device = (id = "dev1"): Device => ({ id, name: "Alice's iPhone" }) as Device;

function sessionsFor(
  assistant: Identity,
  onRelay: (m: Record<string, any>) => void,
  more: Partial<ConstructorParameters<typeof RelaySessions>[0]> = {},
) {
  const served: { peer: DevicePeer; text: string }[] = [];
  const sessions = new RelaySessions({
    identity: assistant,
    link: { send: (m: object) => onRelay(m as Record<string, any>) },
    gate: { issuePass: async () => "PASS", redeemTicket: async (_jti: string, secret: unknown) => secret === "SECRET" },
    devices: {
      byDid: () => ({ id: "dev1", removed: false }),
      get: () => device(),
      addRelayDevice: async () => device(),
      full: () => undefined,
    },
    attach: (peer) => ({ message: async (text) => void served.push({ peer, text }), closed() {} }),
    ...more,
  });
  return { sessions, served };
}

describe("relay sessions", () => {
  test("R5: a relay that appends its own fingerprint to the device's signed answer is never served", async () => {
    const assistant = await generateIdentity();
    const phone = await generateIdentity();
    const real = new PeerConnection("D", { iceServers: [] });
    const relay = new PeerConnection("M", { iceServers: [] });
    let relayAnswered = false;
    const closed: string[] = [];
    let heardBack = false;
    const { sessions, served } = sessionsFor(assistant, async (m) => {
      if (m.t === "close") closed.push(m.session);
      if (m.t !== "signal") return;
      if (m.data.sdp) {
        // The honest device answers and signs its own fingerprint, as the app does.
        const d = description(real);
        real.setRemoteDescription(m.data.sdp, "offer");
        const devFp = fpLine(await d);
        const dtls = await sign("lm-dtls", { aid: assistant.id, did: phone.id, session: "S1", fp: devFp }, phone);
        // The relay answers with its own peer, puts the device's fingerprint first and its own after.
        const r = description(relay);
        relay.setRemoteDescription(m.data.sdp, "offer");
        let sdp = await r;
        const mine = fpLine(sdp);
        sdp = sdp.replace(`a=fingerprint:${mine}`, `a=fingerprint:${devFp}`) + `a=fingerprint:${mine}\r\n`;
        relayAnswered = true;
        sessions.message({ t: "signal", session: "S1", data: { type: "answer", sdp, dtls } });
      } else if (m.data.candidate && relayAnswered) relay.addRemoteCandidate(m.data.candidate, m.data.mid);
    });
    relay.onLocalCandidate((candidate, mid) => sessions.message({ t: "signal", session: "S1", data: { candidate, mid } }));
    relay.onDataChannel((ch) => {
      ch.onMessage(() => (heardBack = true));
      ch.sendMessage(JSON.stringify({ t: "hello", name: "x", platform: "iphone" }));
    });
    sessions.accepted("S1", phone.id, "pass");
    sessions.message({ t: "ice", session: "S1", iceServers: [] });
    for (let i = 0; i < 60 && !closed.length; i++) await Bun.sleep(50);
    expect(closed).toEqual(["S1"]);
    expect(heardBack).toBe(false); // no pass
    expect(served).toEqual([]);
    real.close();
    relay.close();
  });

  test("a description's fingerprint must be one value: two different lines are none", () => {
    const a = "sha-256 AA:BB";
    expect(soleFingerprintOf(`v=0\r\na=fingerprint:${a}\r\nm=application\r\na=fingerprint:sha-256 aa:bb\r\n`)).toBe(
      normalizeFingerprint(a),
    );
    expect(soleFingerprintOf(`a=fingerprint:${a}\r\na=fingerprint:sha-256 CC:DD\r\n`)).toBeUndefined();
    expect(soleFingerprintOf(`A=FINGERPRINT:${a}\r\na=fingerprint:sha-256 CC:DD\r\n`)).toBeUndefined();
    expect(soleFingerprintOf("v=0\r\n")).toBeUndefined();
  });

  test("ice servers from the relay are kept to well-formed entries; garbage doesn't crash the session", async () => {
    expect(iceServersFrom("x")).toEqual([]);
    expect(iceServersFrom([{ urls: "garbage::::" }, null, 3, { urls: ["turn:t.example:3478"], username: "u", credential: "c" }])).toEqual([
      { urls: ["turn:t.example:3478"], username: "u", credential: "c" },
    ]);
    const assistant = await generateIdentity();
    const { sessions } = sessionsFor(assistant, () => {});
    sessions.accepted("S", "did", "pass");
    sessions.message({ t: "ice", session: "S", iceServers: [{ urls: "garbage::::" }] });
    sessions.message({ t: "ice", session: "S", iceServers: { urls: 1 } });
    sessions.message({ t: "signal", session: "S", data: null });
    await Bun.sleep(50);
    sessions.closeAll();
  });

  test("an ice without TURN (turn: limited or unavailable) still offers, with STUN only", async () => {
    const assistant = await generateIdentity();
    const out: Record<string, any>[] = [];
    const { sessions } = sessionsFor(assistant, (m) => void out.push(m));
    for (const [id, turn] of [
      ["L", "limited"],
      ["U", "unavailable"],
    ] as const) {
      sessions.accepted(id, "did", "pass");
      sessions.message({ t: "ice", session: id, iceServers: [{ urls: ["stun:stun.cloudflare.com:3478"] }], turn });
      const s = (sessions as any).sessions.get(id);
      expect(s.turn).toBe(turn);
      expect(s.pc).toBeDefined();
    }
    for (let i = 0; i < 100 && out.filter((m) => m.t === "signal" && m.data?.sdp).length < 2; i++) await Bun.sleep(20);
    expect(
      out
        .filter((m) => m.t === "signal" && m.data?.type === "offer")
        .map((m) => m.session)
        .sort(),
    ).toEqual(["L", "U"]);
    sessions.closeAll();
  });

  /** A session whose DTLS handshake is done (stand-ins for the native connection and channel). */
  function opened(sessions: RelaySessions, id: string, did: string, via: "pass" | "ticket", dc: Record<string, unknown>) {
    sessions.accepted(id, did, via === "ticket" ? { ticket: "J" } : "pass");
    const s = (sessions as any).sessions.get(id);
    s.fp = "sha-256 AA";
    s.pc = { remoteFingerprint: () => ({ algorithm: "sha-256", value: "aa" }), close() {} };
    s.dc = { isOpen: () => true, bufferedAmount: () => 0, close() {}, ...dc };
    return (text: string) => (sessions as any).received(s, text) as Promise<void>;
  }

  test("a device that says hello and closes at once ends its session; the error goes no further", async () => {
    const assistant = await generateIdentity();
    const ended: string[] = [];
    const { sessions, served } = sessionsFor(assistant, (m) => m.t === "close" && ended.push(m.session));
    opened(sessions, "S", "did", "pass", {
      sendMessage: () => {
        throw new Error("called on destroyed channel");
      },
    });
    await (sessions as any).received((sessions as any).sessions.get("S"), JSON.stringify({ t: "hello" }));
    expect(ended).toEqual(["S"]);
    expect(served).toEqual([]);
  });

  test("once connected (detached), nothing the relay sends for the session can end it", async () => {
    const assistant = await generateIdentity();
    const { sessions } = sessionsFor(assistant, () => {});
    opened(sessions, "S", "did", "pass", { sendMessage() {} });
    const s = (sessions as any).sessions.get("S");
    s.detached = true;
    // E.g. the device's own signed answer replayed, or anything else: only the peers end a connected channel.
    sessions.message({ t: "signal", session: "S", data: { type: "answer", sdp: "v=0", dtls: "x.y.z" } });
    sessions.message({ t: "ice", session: "S", iceServers: [] });
    sessions.message({ t: "close", session: "S" });
    await s.signals;
    await Bun.sleep(20);
    expect((sessions as any).sessions.get("S")).toBe(s);
    expect(s.ended).toBe(false);
  });

  test("big messages go in pieces under the channel's limit, both ways, and arrive whole", async () => {
    const assistant = await generateIdentity();
    const sent: string[] = [];
    const { sessions, served } = sessionsFor(assistant, () => {});
    opened(sessions, "S", "did", "pass", { sendMessage: (t: string) => void sent.push(t) });
    const s = (sessions as any).sessions.get("S");
    const incoming = (text: string) => (sessions as any).incoming(s, text);
    incoming(JSON.stringify({ t: "hello", name: "x", platform: "iphone" }));
    for (let i = 0; i < 50 && !s.serve; i++) await Bun.sleep(10);
    // The device sends a big request in pieces: it's served once, whole.
    const big = JSON.stringify({ id: 1, method: "chats.send", params: { text: "ü".repeat(200_000) } });
    for (const piece of splitMessage(big, 1)) incoming(piece);
    for (let i = 0; i < 50 && !served.length; i++) await Bun.sleep(10);
    expect(served.map((x) => x.text)).toEqual([big]);
    // A big reply goes out in pieces, each one well under the limit.
    sent.length = 0;
    served[0]!.peer.send(big);
    expect(sent.length).toBeGreaterThan(1);
    for (const m of sent) expect(Buffer.byteLength(m)).toBeLessThan(MAX_MESSAGE_BYTES);
    const j = new Joiner();
    expect(sent.map((m) => j.push(m)).filter(Boolean)).toEqual([big]);
    // Pieces out of order end the session.
    incoming(splitMessage(big, 2)[1]!);
    expect(s.ended).toBe(true);
  });

  test("S7: before the pass a message is at most 64 KiB, joined or not, and only a few may wait behind the hello", async () => {
    const assistant = await generateIdentity();
    // A big hello in pieces: the joiner refuses it past 64 KiB.
    {
      const { sessions, served } = sessionsFor(assistant, () => {});
      opened(sessions, "S", "did", "pass", { sendMessage() {} });
      const s = (sessions as any).sessions.get("S");
      const big = JSON.stringify({ t: "hello", name: "x".repeat(100_000), platform: "iphone" });
      for (const piece of splitMessage(big, 1)) (sessions as any).incoming(s, piece);
      expect(s.ended).toBe(true);
      expect(served).toEqual([]);
    }
    // One message over 64 KiB (under the channel's own limit) before the pass ends the session too.
    {
      const { sessions } = sessionsFor(assistant, () => {});
      const say = opened(sessions, "S", "did", "pass", { sendMessage() {} });
      await say(JSON.stringify({ t: "hello", name: "x".repeat(70_000) }));
      expect(sessions.count).toBe(0);
    }
    // More than MAX_EARLY_MESSAGES while the hello is handled: ended.
    {
      let release!: () => void;
      const { sessions } = sessionsFor(assistant, () => {}, {
        gate: { issuePass: () => new Promise<string>((r) => (release = () => r("PASS"))), redeemTicket: async () => true },
      });
      const say = opened(sessions, "S", "did", "pass", { sendMessage() {} });
      void say(JSON.stringify({ t: "hello", name: "a" }));
      await Bun.sleep(5);
      for (let i = 0; i <= MAX_EARLY_MESSAGES; i++) void say(JSON.stringify({ id: i, method: "server.info" }));
      await Bun.sleep(5);
      expect(sessions.count).toBe(0);
      release();
    }
  });

  test("two hellos back to back pair a ticket device once and send one pass", async () => {
    const assistant = await generateIdentity();
    const sent: string[] = [];
    let paired = 0;
    const { sessions } = sessionsFor(assistant, () => {}, {
      devices: {
        byDid: () => undefined,
        get: () => device(),
        addRelayDevice: async () => {
          if (paired++) throw new Error("UNIQUE constraint failed");
          await Bun.sleep(10);
          return device();
        },
        full: () => undefined,
      },
    });
    const say = opened(sessions, "S", "did", "ticket", { sendMessage: (t: string) => void sent.push(t) });
    await Promise.all([
      say(JSON.stringify({ t: "hello", name: "a", secret: "SECRET" })),
      say(JSON.stringify({ t: "hello", name: "b", secret: "SECRET" })),
    ]);
    expect(paired).toBe(1);
    expect(sent.filter((t) => t.includes('"pass"'))).toHaveLength(1);
  });

  test("a ticket session whose hello lacks the QR's secret (or has another) is refused, said on the channel, and ended unpaired", async () => {
    const assistant = await generateIdentity();
    for (const secret of [undefined, "WRONG"]) {
      let paired = 0;
      const sent: string[] = [];
      const { sessions, served } = sessionsFor(assistant, () => {}, {
        devices: { byDid: () => undefined, get: () => device(), addRelayDevice: async () => (paired++, device()), full: () => undefined },
      });
      const say = opened(sessions, "S", "did", "ticket", { sendMessage: (t: string) => void sent.push(t) });
      await say(JSON.stringify({ t: "hello", name: "Relay", ...(secret ? { secret } : {}) }));
      expect(paired).toBe(0);
      // Said, so the app asks to pair again (a bare close would be a drop it retries); then it closes.
      expect(sent).toEqual([JSON.stringify({ t: "refused", code: "bad_secret" })]);
      await say(JSON.stringify({ t: "hello", name: "Relay", secret: "SECRET" })); // too late: nothing more is handled
      expect(paired).toBe(0);
      await Bun.sleep(300);
      expect(served).toEqual([]);
      expect(sessions.count).toBe(0);
    }
  });

  test("a handshake whose certificate isn't the signed one is refused before the hello", async () => {
    const assistant = await generateIdentity();
    const { sessions, served } = sessionsFor(assistant, () => {});
    const sent: string[] = [];
    const say = opened(sessions, "S", "did", "pass", { sendMessage: (t: string) => void sent.push(t) });
    (sessions as any).sessions.get("S").pc.remoteFingerprint = () => ({ algorithm: "sha-256", value: "BB" });
    await say(JSON.stringify({ t: "hello" }));
    expect(sent).toEqual([]);
    expect(served).toEqual([]);
    expect(sessions.count).toBe(0);
  });

  test("caps: a session id in use or too many for one device can't start; a silent one ends", async () => {
    const assistant = await generateIdentity();
    const { sessions } = sessionsFor(assistant, () => {}, { helloTimeoutMs: 50 });
    for (let i = 0; i < MAX_SESSIONS_PER_DEVICE; i++) {
      expect(sessions.canAccept(`S${i}`, "did")).toBe(true);
      sessions.accepted(`S${i}`, "did", "pass");
    }
    expect(sessions.canAccept("S0", "other")).toBe("busy");
    // At its own cap a device may only take its oldest session's place (with its pass: see the link).
    expect(sessions.canAccept("new", "did")).toBe("evict");
    expect(sessions.canAccept("new", "other")).toBe(true);
    sessions.evictOldest("did");
    expect((sessions as any).sessions.has("S0")).toBe(false);
    expect(sessions.canAccept("new", "did")).toBe(true);
    await Bun.sleep(100);
    expect(sessions.count).toBe(0);
  });

  test("once paired, it pings; a device that goes silent is let go, one that pings stays", async () => {
    const assistant = await generateIdentity();
    const sent: string[] = [];
    const { sessions, served } = sessionsFor(assistant, () => {}, { pingMs: 20, silentMs: 120 });
    for (const id of ["quiet", "chatty"]) opened(sessions, id, id, "pass", { sendMessage: (t: string) => void sent.push(`${id}:${t}`) });
    const incoming = (id: string, text: string) => (sessions as any).incoming((sessions as any).sessions.get(id), text);
    for (const id of ["quiet", "chatty"]) incoming(id, JSON.stringify({ t: "hello", name: id, platform: "iphone" }));
    const chatty = setInterval(() => incoming("chatty", "ping"), 20);
    try {
      await Bun.sleep(300);
      expect(sent).toContain("quiet:ping");
      expect((sessions as any).sessions.has("quiet")).toBe(false);
      expect((sessions as any).sessions.has("chatty")).toBe(true);
      expect(served.map((x) => x.text)).not.toContain("ping"); // pings never reach the RPC side
    } finally {
      clearInterval(chatty);
      sessions.closeAll();
    }
  });
});

describe("relay settings", () => {
  test("changing the relay or the gateway is critical (the agent can't repoint where devices connect)", async () => {
    const { criticalChanges } = await import("../../src/security/critical.ts");
    expect(criticalChanges({}, { relay: { url: "wss://evil.example" } })).toEqual(['the relay changed to {"url":"wss://evil.example"}']);
    expect(criticalChanges({}, { gateway: { url: "http://x" } })).toHaveLength(1);
    expect(criticalChanges({ relay: { url: "wss://a" } }, { relay: { url: "wss://a" } })).toEqual([]);
    // A longer app-lock wait weakens the lock (default 5 minutes); a shorter one doesn't.
    expect(criticalChanges({}, { appLock: { afterMinutes: 60 } })).toEqual(["the app lock now waits 60 minutes"]);
    expect(criticalChanges({ appLock: { afterMinutes: 15 } }, { appLock: { afterMinutes: 1 } })).toEqual([]);
  });

  test("relay.url must be wss, except ws to this machine", async () => {
    const { SettingsFile } = await import("../../src/settings/settings-file.ts");
    const { mkdtempSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const { join } = await import("node:path");
    const dir = mkdtempSync(join(tmpdir(), "lm-relayurl-"));
    const f = new SettingsFile(join(dir, "settings.json"), join(dir, "no-policy.json"));
    for (const ok of ["wss://relay.example", "ws://localhost:8787", "ws://127.0.0.1:1234/x", "ws://[::1]:9"])
      expect(() => f.update((d) => void (d.relay = { url: ok }))).not.toThrow();
    for (const bad of ["ws://relay.example", "ws://localhost.evil.example", "http://relay.example"])
      expect(() => f.update((d) => void (d.relay = { url: bad }))).toThrow();
  });
});
