// A file channel's server side (server/src/relay/files.ts) on a stand-in channel: backpressure, the request
// checks, and the idle close. The real channel path is in test/e2e/relay-files.test.ts.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcError } from "../../src/core/errors.ts";
import {
  FILE_CHUNK_BYTES,
  FILE_HIGH_WATER,
  FILE_LOW_WATER,
  parseFileRequest,
  serveFileChannel,
  type ChannelFiles,
  type FileDc,
} from "../../src/relay/files.ts";

const dir = mkdtempSync(join(tmpdir(), "lm-files-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** A channel whose send buffer drains only when the test says so. */
class StandIn implements FileDc {
  buffered = 0;
  low = 0;
  texts: string[] = [];
  bytes: Uint8Array[] = [];
  closed = false;
  private onLow?: () => void;
  private onMsg?: (m: string | Buffer | ArrayBuffer) => void;
  private onClose?: () => void;
  sendMessage(m: string) {
    this.texts.push(m);
    return true;
  }
  sendMessageBinary(b: Uint8Array) {
    this.bytes.push(b);
    this.buffered += b.length;
    return true;
  }
  bufferedAmount() {
    return this.buffered;
  }
  setBufferedAmountLowThreshold(n: number) {
    this.low = n;
  }
  onBufferedAmountLow(cb: () => void) {
    this.onLow = cb;
  }
  onMessage(cb: (m: string | Buffer | ArrayBuffer) => void) {
    this.onMsg = cb;
  }
  onClosed(cb: () => void) {
    this.onClose = cb;
  }
  isOpen() {
    return !this.closed;
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.();
  }
  /** The device sends. */
  device(m: string | Uint8Array) {
    this.onMsg?.(typeof m === "string" ? m : Buffer.from(m));
  }
  /** The network takes what's buffered down to `to`. */
  drain(to = 0) {
    this.buffered = Math.min(this.buffered, to);
    if (this.buffered <= this.low) this.onLow?.();
  }
}

const files = (over: Partial<ChannelFiles> = {}): ChannelFiles => ({
  upload: async (deviceId, blob, name, mime) => ({ id: "a1", name, mime, size: blob.size, kind: "file", createdAt: 1, deviceId }) as never,
  attachment: () => {
    throw RpcError.notFound("Attachment");
  },
  library: () => {
    throw RpcError.notFound("Library item");
  },
  file: () => {
    throw RpcError.notFound("File");
  },
  ...over,
});
const tick = () => new Promise((r) => setTimeout(r, 5));

describe("file channel (server side)", () => {
  test("a download waits while more than the high-water mark is buffered, and goes on once it drains", async () => {
    const big = new Uint8Array(4 * FILE_HIGH_WATER).map((_, i) => i % 251);
    writeFileSync(join(dir, "big.bin"), big);
    const dc = new StandIn();
    serveFileChannel(dc, {
      files: files({ library: () => ({ path: join(dir, "big.bin"), mime: "application/octet-stream", name: "big.bin" }) }),
      deviceId: () => "d1",
      heard: () => {},
      ended: () => {},
    });
    expect(dc.low).toBe(FILE_LOW_WATER);
    dc.device(JSON.stringify({ op: "library", id: "ws:big.bin" }));
    await tick();
    expect(JSON.parse(dc.texts[0]!)).toEqual({ ok: true, size: big.length, mime: "application/octet-stream", name: "big.bin" });
    // Stopped just past the high-water mark: nothing more until the buffer drains. (Reading the file takes as long
    // as it takes: on a slow machine (CI) more than a few ticks, so this waits for the mark rather than counting ticks.)
    for (let i = 0; i < 400 && dc.buffered <= FILE_HIGH_WATER; i++) await tick();
    for (let i = 0; i < 5; i++) await tick();
    const sentBefore = dc.bytes.length;
    expect(dc.buffered).toBeGreaterThan(FILE_HIGH_WATER);
    expect(dc.buffered).toBeLessThanOrEqual(FILE_HIGH_WATER + FILE_CHUNK_BYTES);
    await tick();
    expect(dc.bytes.length).toBe(sentBefore);
    // Draining to the low mark lets it go on, until it's all out.
    for (let i = 0; i < 50 && dc.bytes.reduce((n, b) => n + b.length, 0) < big.length; i++) {
      dc.drain(FILE_LOW_WATER);
      await tick();
    }
    expect(dc.bytes.every((b) => b.length <= FILE_CHUNK_BYTES)).toBe(true);
    expect(Buffer.concat(dc.bytes)).toEqual(Buffer.from(big));
  });

  test("a picture the model in use can't see: refused before its bytes, with the sentence; another file is taken", async () => {
    const said = "Text-only can't see pictures. Choose another model in Settings → Model to send one.";
    const refuses = (mime: string) => (mime.startsWith("image/") ? said : undefined);
    let saved = 0;
    const serve = () => {
      const dc = new StandIn();
      serveFileChannel(dc, {
        files: files({ refuses, upload: async () => (saved++, { id: "a1" }) as never }),
        deviceId: () => "d1",
        heard: () => {},
        ended: () => {},
      });
      return dc;
    };
    const pic = serve();
    pic.device(JSON.stringify({ op: "upload", name: "photo.png", mime: "image/png; x=1", size: 4 }));
    await tick();
    expect(JSON.parse(pic.texts[0]!)).toEqual({ error: said, status: 415 });
    const doc = serve();
    doc.device(JSON.stringify({ op: "upload", name: "notes.txt", mime: "text/plain", size: 4 }));
    doc.device(new Uint8Array([1, 2, 3, 4]));
    await tick();
    expect(JSON.parse(doc.texts[0]!).ok).toBe(true);
    expect(saved).toBe(1);
  });

  test("a System files download (op file) asks for the path and streams the file", async () => {
    writeFileSync(join(dir, "clip.mov"), "MOVIE");
    const dc = new StandIn();
    let asked: string | undefined;
    serveFileChannel(dc, {
      files: files({
        file: (path) => {
          asked = path;
          return { path: join(dir, "clip.mov"), mime: "video/quicktime", name: "clip.mov" };
        },
      }),
      deviceId: () => "d1",
      heard: () => {},
      ended: () => {},
    });
    dc.device(JSON.stringify({ op: "file", id: "storage/clip.mov" }));
    for (let i = 0; i < 50 && !dc.bytes.length; i++) await tick();
    expect(asked).toBe("storage/clip.mov");
    expect(JSON.parse(dc.texts[0]!)).toEqual({ ok: true, size: 5, mime: "video/quicktime", name: "clip.mov" });
    expect(Buffer.concat(dc.bytes).toString()).toBe("MOVIE");
  });

  test("an upload is saved once all its bytes are in, for the session's device", async () => {
    const dc = new StandIn();
    let saved: { deviceId: string; size: number; name: string; mime: string } | undefined;
    serveFileChannel(dc, {
      files: files({
        upload: async (deviceId, blob, name, mime) => {
          saved = { deviceId, size: blob.size, name, mime };
          return { id: "a1", name, mime, size: blob.size, kind: "file", createdAt: 1 };
        },
      }),
      deviceId: () => "d1",
      heard: () => {},
      ended: () => {},
    });
    dc.device(JSON.stringify({ op: "upload", name: "notes.txt", mime: "text/plain; charset=utf-8", size: 10 }));
    dc.device(new Uint8Array(6));
    await tick();
    expect(saved).toBeUndefined();
    dc.device(new Uint8Array(4));
    await tick();
    expect(saved).toEqual({ deviceId: "d1", size: 10, name: "notes.txt", mime: "text/plain" });
    expect(JSON.parse(dc.texts[0]!)).toMatchObject({ ok: true, attachment: { id: "a1" } });
  });

  test("a device removed since is refused as over HTTP (401); a bad request is a 400", async () => {
    const dc = new StandIn();
    serveFileChannel(dc, { files: files(), deviceId: () => undefined, heard: () => {}, ended: () => {} });
    dc.device(JSON.stringify({ op: "attachment", id: "x" }));
    await tick();
    expect(JSON.parse(dc.texts[0]!)).toEqual({ error: "device_removed", status: 401 });
    expect(() => parseFileRequest("{}")).toThrow("Bad file request");
    expect(() => parseFileRequest(JSON.stringify({ op: "upload", size: -1 }))).toThrow("Bad file request");
    const dc2 = new StandIn();
    serveFileChannel(dc2, { files: files(), deviceId: () => "d1", heard: () => {}, ended: () => {} });
    dc2.device(new Uint8Array([1, 2]));
    await tick();
    expect(JSON.parse(dc2.texts[0]!)).toEqual({ error: "Bad file request", status: 400 });
  });

  test("traffic counts as hearing from the device; a channel idle too long is closed", async () => {
    const dc = new StandIn();
    let heard = 0;
    let ended = 0;
    serveFileChannel(dc, { files: files(), deviceId: () => "d1", heard: () => heard++, ended: () => ended++, idleMs: 30 });
    dc.device(JSON.stringify({ op: "upload", size: 5 }));
    expect(heard).toBe(1);
    await new Promise((r) => setTimeout(r, 80));
    expect(dc.closed).toBe(true);
    expect(ended).toBe(1);
  });
});
