// A simulated iPhone or Mac reaching an assistant through the relay (the relay's device
// connect"), doing what the apps will: proof + ticket or pass, ICE from the relay, the assistant's offer
// checked against the pinned key (lm-dtls), an answer bound to its own key, then hello → pass, then the
// app's RPC on the data channel, through the same client the tests use over WebSocket.
import { LocalMuseClient } from "../../src/client/client.ts";
import { FILE_CHANNEL, FILE_CHUNK_BYTES, FILE_HIGH_WATER, FILE_LOW_WATER } from "../../src/relay/files.ts";
import { dial, type Dc, type Pc } from "../../src/relay/dialer.ts";
import { generateIdentity, sign, type Identity } from "../../src/relay/signed.ts";
import type { Attachment } from "../../src/protocol/models.ts";

/** A file channel's answer (server/src/relay/files.ts): what came, or the HTTP route's error and status. */
export type FileResult<T> = ({ ok: true } & T) | { error: string; status: number };

export interface Connected {
  client: LocalMuseClient;
  pass: string;
  deviceId: string;
  /** A code pairing's grant of its account: "ok" or its refusal code; absent when none was asked. */
  grant?: string;
  /** Ends the session (the device closes its relay socket and the channel). */
  close(): void;
  /** Settles when the channel closes, from either side. */
  closed: Promise<void>;
  /** As the apps do through the relay: a file channel per upload (files.ts). */
  upload(data: Uint8Array, name: string, mime: string, size?: number): Promise<FileResult<{ attachment: Attachment }>>;
  /** A file channel per download: an attachment (`GET /attachments/<id>`) or a Library file (`GET /library/<id>`). */
  download(op: "attachment" | "library", id: string): Promise<FileResult<{ size: number; mime: string; name: string; data: Uint8Array }>>;
  /** Opens a data channel with this label, resolved once open (or rejected when it's closed first). */
  openChannel(label: string): Promise<Dc>;
}

/** Opens a channel on the session's peer connection and waits for it to open (it's closed if refused). */
function openChannel(pc: Pc, label: string): Promise<Dc> {
  const dc = pc.createDataChannel(label);
  return new Promise((resolve, reject) => {
    dc.onOpen(() => resolve(dc));
    dc.onClosed(() => reject(new Error("file channel closed")));
    dc.onError((e) => reject(new Error(e)));
  });
}

/**
 * One transfer on its own channel: the request, then the upload's bytes (backpressured like the apps) or the
 * download's, until the answer (and the bytes it announced) are in; then the channel is closed.
 */
async function transfer(
  pc: Pc,
  request: object,
  body?: Uint8Array,
): Promise<FileResult<{ attachment?: Attachment; size?: number; mime?: string; name?: string; data?: Uint8Array }>> {
  const dc = await openChannel(pc, FILE_CHANNEL);
  try {
    return await new Promise((resolve, reject) => {
      let head: Record<string, unknown> | undefined;
      const parts: Buffer[] = [];
      let got = 0;
      dc.onClosed(() => reject(new Error("file channel closed before the transfer was done")));
      dc.onMessage((m: string | Buffer | ArrayBuffer) => {
        if (!head) {
          head = JSON.parse(String(m)) as Record<string, unknown>;
          if (head.error !== undefined || head.attachment !== undefined) return resolve(head as never);
          if (head.size === 0) resolve({ ...head, data: new Uint8Array() } as never);
          return;
        }
        const b = typeof m === "string" ? Buffer.from(m) : Buffer.from(m as ArrayBuffer);
        parts.push(b);
        got += b.length;
        if (got >= Number(head.size)) resolve({ ...head, data: new Uint8Array(Buffer.concat(parts)) } as never);
      });
      dc.setBufferedAmountLowThreshold(FILE_LOW_WATER);
      let drained: (() => void) | undefined;
      dc.onBufferedAmountLow(() => drained?.());
      dc.sendMessage(JSON.stringify(request));
      if (!body) return;
      void (async () => {
        for (let at = 0; at < body.length; at += FILE_CHUNK_BYTES) {
          while (dc.bufferedAmount() > FILE_HIGH_WATER)
            await new Promise<void>((r) => {
              drained = r;
              if (dc.bufferedAmount() <= FILE_HIGH_WATER) r();
            });
          if (!dc.isOpen() || head) return; // answered early (an error): nothing more to send
          dc.sendMessageBinary(body.subarray(at, at + FILE_CHUNK_BYTES));
        }
      })().catch(reject);
    });
  } finally {
    dc.close();
  }
}

export class RelayDevice {
  private constructor(readonly identity: Identity) {}

  static async create(): Promise<RelayDevice> {
    return new RelayDevice(await generateIdentity());
  }

  get did() {
    return this.identity.id;
  }

  /**
   * Connects to `aid` through the relay at `relayUrl` with a ticket (from a QR code) or a pass. Rejects with
   * the relay's or assistant's error code.
   */
  async connect(
    relayUrl: string,
    aid: string,
    /**
     * A pass, a QR's ticket and secret, or a join (lm-join) with Apple's or Google's token and the approval chain (a secret or
     * token goes only into the hello, never to the relay).
     */
    credential:
      { ticket: string; secret?: string } | { pass: string } | { join: string; apple?: string; idToken?: string; chain?: string[] },
    hello: { name: string; platform: "iphone" | "mac"; grant?: { apple?: string; idToken?: string; chain?: string[] } } = {
      name: "Test iPhone",
      platform: "iphone",
    },
    /** Tests only: sign the answer's DTLS fingerprint with this key instead (a man in the middle). */
    dtlsKey: Identity = this.identity,
  ): Promise<Connected> {
    const secret = "ticket" in credential ? credential.secret : undefined;
    const relayCredential =
      "pass" in credential ? { pass: credential.pass } : "join" in credential ? { join: credential.join } : { ticket: credential.ticket };
    const join =
      "join" in credential ? { join: { apple: credential.apple, idToken: credential.idToken, chain: credential.chain ?? [] } } : {};
    const d = await dial({
      relayUrl,
      aid,
      identity: this.identity,
      credential: relayCredential,
      hello: { ...hello, ...(secret ? { secret } : {}), ...join },
      dtlsKey,
    });
    const pc = d.pc;
    const client = LocalMuseClient.over(d.socket as unknown as WebSocket, { checkContract: true });
    return {
      client,
      pass: d.reply.pass,
      grant: d.reply.grant as string | undefined,
      deviceId: String(d.reply.deviceId),
      closed: d.closed,
      upload: (data, name, mime, size = data.length) => transfer(pc, { op: "upload", name, mime, size }, data) as never,
      download: (op, id) => transfer(pc, { op, id }) as never,
      openChannel: (label) => openChannel(pc, label),
      close: d.close,
    };
  }
}

/**
 * A device's proof that it holds its relay key, as the apps send it: with `POST /pair` (nonce "pair:" +
 * sha256hex(code)) or `relay.enroll` (nonce "enroll:" + its device id).
 */
export async function keyProof(identity: Identity, aid: string, nonce: string, iat = Math.floor(Date.now() / 1000)): Promise<string> {
  return sign("lm-proof", { did: identity.id, aid, nonce, iat }, identity);
}

/** The nonce of a pairing proof for this code. */
export async function pairNonce(code: string): Promise<string> {
  const hash = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(code))).toString("hex");
  return `pair:${hash}`;
}
