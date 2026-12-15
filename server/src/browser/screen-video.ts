// A hosted server's live browser as video (design §14, cloud live browser 2026-12-04): the page's part of the
// virtual screen (Xvfb), encoded to H.264 by ffmpeg (x11grab, libx264) and sent on the connection's video track.
// Chrome's own screencast took ~1.4 CPUs for a moving page (a JPEG of the whole page 30 times a second) and drained
// a shared-CPU machine's burst balance in a minute; grabbing the screen and encoding only what changed costs a
// fraction of that, and the stream adapts: lower rate and bitrate when the device's NACKs say packets are lost or
// the server falls behind, back up when it's clean. Nothing is sent while the page is still (mpdecimate).
import { spawn, type ChildProcess } from "node:child_process";
import { logger } from "../core/log.ts";
import { lowPriority } from "../core/low-priority.ts";
import type { VideoFeedback, VideoTrack } from "../relay/video-track.ts";

const log = logger("browser");

/** Where the page is on the screen, in pixels. */
export interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ScreenVideo {
  /**
   * Streams this part of the screen to the track, at most `maxWidth` wide, until stopped; the picture's size.
   * `changed`: the picture changed (a frame other than the first after a start: still frames aren't sent).
   */
  stream(
    region: Region,
    maxWidth: number,
    track: VideoTrack,
    changed?: () => void,
  ): { width: number; height: number; keyframe(): void; stop(): void };
}

/**
 * The rates the stream steps through: the first while the link and the CPU keep up. At most 15 frames a second
 * (owner, 2026-12-05): enough to follow a page, at half the encoder's work of 30.
 */
export const TIERS = [
  { fps: 15, kbps: 1500 },
  { fps: 12, kbps: 900 },
  { fps: 8, kbps: 600 },
  { fps: 6, kbps: 500 },
  { fps: 3, kbps: 300 },
] as const;
const SHARED_CPU_LIMIT = TIERS.findIndex((t) => t.fps <= 6);
export type Tier = (typeof TIERS)[number];

/** Loss (NACKed packets / sent, over the last window) that steps down, and below which it may step up. */
const LOSS_DOWN = 0.04;
const LOSS_UP = 0.01;
const WINDOW_MS = 2000;
/** Clean for this long: one step up. */
const UP_AFTER_MS = 8000;
/** The server's timers this late (its CPU starved): one step down. */
const LAG_MS = 150;
/**
 * ffmpeg writing frames all along (a moving page) at under this share of its tier's rate for STARVE_MS: it's starved
 * of CPU (work runs below the server, so the server's own timers stay on time while it falls behind). One step down.
 */
const STARVED = 0.6;
const STARVE_MS = 5000;
/** At most one encoder restart (a key frame, a step) this often. */
const RESTART_MS = 1000;

export interface FfmpegScreenVideoOptions {
  ffmpeg: string;
  /** The local shared CPU is severely throttled. The dedicated browser has its own encoder. */
  severeThrottle?: () => boolean;
  /** The X display (DISPLAY). */
  display: string;
  /** What ffmpeg reads instead of the screen (tests and benchmarks): its input arguments. */
  input?: (region: Region, fps: number) => string[];
}

/** The ffmpeg arguments for one tier: the screen's region in, FLV with H.264 out (each frame one tag). */
export function encoderArgs(input: string[], region: Region, width: number, t: Tier): string[] {
  const scale = width < region.width ? `,scale=${width}:-2` : "";
  return [
    ...["-hide_banner", "-loglevel", "error", "-nostdin", "-fflags", "nobuffer"],
    ...input,
    // Only frames that differ from the last one sent go to the encoder: a still page costs nothing.
    ...["-vf", `mpdecimate${scale}`, "-vsync", "passthrough"],
    ...["-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency", "-profile:v", "baseline", "-pix_fmt", "yuv420p"],
    // One key frame at the start; later ones only when the device asks (a restart).
    ...["-g", "100000", "-bf", "0", "-b:v", `${t.kbps}k`, "-maxrate", `${t.kbps}k`, "-bufsize", `${Math.round(t.kbps / 2)}k`],
    ...["-flush_packets", "1", "-flvflags", "no_duration_filesize", "-f", "flv", "pipe:1"],
  ];
}

