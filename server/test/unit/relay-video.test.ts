// The cloud live browser's video track (design §14, 2026-12-04), negotiated with the data channel by capability:
// a server that can stream (hosted) offers it; an app that plays video takes it; an older app, built without media,
// rejects it and still connects (it gets JPEG frames); a Mac host offers none. On the track: H.264 in RTP, a lost
// packet resent as RTX when the device NACKs it, and a device's key frame request heard.
import { until } from "../support/wait.ts";
import { describe, expect, onTestFinished, test } from "bun:test";
import dgram from "node:dgram";
import nodeDataChannel from "node-datachannel";
import type { DevicePeer } from "../../src/http/server.ts";
import type { Device } from "../../src/protocol/models.ts";
import { RelaySessions } from "../../src/relay/sessions.ts";
import { generateIdentity, sign, type Identity } from "../../src/relay/signed.ts";
import { fragment, RTX_PT, rtcpFeedback, type VideoFeedback } from "../../src/relay/video-track.ts";

const { PeerConnection } = nodeDataChannel;
type Pc = InstanceType<typeof PeerConnection>;
type Track = Parameters<Parameters<Pc["onTrack"]>[0]>[0];

/** A device connecting through a stand-in relay: `rejectVideo` answers as an app built without media does. */
async function connect(o: { offerVideo: boolean; rejectVideo?: boolean }) {
  const assistant: Identity = await generateIdentity();
  const phone = await generateIdentity();
  const app = new PeerConnection("app", { iceServers: [] });
  let offer = "";
  let track: Track | undefined;
  app.onTrack((t) => (track = t));
  // Which step a connection that never comes stalled at (seen once on CI, not reproduced).
  const steps: string[] = [];
  const peers: DevicePeer[] = [];
  // Held: node-datachannel closes a channel whose object is garbage-collected (the old-app test forces one).
  const channels: unknown[] = [];
  const sessions = new RelaySessions({
    identity: assistant,
    link: {
      send: async (m: Record<string, any>) => {
        if (m.t !== "signal") return;
        if (m.data.sdp) {
          offer = m.data.sdp;
          const answered = new Promise<string>((r) => app.onLocalDescription((sdp) => r(sdp)));
          app.setRemoteDescription(o.rejectVideo ? offer.replace(/m=video \d+/, "m=video 0") : offer, "offer");
          const sdp = await answered;
          steps.push("answered");
          const fp = /a=fingerprint:(\S+ \S+)/.exec(sdp)![1]!;
          const dtls = await sign("lm-dtls", { aid: assistant.id, did: phone.id, session: "S", fp }, phone);
          sessions.message({ t: "signal", session: "S", data: { type: "answer", sdp, dtls } });
        } else if (m.data.candidate) {
          steps.push(`candidate for ${m.data.mid}`);
          app.addRemoteCandidate(m.data.candidate, m.data.mid);
        }
      },
    } as never,
    gate: { issuePass: async () => "PASS", redeemTicket: async () => true },
    devices: {
      byDid: () => ({ id: "dev1", removed: false }),
      get: () => ({ id: "dev1", name: "Phone" }) as Device,
      addRelayDevice: async () => ({ id: "dev1" }) as Device,
      full: () => undefined,
    } as never,
    attach: (peer) => {
      peers.push(peer);
      return { message: async () => {}, closed() {} };
    },
    video: () => o.offerVideo,
  });
  app.onLocalCandidate((candidate, mid) => sessions.message({ t: "signal", session: "S", data: { candidate, mid } }));
  app.onDataChannel((ch) => {
    channels.push(ch);
    steps.push(`channel ${ch.isOpen() ? "open" : "not open"}`);
    ch.sendMessage(JSON.stringify({ t: "hello", name: "Phone", platform: "iphone" }));
  });
  sessions.accepted("S", phone.id, "pass");
  sessions.message({ t: "ice", session: "S", iceServers: [] });
  await until("the connection", () => peers.length > 0).catch((err) => {
    const state = `app: ${app.state()}, ice ${app.iceState()}, gathering ${app.gatheringState()}`;
    throw new Error(`${(err as Error).message} (${state}; ${steps.join(", ") || "no step"})`);
  });
  expect(peers.length).toBe(1);
  return {
    peer: peers[0]!,
    offer,
    track: () => track,
    channels,
    close: () => {
      sessions.closeAll();
      app.close();
    },
  };
}

