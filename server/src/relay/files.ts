// Files through the relay (design §3, "Files through the relay"). Over the direct route the apps upload and
// download attachments and Library files with plain HTTP (http/server.ts); the relay route has no HTTP, so
// each transfer gets a data channel of its own on the session's peer connection, which the device opens
// (label "file") once it has its pass. On it:
//   device → {op:"upload", name, mime, size} as text, then the file as binary messages (≤ 64 KiB each);
//            the assistant answers {ok:true, attachment} (the HTTP route's UploadResponse);
//   device → {op:"attachment"|"library"|"file", id} as text (`file`: a System files path); the assistant
//            answers {ok:true, size, mime, name}, then
//            the file as binary messages adding up to size;
//   either may instead be answered {error, status}, the HTTP route's error body and status. The device
//   closes the channel when it has what it asked for.
// Binary, so nothing is base64'd; and backpressured: the sender waits while more than FILE_HIGH_WATER is
// buffered, until it drains under FILE_LOW_WATER. Only a session past its hello (a paired device) gets one,
// and each request checks that device again, as each HTTP request checks the token.
import { httpStatusOf, RpcError } from "../core/errors.ts";
import { logger } from "../core/log.ts";
import { MAX_ATTACHMENT_BYTES } from "../protocol/http.ts";
import type { Attachment } from "../protocol/models.ts";

const log = logger("relay");

/** The label of a file channel (the session's RPC channel is "rpc"). */
export const FILE_CHANNEL = "file";
/** The most one binary message carries (well under the channel's 256 KiB limit). */
export const FILE_CHUNK_BYTES = 64 * 1024;
/** A sender waits while more than this is buffered, until it's under FILE_LOW_WATER. */
export const FILE_HIGH_WATER = 1024 * 1024;
export const FILE_LOW_WATER = 256 * 1024;
/** File channels open at once on one session; more are refused (429). */
export const MAX_FILE_CHANNELS = 4;
/** A file channel nothing happens on for this long is closed (the HTTP listener's idle timeout). */
export const FILE_IDLE_MS = 120_000;
/** The request is a small JSON text. */
const MAX_REQUEST_BYTES = 16 * 1024;

export type FileRequest =
  { op: "upload"; name?: string; mime?: string; size: number } | { op: "attachment" | "library" | "file"; id: string };
export type FileReply =
  { ok: true; attachment: Attachment } | { ok: true; size: number; mime: string; name: string } | { error: string; status: number };

/** A stored file to send. */
export interface FileSource {
  path: string;
  mime: string;
  name: string;
}

/** What the HTTP file routes do, for a file channel (app.ts wires the same stores). */
export interface ChannelFiles {
  upload(deviceId: string, blob: Blob, name: string, mime: string): Promise<Attachment>;
  /** Why an upload of this type isn't taken now (a picture the model in use can't see), else undefined. */
  refuses?(mime: string, size: number): string | undefined;
  /** `GET /attachments/<id>`. */
  attachment(id: string): FileSource;
  /** `GET /library/<id>`. */
  library(id: string): FileSource;
  /** `GET /files/<path>` (Library → System files). */
  file(path: string): FileSource;
}

/** The part of node-datachannel's DataChannel a transfer uses. */
export interface FileDc {
  sendMessage(m: string): boolean;
  sendMessageBinary(b: Uint8Array): boolean;
  bufferedAmount(): number;
  setBufferedAmountLowThreshold(n: number): void;
  onBufferedAmountLow(cb: () => void): void;
  onMessage(cb: (m: string | Buffer | ArrayBuffer) => void): void;
  onClosed(cb: () => void): void;
  isOpen(): boolean;
  close(): void;
}

/** The HTTP route's error body and status for an error (an unexpected one is logged and is a 500). */
export function fileError(err: unknown): { error: string; status: number } {
  if (err instanceof RpcError) return { error: err.message, status: httpStatusOf(err) };
  log.error("file transfer failed", { error: String(err) });
  return { error: "Internal error", status: 500 };
}

/** Parses a channel's request; throws a 400 for anything else. */
export function parseFileRequest(text: string): FileRequest {
  let r: Record<string, unknown>;
  try {
    r = JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new RpcError(400, "Bad file request");
  }
  if (r && r.op === "upload" && typeof r.size === "number" && Number.isSafeInteger(r.size) && r.size >= 0)
    return {
      op: "upload",
      size: r.size,
      ...(typeof r.name === "string" ? { name: r.name } : {}),
      ...(typeof r.mime === "string" ? { mime: r.mime } : {}),
    };
  if (r && (r.op === "attachment" || r.op === "library" || r.op === "file") && typeof r.id === "string" && r.id)
    return { op: r.op, id: r.id };
  throw new RpcError(400, "Bad file request");
}

