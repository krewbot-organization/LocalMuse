// The cloud move's cryptography (the cloud's PROTOCOL.md "Moving a Mac's assistant to the cloud"; its reference is
// localmuse-cloud shared/src/move-channel.ts and result-key.ts): the end-to-end channel through the gateway's
// splice, and the boxes (a secret result: the move's answers, the Mac's invite, the handoff's keys). Kept in step
// with the cloud by protocol/fixtures/cloud/move.json (the cloud's vectors/move.json, byte for byte).
//
// Channel: the Mac's `{v: 1, epk}`, the Machine's `{v: 1, key, salt}`; HKDF-SHA256(ECDH, salt, "krewbot-move:" +
// moveId, 64 bytes): the first 32 seal the Mac's records, the last 32 the Machine's. A record is AES-256-GCM, nonce
// 4 zero bytes then the sender's count (8 bytes big-endian), over a type byte and its payload.
import type { JWK } from "jose";
import { base64url } from "../relay/signed.ts";

export const HEAD = 1;
export const BODY = 2;
export const END = 3;
export const ACK = 4;
/** Body records a sender may have unacked, and how often the receiver acks. */
export const WINDOW = 64;
export const ACK_EVERY = 16;
/** The most payload one record carries. */
export const RECORD_MAX = 256 * 1024;

const ECDH = { name: "ECDH", namedCurve: "P-256" } as const;

export const fromBase64url = (s: string): Uint8Array => new Uint8Array(Buffer.from(s, "base64url"));
export const publicOf = (j: JWK): JWK => ({ kty: j.kty, crv: j.crv, x: j.x, y: j.y });

export interface Direction {
  key: CryptoKey;
  count: bigint;
}

export async function newEcdhKey(): Promise<{ privateKey: CryptoKey; publicJwk: JWK }> {
  const pair = (await crypto.subtle.generateKey(ECDH, true, ["deriveBits"])) as CryptoKeyPair;
  return { privateKey: pair.privateKey, publicJwk: publicOf((await crypto.subtle.exportKey("jwk", pair.publicKey)) as JWK) };
}

export function importEcdhPrivate(jwk: JWK): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d } as never, ECDH, false, ["deriveBits"]);
}

/** The ECDH secret between a private key and the other end's public JWK. */
export async function ecdh(privateKey: CryptoKey, theirs: JWK): Promise<Uint8Array> {
  if (theirs.kty !== "EC" || theirs.crv !== "P-256" || "d" in theirs) throw new Error("not a P-256 public key");
  const pub = await crypto.subtle.importKey("jwk", publicOf(theirs) as never, ECDH, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "ECDH", public: pub }, privateKey, 256));
}

/** Both directions' keys; `raw` for the vectors. */
export async function channelKeys(
  shared: Uint8Array,
  salt: Uint8Array,
  moveId: string,
): Promise<{ mac: Direction; machine: Direction; raw: Uint8Array }> {
  const ikm = await crypto.subtle.importKey("raw", shared as never, "HKDF", false, ["deriveBits"]);
  const raw = new Uint8Array(
    await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt: salt as never, info: new TextEncoder().encode(`krewbot-move:${moveId}`) },
      ikm,
      512,
    ),
  );
  const aes = (b: Uint8Array) => crypto.subtle.importKey("raw", b as never, "AES-GCM", false, ["encrypt", "decrypt"]);
  return { mac: { key: await aes(raw.slice(0, 32)), count: 0n }, machine: { key: await aes(raw.slice(32)), count: 0n }, raw };
}

function nonce(count: bigint): Uint8Array {
  const n = new Uint8Array(12);
  new DataView(n.buffer).setBigUint64(4, count);
  return n;
}

export async function seal(d: Direction, type: number, payload: Uint8Array): Promise<Uint8Array> {
  if (payload.length > RECORD_MAX) throw new Error("record too big");
  const plain = new Uint8Array(1 + payload.length);
  plain[0] = type;
  plain.set(payload, 1);
  return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce(d.count++) as never }, d.key, plain));
}

/** The next record of `d`; throws if it was altered, replayed or reordered. */
export async function open(d: Direction, record: Uint8Array): Promise<{ type: number; payload: Uint8Array }> {
  const plain = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce(d.count) as never }, d.key, record as never));
  d.count++;
  if (plain.length < 1) throw new Error("empty record");
  return { type: plain[0]!, payload: plain.slice(1) };
}

/** A secret result's box: `plain` for the holder of `to`'s private key, bound to `id` (the cloud's result-key.ts). */
export async function encryptResult(plain: string, to: JWK, id: string): Promise<string> {
  const their = await crypto.subtle.importKey("jwk", publicOf(to) as never, ECDH, false, []);
  const mine = (await crypto.subtle.generateKey(ECDH, true, ["deriveBits"])) as CryptoKeyPair;
  const key = await boxKey(mine.privateKey, their, id, ["encrypt"]);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(id) },
    key,
    new TextEncoder().encode(plain),
  );
  const epk = new Uint8Array((await crypto.subtle.exportKey("raw", mine.publicKey)) as ArrayBuffer);
  return `${base64url(epk)}.${base64url(iv)}.${base64url(new Uint8Array(ct))}`;
}

/** Opens a box for `id`; throws if it was altered or isn't this key's. */
export async function decryptResult(box: string, privateKey: CryptoKey, id: string): Promise<string> {
  const [epk, iv, ct] = box.split(".");
  if (!epk || !iv || !ct) throw new Error("not an encrypted result");
  const their = await crypto.subtle.importKey("raw", fromBase64url(epk) as never, ECDH, false, []);
  const key = await boxKey(privateKey, their, id, ["decrypt"]);
  const plain = await crypto.subtle.decrypt(
    { name: "AES-GCM", iv: fromBase64url(iv) as never, additionalData: new TextEncoder().encode(id) },
    key,
    fromBase64url(ct) as never,
  );
  return new TextDecoder().decode(plain);
}

async function boxKey(mine: CryptoKey, their: CryptoKey, id: string, usages: ("encrypt" | "decrypt")[]): Promise<CryptoKey> {
  const shared = await crypto.subtle.deriveBits({ name: "ECDH", public: their }, mine, 256);
  const ikm = await crypto.subtle.importKey("raw", shared, "HKDF", false, ["deriveKey"]);
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(0), info: new TextEncoder().encode(`krewbot-result:${id}`) },
    ikm,
    { name: "AES-GCM", length: 256 },
    false,
    usages,
  );
}
