// The cloud move's channel (the cloud's PROTOCOL.md "The splice", "The transfer channel"): the Mac and the target
// Machine each dial the gateway's splice by move ID, and talk end to end over it, encrypted to the target's transfer
// key (crypto.ts), so the gateway sees ciphertext only. Over it the Mac makes the transfer receiver's HTTP requests
// one at a time: a head, body records, an end; the answer the same way. A body's receiver acks every ACK_EVERY
// records with the count it has read (8 bytes big-endian); a sender keeps at most WINDOW past the last ack.
import type { JWK } from "jose";
import { keyId } from "../relay/signed.ts";
import {
  ACK,
  ACK_EVERY,
  BODY,
  END,
  HEAD,
  RECORD_MAX,
  WINDOW,
  channelKeys,
  ecdh,
  fromBase64url,
  importEcdhPrivate,
  newEcdhKey,
  open,
  publicOf,
  seal,
  type Direction,
} from "./crypto.ts";
import { base64url } from "../relay/signed.ts";

/** How long the other end may take to come and answer the handshake (the gateway waits 60 s for it). */
const HANDSHAKE_MS = 75_000;

export interface Head {
  [k: string]: unknown;
}
export type Body = Uint8Array | Blob | ReadableStream<Uint8Array> | undefined;

/** The splice's URL for one side: the gateway's https or http base, as a WebSocket URL. */
export function spliceUrl(gateway: string, moveId: string, side: "mac" | "machine"): string {
  const u = new URL(`/v1/move/${moveId}/splice?side=${side}`, gateway);
  u.protocol = u.protocol === "https:" ? "wss:" : u.protocol === "http:" ? "ws:" : u.protocol;
  return u.toString();
}

export class Channel {
  private readonly raw: (Uint8Array | string)[] = [];
  private readonly ready: { type: number; payload: Uint8Array }[] = [];
  private waiter?: () => void;
  private chain: Promise<void> = Promise.resolve();
  private closedWith?: Error;
  /** Body records sent, and how many of them the other end said it read. */
  private sentBodies = 0n;
  private acked = 0n;
  private ackWaiter?: () => void;
  private received = 0n;

  private constructor(
    private readonly ws: WebSocket,
    private send_: Direction,
    private recv: Direction,
  ) {
    ws.onmessage = (e) => this.take(typeof e.data === "string" ? e.data : new Uint8Array(e.data as ArrayBuffer));
    ws.onclose = () => this.fail(new Error("the move's connection closed"));
    ws.onerror = () => this.fail(new Error("the move's connection failed"));
  }

  /** The Mac's end: its fresh key, the Machine's answer checked against the ticket's fingerprint. */
  static async mac(url: string, o: { moveId: string; fingerprint: string }): Promise<Channel> {
    const ws = await dial(url);
    const mine = await newEcdhKey();
    ws.send(JSON.stringify({ v: 1, epk: mine.publicJwk }));
    const reply = JSON.parse(await firstText(ws)) as { v?: number; key?: JWK; salt?: string };
    if (reply.v !== 1 || !reply.key || typeof reply.salt !== "string" || (await keyId(publicOf(reply.key))) !== o.fingerprint) {
      ws.close();
      throw new Error("The cloud's end of the move isn't the one the ticket names");
    }
    const k = await channelKeys(await ecdh(mine.privateKey, reply.key), fromBase64url(reply.salt), o.moveId);
    return new Channel(ws, k.mac, k.machine);
  }

  /** The Machine's end: the Mac's key, answered with the transfer key and a fresh salt. */
  static async machine(url: string, o: { moveId: string; transferKey: JWK }): Promise<Channel> {
    const ws = await dial(url);
    const hello = JSON.parse(await firstText(ws)) as { v?: number; epk?: JWK };
    if (hello.v !== 1 || !hello.epk) {
      ws.close();
      throw new Error("not a move's hello");
    }
    const salt = crypto.getRandomValues(new Uint8Array(32));
    const k = await channelKeys(await ecdh(await importEcdhPrivate(o.transferKey), hello.epk), salt, o.moveId);
    ws.send(JSON.stringify({ v: 1, key: publicOf(o.transferKey), salt: base64url(salt) }));
    return new Channel(ws, k.machine, k.mac);
  }

  close(): void {
    this.ws.close();
  }

  get closed(): boolean {
    return this.closedWith !== undefined;
  }