/** The picture's size for a region at most `maxWidth` wide (even, as H.264's 4:2:0 needs). */
export function pictureSize(region: Region, maxWidth: number): { width: number; height: number } {
  const width = Math.min(region.width, Math.max(2, maxWidth)) & ~1;
  return { width, height: Math.round((region.height * width) / region.width / 2) * 2 };
}

export class FfmpegScreenVideo implements ScreenVideo {
  constructor(private readonly o: FfmpegScreenVideoOptions) {}

  stream(region: Region, maxWidth: number, track: VideoTrack, changed?: () => void) {
    const size = pictureSize(region, maxWidth);
    const input =
      this.o.input ??
      ((r: Region, fps: number) => [
        ...["-f", "x11grab", "-draw_mouse", "0", "-framerate", String(fps), "-video_size", `${r.width}x${r.height}`],
        ...["-i", `${this.o.display}+${r.x},${r.y}`],
      ]);
    const adapt = new Adapter();
    let proc: ChildProcess | undefined;
    let stopped = false;
    let restartedAt = 0;
    let pending: ReturnType<typeof setTimeout> | undefined;
    const start = () => {
      proc?.kill("SIGKILL");
      restartedAt = Date.now();
      const tier = TIERS[adapt.tier]!;
      const [cmd, ...args] = lowPriority([this.o.ffmpeg, ...encoderArgs(input(region, tier.fps), region, size.width, tier)]);
      const p = spawn(cmd!, args, { stdio: ["ignore", "pipe", "pipe"] });
      proc = p;
      // The first frame after a start is the whole picture (a key frame), not a change.
      let first = true;
      const flv = new FlvFrames((nals) => {
        track.sendFrame(nals, performance.now());
        if (first) first = false;
        else changed?.();
      });
      p.stdout!.on("data", (b: Buffer) => flv.push(b));
      let err = "";
      p.stderr!.on("data", (b: Buffer) => (err = (err + b.toString()).slice(-500)));
      p.on("exit", (code) => {
        if (stopped || proc !== p) return;
        log.warn("live video: the encoder stopped; starting it again", { code, error: err.trim() });
        restart(1000);
      });
    };
    // A restart (a key frame, another tier) at most once a RESTART_MS.
    const restart = (after = Math.max(0, restartedAt + RESTART_MS - Date.now())) => {
      if (stopped || pending) return;
      pending = setTimeout(() => {
        pending = undefined;
        if (!stopped) start();
      }, after);
    };
    track.onFeedback = (f: VideoFeedback) => {
      if ("keyframe" in f) return restart();
      adapt.nacked(f.nacked);
    };
    // Each second: the loss and the server's own lag decide the tier.
    let tick = performance.now();
    const timer = setInterval(() => {
      const now = performance.now();
      const lag = now - tick - 500;
      tick = now;
      if (adapt.step(now, track.packets, lag, track.frames, this.o.severeThrottle?.())) {
        log.info("live video: rate changed", { ...TIERS[adapt.tier]!, lagMs: Math.round(lag) });
        restart();
      }
    }, 500);
    start();
    return {
      ...size,
      /** The rate it's at now (TIERS). */
      get tier() {
        return adapt.tier;
      },
      keyframe: () => restart(),
      stop: () => {
        stopped = true;
        clearInterval(timer);
        clearTimeout(pending);
        track.onFeedback = undefined;
        proc?.kill("SIGKILL");
      },
    };
  }
}

/** Picks the tier from the device's loss (its NACKs over the packets sent), the server's lag and ffmpeg's own rate. */
export class Adapter {
  tier = 0;
  private nacks: { at: number; n: number }[] = [];
  private sent: { at: number; n: number }[] = [];
  private cleanSince: number | undefined;
  private changedAt = 0;
  private lagging = 0;
  /** Frames ffmpeg wrote so far, at each step (the last STARVE_MS). */
  private written: { at: number; n: number }[] = [];

  nacked(n: number, at = performance.now()) {
    this.nacks.push({ at, n });
  }