describe("the video track's negotiation", () => {
  test("cloud server, new app: the track is offered with the channel and taken", async () => {
    const c = await connect({ offerVideo: true });
    expect(c.offer).toContain("m=video");
    expect(c.offer).toContain("m=application");
    await until("the track to open", () => c.peer.video?.open);
    expect(c.peer.video?.open).toBe(true);
    c.close();
  });

  test("cloud server, old app (no media): it rejects the track, still connects, and gets JPEG frames", async () => {
    const c = await connect({ offerVideo: true, rejectVideo: true });
    Bun.gc(true); // a collection meanwhile must not close the app's channel (it did once on CI)
    await Bun.sleep(300);
    expect(c.peer.video).toBeDefined();
    expect(c.peer.video!.open).toBe(false);
    expect(c.peer.readyState).toBe(1);
    c.close();
  });

  test("Mac host: no track is offered", async () => {
    const c = await connect({ offerVideo: false });
    expect(c.offer).not.toContain("m=video");
    expect(c.peer.video).toBeUndefined();
    c.close();
  });

  test("on the track: frames as RTP, a NACKed packet again as RTX, a key frame request heard", async () => {
    const c = await connect({ offerVideo: true });
    await until("the track to open", () => c.peer.video?.open);
    const got: Buffer[] = [];
    c.track()!.onMessage((m) => void got.push(Buffer.from(m)));
    const feedback: VideoFeedback[] = [];
    c.peer.video!.onFeedback = (f) => void feedback.push(f);
    const idr = Buffer.alloc(3000, 1);
    idr[0] = 0x65;
    c.peer.video!.sendFrame([Buffer.from([0x67, 1, 2]), Buffer.from([0x68, 3]), idr], 1000);
    await until("the frame", () => got.some((p) => p[1]! >= 0x80 && p[1]! !== 200));
    const rtp = got.filter((p) => (p[1]! & 0x7f) === 96);
    // SPS, PPS, then the IDR in FU-A pieces; the marker on the last.
    expect(rtp.length).toBe(2 + fragment(idr).length);
    expect(rtp.at(-1)![1]! & 0x80).toBe(0x80);
    expect(rtp[2]![12]! & 0x1f).toBe(28);
    // The device NACKs the third packet: it comes again as RTX, carrying its sequence number.
    const lost = rtp[2]!.readUInt16BE(2);
    const nack = Buffer.alloc(16);
    nack.set([0x81, 205]);
    nack.writeUInt16BE(3, 2);
    nack.writeUInt32BE(rtp[2]!.readUInt32BE(8), 8);
    nack.writeUInt16BE(lost, 12);
    c.track()!.sendMessageBinary(nack);
    const pli = Buffer.from([0x81, 206, 0, 2, 0, 0, 0, 1, 0, 0, 0, 0]);
    c.track()!.sendMessageBinary(pli);
    await until("the feedback", () => feedback.length >= 2);
    const rtx = got.find((p) => (p[1]! & 0x7f) === RTX_PT);
    expect(rtx?.readUInt16BE(12)).toBe(lost);
    expect(rtx!.subarray(14)).toEqual(rtp[2]!.subarray(12));
    expect(feedback).toEqual([{ nacked: 1 }, { keyframe: true }]);
    c.close();
  });
});

test("RTCP feedback: PLI, FIR and NACK bitmasks; anything else skipped", () => {
  const nack = Buffer.from([0x81, 205, 0, 3, 0, 0, 0, 1, 0, 0, 0, 2, 0xff, 0xff, 0b0000_0000, 0b0000_0101]);
  const rr = Buffer.from([0x80, 201, 0, 1, 0, 0, 0, 1]);
  const fir = Buffer.from([0x84, 206, 0, 4, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0, 0]);
  expect(rtcpFeedback(Buffer.concat([rr, nack, fir]))).toEqual([{ nacked: true, seqs: [0xffff, 0, 2] }, { keyframe: true }]);
  expect(rtcpFeedback(Buffer.from([1, 2]))).toEqual([]);
});