function bytesOf(m: string | Buffer | ArrayBuffer): Uint8Array {
  return typeof m === "string" ? Buffer.from(m, "utf8") : m instanceof ArrayBuffer ? new Uint8Array(m) : m;
}

/**
 * Serves one file channel: its one request, then the upload's bytes or the download's. `deviceId` says who
 * the session's device is now (undefined once it's removed); `heard` counts the traffic as the device being
 * there (the session's silence check); `ended` is called once when the channel is done.
 */
export function serveFileChannel(
  dc: FileDc,
  o: { files: ChannelFiles; deviceId: () => string | undefined; heard: () => void; ended: () => void; idleMs?: number },
): { close(): void } {
  let phase: "request" | "receiving" | "done" = "request";
  let closed = false;
  let upload: { name: string; mime: string; size: number; parts: Uint8Array[]; got: number } | undefined;
  let drained: (() => void) | undefined;
  let idle: ReturnType<typeof setTimeout> | undefined;
  const touch = () => {
    clearTimeout(idle);
    idle = setTimeout(() => close(), o.idleMs ?? FILE_IDLE_MS);
  };
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(idle);
    drained?.();
    try {
      dc.close();
    } catch {
      // gone already
    }
    o.ended();
  };
  const reply = (r: FileReply) => {
    if (closed) return;
    try {
      dc.sendMessage(JSON.stringify(r));
    } catch {
      close();
    }
  };
  /** Answers with the error; anything more the device sends is ignored until it closes. */
  const fail = (err: unknown) => {
    phase = "done";
    upload = undefined;
    reply(fileError(err));
  };

  const start = async (text: string) => {
    const req = parseFileRequest(text);
    const deviceId = o.deviceId();
    if (!deviceId) throw new RpcError(401, "device_removed");
    if (req.op === "upload") {
      if (req.size > MAX_ATTACHMENT_BYTES) throw new RpcError(413, "Attachments are limited to 25 MB");
      // Before its bytes, as over HTTP: refused with the reason the device shows.
      const refused = o.files.refuses?.((req.mime || "").split(";")[0]!.trim(), req.size);
      if (refused) throw new RpcError(415, refused);
      upload = {
        name: req.name ?? "file",
        mime: (req.mime || "application/octet-stream").split(";")[0]!.trim(),
        size: req.size,
        parts: [],
        got: 0,
      };
      phase = "receiving";
      if (req.size === 0) await save(deviceId); // the store says it's empty, as over HTTP
      return;
    }
    await send(
      req.op === "attachment" ? o.files.attachment(req.id) : req.op === "library" ? o.files.library(req.id) : o.files.file(req.id),
    );
  };

  const save = async (deviceId: string) => {
    const u = upload!;
    phase = "done";
    upload = undefined;
    const attachment = await o.files.upload(deviceId, new Blob(u.parts as BlobPart[]), u.name, u.mime);
    reply({ ok: true, attachment });
  };

  const send = async (src: FileSource) => {
    const file = Bun.file(src.path);
    const size = file.size;
    phase = "done";
    reply({ ok: true, size, mime: src.mime, name: src.name });
    for (let at = 0; at < size && !closed;) {
      if (dc.bufferedAmount() > FILE_HIGH_WATER) {
        await new Promise<void>((resolve) => {
          drained = resolve;
          if (closed || dc.bufferedAmount() <= FILE_HIGH_WATER) resolve(); // drained before we waited
        });
        drained = undefined;
        continue;
      }
      const chunk = await file.slice(at, Math.min(at + FILE_CHUNK_BYTES, size)).bytes();
      if (!chunk.length) return close(); // the file shrank: the device sees a short transfer
      if (closed) return;
      dc.sendMessageBinary(chunk);
      at += chunk.length;
      touch();
    }
  };

  dc.setBufferedAmountLowThreshold(FILE_LOW_WATER);
  dc.onBufferedAmountLow(() => drained?.());
  dc.onClosed(() => close());
  dc.onMessage((m) => {
    if (closed) return;
    o.heard();
    touch();
    if (phase === "request") {
      phase = "done";
      if (typeof m !== "string" || m.length > MAX_REQUEST_BYTES) return fail(new RpcError(400, "Bad file request"));
      start(m).catch((err) => fail(err));
    } else if (phase === "receiving" && upload) {
      const bytes = bytesOf(m);
      upload.got += bytes.length;
      if (upload.got > upload.size) return fail(new RpcError(400, "The upload is bigger than it said"));
      upload.parts.push(bytes);
      if (upload.got === upload.size) {
        const deviceId = o.deviceId();
        if (!deviceId) return fail(new RpcError(401, "device_removed"));
        save(deviceId).catch((err) => fail(err));
      }
    }
  });
  touch();
  return { close };
}