  /**
   * The tier changed (the encoder restarts with it). `packets`: sent so far; `lag`: how late the timer fired;
   * `frames`: frames ffmpeg wrote so far.
   */
  step(now: number, packets: number, lag: number, frames?: number, severeThrottle = false): boolean {
    this.sent.push({ at: now, n: packets });
    while (this.sent.length > 1 && this.sent[0]!.at < now - WINDOW_MS) this.sent.shift();
    while (this.nacks.length && this.nacks[0]!.at < now - WINDOW_MS) this.nacks.shift();
    const sent = packets - this.sent[0]!.n;
    const loss = sent > 20 ? this.nacks.reduce((a, b) => a + b.n, 0) / sent : 0;
    this.lagging = lag > LAG_MS ? this.lagging + 1 : 0;
    const starved = this.starved(now, frames);
    const settled = now - this.changedAt > WINDOW_MS;
    // Leave time for the page and its input even if ffmpeg keeps up. Loss can still push the rate lower.
    const fastest = severeThrottle ? SHARED_CPU_LIMIT : 0;
    if (this.tier < fastest) return this.change(now, fastest);
    if (settled && (loss > LOSS_DOWN || this.lagging >= 2 || starved) && this.tier < TIERS.length - 1)
      return this.change(now, this.tier + 1);
    if (loss > LOSS_UP || this.lagging || starved || (severeThrottle && this.tier === fastest)) this.cleanSince = undefined;
    else this.cleanSince ??= now;
    if (this.tier > fastest && this.cleanSince !== undefined && now - this.cleanSince > UP_AFTER_MS) return this.change(now, this.tier - 1);
    return false;
  }

  /**
   * ffmpeg wrote frames every second of the last STARVE_MS (the page is moving: a still one's are dropped by
   * mpdecimate, which says nothing about the CPU), but under STARVED of its tier's rate.
   */
  private starved(now: number, frames: number | undefined): boolean {
    if (frames === undefined) return false;
    const w = this.written;
    w.push({ at: now, n: frames });
    while (w.length > 1 && w[1]!.at <= now - STARVE_MS) w.shift();
    const first = w[0]!;
    if (now - first.at < STARVE_MS) return false;
    let j = 0;
    for (const e of w) {
      if (e.at > now - 1000) break;
      while (w[j]!.at < e.at + 1000) j++;
      if (w[j]!.n <= e.n) return false;
    }
    return (frames - first.n) / ((now - first.at) / 1000) < STARVED * TIERS[this.tier]!.fps;
  }

  private change(now: number, tier: number) {
    this.tier = tier;
    this.written = [];
    this.changedAt = now;
    this.cleanSince = undefined;
    this.nacks = [];
    this.lagging = 0;
    return true;
  }
}

/**
 * ffmpeg's FLV, back into frames: each video tag is one frame, its NAL units length-prefixed; the AVC sequence
 * header carries the SPS and PPS, which go before each key frame.
 */
export class FlvFrames {
  private buf: Buffer = Buffer.alloc(0);
  private header = false;
  private params: Buffer[] = [];

  constructor(private readonly frame: (nals: Buffer[]) => void) {}

  push(b: Buffer) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, b]) : b;
    if (!this.header) {
      if (this.buf.length < 13) return;
      // "FLV", version, flags, the header's size, then the first previous-tag size.
      this.buf = this.buf.subarray(this.buf.readUInt32BE(5) + 4);
      this.header = true;
    }
    while (this.buf.length >= 11) {
      const size = this.buf.readUIntBE(1, 3);
      if (this.buf.length < 11 + size + 4) return;
      if (this.buf[0] === 9) this.video(this.buf.subarray(11, 11 + size));
      this.buf = this.buf.subarray(11 + size + 4);
    }
  }

  private video(d: Buffer) {
    if (d.length < 5 || (d[0]! & 0x0f) !== 7) return; // AVC only
    const key = d[0]! >> 4 === 1;
    if (d[1] === 0) {
      // AVCDecoderConfigurationRecord (after the tag's 5 bytes): the SPSs' count at 10, then the PPSs'.
      const params: Buffer[] = [];
      let p = 10;
      for (const mask of [0x1f, 0xff]) {
        const n = d[p++]! & mask;
        for (let i = 0; i < n && p + 2 <= d.length; i++) {
          const len = d.readUInt16BE(p);
          params.push(d.subarray(p + 2, p + 2 + len));
          p += 2 + len;
        }
      }
      this.params = params;
      return;
    }
    if (d[1] !== 1) return;
    const nals: Buffer[] = key ? [...this.params] : [];
    for (let p = 5; p + 4 <= d.length;) {
      const len = d.readUInt32BE(p);
      nals.push(d.subarray(p + 4, p + 4 + len));
      p += 4 + len;
    }
    this.frame(nals);
  }
}