// Through a slow, lossy link (a UDP proxy adding delay and dropping packets, between two real WebRTC peers): the
// device NACKs each gap, and the stream steps its rate down. Needs ffmpeg (a moving test picture stands in for
// the screen).
test.skipIf(!Bun.which("ffmpeg"))(
  "a lossy link steps the rate down, and frames keep coming",
  async () => {
    const { FfmpegScreenVideo, TIERS } = await import("../../src/browser/screen-video.ts");
    const { addVideoTrack } = await import("../../src/relay/video-track.ts");
    const ONE_WAY = 50;
    let loss = 0; // once connected: 12%
    const base = 41000 + Math.floor(Math.random() * 8000) * 2;
    const [pa, pb] = [base, base + 1];
    // Two proxy sockets: what reaches `sa` (from the app) goes on to the server from `sb`, and back the other way,
    // so each side sees the other at the address it was told.
    const bound = () =>
      new Promise<dgram.Socket>((r) => {
        const s = dgram.createSocket("udp4");
        s.bind(0, "127.0.0.1", () => r(s));
      });
    const [sa, sb] = [await bound(), await bound()];
    let closed = false;
    const later = (from: dgram.Socket, to: number) => (m: Buffer) => {
      if (Math.random() >= loss)
        setTimeout(() => {
          if (!closed) from.send(m, to, "127.0.0.1");
        }, ONE_WAY);
    };
    sa.on("message", later(sb, pa));
    sb.on("message", later(sa, pb));
    const opts = (port: number) => ({ iceServers: [], portRangeBegin: port, portRangeEnd: port, bindAddress: "127.0.0.1" });
    const A = new PeerConnection("server", opts(pa));
    const B = new PeerConnection("app", opts(pb));
    onTestFinished(() => {
      closed = true;
      A.close();
      B.close();
      sa.close();
      sb.close();
    });
    const host = (c: string, port: number) => c.replace(/ (\d+\.\d+\.\d+\.\d+) (\d+) typ host/, ` 127.0.0.1 ${port} typ host`);
    // Only the proxy's addresses: none in the descriptions.
    const bare = (sdp: string) => sdp.replace(/a=candidate:.*\r?\n/g, "");
    A.onLocalDescription((sdp, type) => B.setRemoteDescription(bare(sdp), type));
    B.onLocalDescription((sdp, type) => A.setRemoteDescription(bare(sdp), type));
    A.onLocalCandidate((c, mid) => c.includes(`127.0.0.1 ${pa} typ host`) && B.addRemoteCandidate(host(c, sa.address().port), mid));
    B.onLocalCandidate((c, mid) => c.includes(`127.0.0.1 ${pb} typ host`) && A.addRemoteCandidate(host(c, sb.address().port), mid));
    const track = addVideoTrack(A);
    let app: Track | undefined;
    B.onTrack((t) => (app = t));
    A.createDataChannel("rpc");
    await until("video track to open", () => app && track.open, 4000);
    // The device: NACK every gap; count frames (marker bits).
    let highest = -1;
    let frames = 0;
    app!.onMessage((m) => {
      const p = Buffer.from(m);
      if ((p[1]! & 0x7f) !== 96) return;
      if (p[1]! & 0x80) frames++;
      const seq = p.readUInt16BE(2);
      if (highest >= 0 && ((seq - highest) & 0xffff) < 0x8000) {
        for (let s = (highest + 1) & 0xffff; s !== seq; s = (s + 1) & 0xffff) {
          const nack = Buffer.alloc(16);
          nack.set([0x81, 205]);
          nack.writeUInt16BE(3, 2);
          nack.writeUInt16BE(s, 12);
          app!.sendMessageBinary(nack);
        }
      }
      if (highest < 0 || ((seq - highest) & 0xffff) < 0x8000) highest = seq;
    });
    const video = new FfmpegScreenVideo({
      ffmpeg: Bun.which("ffmpeg")!,
      display: ":0",
      input: (r, fps) => ["-re", "-f", "lavfi", "-i", `testsrc2=size=${r.width}x${r.height}:rate=${fps}`],
    });
    const s = video.stream({ x: 0, y: 0, width: 1280, height: 832 }, 1280, track);
    onTestFinished(() => s.stop());
    await until("first video frame", () => frames > 0, 4000);
    loss = 0.12;
    await until("lower frame rate", () => TIERS[s.tier]!.fps < 15, 8000);
    const before = frames;
    await until("continued frames at the lower rate", () => frames >= before + 5, 3500);
  },
  20_000,
);