  /** One message: its head, then its body in records (waiting for acks past the window), then its end. */
  async send(head: Head, body?: Body): Promise<void> {
    await this.record(HEAD, new TextEncoder().encode(JSON.stringify(head)));
    if (body instanceof Blob || body instanceof ReadableStream) {
      const reader = (body instanceof Blob ? body.stream() : body).getReader();
      let pending: Uint8Array = new Uint8Array(0);
      for (;;) {
        const { done, value } = await reader.read();
        if (value) pending = concat(pending, value);
        while (pending.length >= RECORD_MAX || (done && pending.length)) {
          await this.bodyRecord(pending.slice(0, RECORD_MAX));
          pending = pending.slice(RECORD_MAX);
        }
        if (done) break;
      }
    } else if (body) for (let i = 0; i < body.length; i += RECORD_MAX) await this.bodyRecord(body.slice(i, i + RECORD_MAX));
    await this.record(END, new Uint8Array(0));
  }

  /** The next message: its head, and its body as a stream (read it to the end before the next one). */
  async next(): Promise<{ head: Head; body: ReadableStream<Uint8Array> }> {
    const first = await this.nextRecord();
    if (first.type !== HEAD) throw this.broken("expected a head");
    const head = JSON.parse(new TextDecoder().decode(first.payload)) as Head;
    const body = new ReadableStream<Uint8Array>({
      pull: async (c) => {
        const r = await this.nextRecord();
        if (r.type === END) return c.close();
        if (r.type !== BODY) throw this.broken("expected a body");
        if (++this.received % BigInt(ACK_EVERY) === 0n) await this.record(ACK, count(this.received));
        c.enqueue(r.payload);
      },
    });
    return { head, body };
  }

  /** The next message, its body read whole (answers are small). */
  async nextWhole(): Promise<{ head: Head; body: Uint8Array }> {
    const { head, body } = await this.next();
    return { head, body: new Uint8Array(await new Response(body).arrayBuffer()) };
  }

  private async bodyRecord(payload: Uint8Array): Promise<void> {
    while (this.sentBodies - this.acked >= BigInt(WINDOW)) {
      if (this.closedWith) throw this.closedWith;
      await new Promise<void>((r) => (this.ackWaiter = r));
    }
    this.sentBodies++;
    await this.record(BODY, payload);
  }

  private async record(type: number, payload: Uint8Array): Promise<void> {
    if (this.closedWith) throw this.closedWith;
    this.ws.send((await seal(this.send_, type, payload)) as Uint8Array<ArrayBuffer>);
  }

  /** Each message opened in arrival order; acks counted at once, the rest queued for `next`. */
  private take(data: Uint8Array | string) {
    this.raw.push(data);
    this.chain = this.chain.then(async () => {
      const d = this.raw.shift()!;
      if (this.closedWith) return;
      if (typeof d === "string") return this.fail(this.broken("a text message inside the channel"));
      try {
        const r = await open(this.recv, d);
        if (r.type === ACK) {
          if (r.payload.length === 8) this.acked = new DataView(r.payload.buffer, r.payload.byteOffset).getBigUint64(0);
          this.ackWaiter?.();
          return;
        }
        this.ready.push(r);
        this.waiter?.();
      } catch {
        this.fail(this.broken("a record that doesn't open"));
      }
    });
  }

  private async nextRecord(): Promise<{ type: number; payload: Uint8Array }> {
    while (!this.ready.length) {
      if (this.closedWith) throw this.closedWith;
      await new Promise<void>((r) => (this.waiter = r));
    }
    return this.ready.shift()!;
  }

  private broken(why: string): Error {
    const e = new Error(`The move's connection broke: ${why}`);
    this.fail(e);
    return e;
  }

  private fail(e: Error) {
    if (this.closedWith) return;
    this.closedWith = e;
    try {
      this.ws.close();
    } catch {
      // closed already
    }
    this.waiter?.();
    this.ackWaiter?.();
  }
}

function dial(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    const t = setTimeout(() => {
      ws.close();
      reject(new Error("The cloud didn't answer"));
    }, 30_000);
    ws.onopen = () => {
      clearTimeout(t);
      resolve(ws);
    };
    ws.onerror = () => {
      clearTimeout(t);
      reject(new Error("The cloud didn't take the move's connection"));
    };
  });
}

/** The handshake's first message from the other end (it may come a while after the connection). */
function firstText(ws: WebSocket): Promise<string> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => {
      ws.close();
      reject(new Error("The other end of the move didn't come"));
    }, HANDSHAKE_MS);
    ws.onmessage = (e) => {
      clearTimeout(t);
      if (typeof e.data === "string") resolve(e.data);
      else reject(new Error("not a handshake"));
    };
    ws.onclose = () => {
      clearTimeout(t);
      reject(new Error("The other end of the move didn't come"));
    };
  });
}

/** An ack's payload: the body records read so far, 8 bytes big-endian. */
function count(n: bigint): Uint8Array {
  const b = new Uint8Array(8);
  new DataView(b.buffer).setBigUint64(0, n);
  return b;
}

function concat(a: Uint8Array, b: Uint8Array): Uint8Array {
  const out = new Uint8Array(a.length + b.length);
  out.set(a);
  out.set(b, a.length);
  return out;
}
