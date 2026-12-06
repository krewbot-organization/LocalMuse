// The live video track on a device's relay session (design §14, cloud live browser 2026-12-04): a send-only H.264
// track offered with the data channel. An app that plays video takes it; an older one rejects it (its WebRTC is
// built without media) and gets JPEG frames on the channel as before.
//
// Packets are made here (RFC 6184, packetization-mode 1) and go out raw on the track (libdatachannel encrypts
// them): its own NACK responder resends a packet under its first sequence number, which SRTP refuses as a replay.
// A packet the device NACKs goes again as RTX (RFC 4588, its own SSRC and sequence numbers); a device that lost
// too much asks for a key frame (PLI). The share of packets it NACKs is the loss the stream adapts to.
import { randomInt } from "node:crypto";
import nodeDataChannel from "node-datachannel";

const { Video } = nodeDataChannel;
type Pc = InstanceType<typeof nodeDataChannel.PeerConnection>;

export const VIDEO_PT = 96;
export const RTX_PT = 97;
/** RTP payload per packet: fits a 1280-byte path MTU after SRTP, UDP, IP and TURN. */
const MAX_PAYLOAD = 1100;
/** Packets kept for resending: a few seconds at the top rate. */
const KEPT = 2048;

/** What the device says about the stream. */
export type VideoFeedback = { keyframe: true } | { nacked: number };

/** A connection's video track. */
export interface VideoTrack {
  /** The device took the track (it plays video); false: it gets JPEG frames. */
  readonly open: boolean;
  /** One frame: its NAL units (no start codes), a key frame's with its SPS and PPS first. `ms`: when it was taken. */
  sendFrame(nals: Buffer[], ms: number): void;
  /** Packets sent so far (the denominator of the loss the device's NACKs say). */
  readonly packets: number;
  /** Frames sent so far (the encoder's real rate: a starved one sends fewer than its tier's). */
  readonly frames?: number;
  onFeedback?: (f: VideoFeedback) => void;
}

/** Adds the send-only video track to a peer connection, before its data channel (one offer for both). */
export function addVideoTrack(pc: Pc): VideoTrack {
  const ssrc = randomInt(1, 2 ** 31);
  const rtxSsrc = randomInt(1, 2 ** 31);
  const media = new Video("video", "SendOnly");
  media.addH264Codec(VIDEO_PT);
  media.addRTXCodec(RTX_PT, VIDEO_PT, 90_000);
  media.addSSRC(ssrc, "browser");
  media.addSSRC(rtxSsrc, "browser");
  const track = pc.addTrack(media);
  let open = false;
  track.onOpen(() => (open = true));
  track.onClosed(() => (open = false));
  let seq = randomInt(0, 0x10000);
  let rtxSeq = randomInt(0, 0x10000);
  let packets = 0;
  let frames = 0;
  const kept = new Map<number, Buffer>();
  const send = (p: Buffer) => {
    try {
      track.sendMessageBinary(p);
    } catch {
      // closed meanwhile: the session ends on its own
    }
  };
  const t: VideoTrack = {
    get open() {
      return open && track.isOpen();
    },
    get packets() {
      return packets;
    },
    get frames() {
      return frames;
    },
    sendFrame(nals, ms) {
      frames++;
      const ts = Math.round(ms * 90) >>> 0;
      const payloads = nals.flatMap((n) => fragment(n));
      payloads.forEach((payload, i) => {
        const p = rtpPacket(VIDEO_PT, i === payloads.length - 1, seq, ts, ssrc, payload);
        kept.set(seq, p);
        kept.delete((seq - KEPT) & 0xffff);
        seq = (seq + 1) & 0xffff;
        packets++;
        send(p);
      });
    },
  };
  track.onMessage((m) => {
    for (const f of rtcpFeedback(m)) {
      if ("nacked" in f)
        for (const s of f.seqs) {
          const p = kept.get(s);
          if (!p) continue;
          // RTX: the original sequence number, then the original payload, under the RTX SSRC.
          send(
            rtpPacket(RTX_PT, (p[1]! & 0x80) !== 0, rtxSeq, p.readUInt32BE(4), rtxSsrc, Buffer.concat([p.subarray(2, 4), p.subarray(12)])),
          );
          rtxSeq = (rtxSeq + 1) & 0xffff;
        }
      t.onFeedback?.("nacked" in f ? { nacked: f.seqs.length } : f);
    }
  });
  return t;
}

export function rtpPacket(pt: number, marker: boolean, seq: number, ts: number, ssrc: number, payload: Buffer): Buffer {
  const p = Buffer.alloc(12 + payload.length);
  p[0] = 0x80;
  p[1] = (marker ? 0x80 : 0) | pt;
  p.writeUInt16BE(seq & 0xffff, 2);
  p.writeUInt32BE(ts >>> 0, 4);
  p.writeUInt32BE(ssrc >>> 0, 8);
  payload.copy(p, 12);
  return p;
}

/** One NAL unit as RTP payloads: whole when it fits, else FU-A fragments. */
export function fragment(nal: Buffer, max = MAX_PAYLOAD): Buffer[] {
  if (nal.length <= max) return [nal];
  const out: Buffer[] = [];
  const indicator = (nal[0]! & 0xe0) | 28;
  const type = nal[0]! & 0x1f;
  for (let at = 1; at < nal.length; at += max - 2) {
    const end = Math.min(nal.length, at + max - 2);
    const header = (at === 1 ? 0x80 : 0) | (end === nal.length ? 0x40 : 0) | type;
    out.push(Buffer.concat([Buffer.from([indicator, header]), nal.subarray(at, end)]));
  }
  return out;
}

/** Key frame requests (PLI, FIR) and NACKs in a compound RTCP packet; anything else is skipped. */
export function rtcpFeedback(m: Buffer): ({ keyframe: true } | { nacked: true; seqs: number[] })[] {
  const out: ({ keyframe: true } | { nacked: true; seqs: number[] })[] = [];
  for (let p = 0; p + 4 <= m.length;) {
    const fmt = m[p]! & 0x1f;
    const pt = m[p + 1]!;
    const end = p + (m.readUInt16BE(p + 2) + 1) * 4;
    if (end > m.length) break;
    if (pt === 206 && (fmt === 1 || fmt === 4)) out.push({ keyframe: true });
    else if (pt === 205 && fmt === 1) {
      const seqs: number[] = [];
      for (let q = p + 12; q + 4 <= end; q += 4) {
        const pid = m.readUInt16BE(q);
        const blp = m.readUInt16BE(q + 2);
        seqs.push(pid);
        for (let i = 0; i < 16; i++) if (blp & (1 << i)) seqs.push((pid + i + 1) & 0xffff);
      }
      out.push({ nacked: true, seqs });
    }
    p = end;
  }
  return out;
}
