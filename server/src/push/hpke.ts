// HPKE (RFC 9180) base mode for pushes through the relay (localmuse-relay PROTOCOL.md "Push"): suite
// DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-128-GCM (the suite of the RFC's test vectors A.1). WebCrypto
// only (X25519, HMAC, AES-GCM), no dependency. Checked against RFC 9180 A.1.1 and the shared fixture
// protocol/fixtures/push/hpke.json, which the apps open with CryptoKit's HPKE.
const KEM_ID = 0x0020;
const KDF_ID = 0x0001;
const AEAD_ID = 0x0001;
const NK = 16;
const NN = 12;
const NH = 32;
const NSECRET = 32;

/** What every push is sealed with (`info`); `aad` is empty. */
export const PUSH_INFO = "localmuse push v1";

/** Bytes on a plain ArrayBuffer, as WebCrypto wants. */
type Bytes = Uint8Array<ArrayBuffer>;

const te = new TextEncoder();
const i2osp = (n: number, len: number) => {
  const out = new Uint8Array(len);
  for (let i = len - 1, v = n; i >= 0; i--, v = Math.floor(v / 256)) out[i] = v & 0xff;
  return out;
};
const concat = (...parts: Bytes[]) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};
const KEM_SUITE = concat(te.encode("KEM"), i2osp(KEM_ID, 2));
const HPKE_SUITE = concat(te.encode("HPKE"), i2osp(KEM_ID, 2), i2osp(KDF_ID, 2), i2osp(AEAD_ID, 2));
const V1 = te.encode("HPKE-v1");

async function hmac(key: Bytes, data: Bytes): Promise<Bytes> {
  // An empty salt is HashLen zeros (RFC 5869): the same HMAC key once padded, and WebCrypto refuses empty keys.
  const k = await crypto.subtle.importKey("raw", key.length ? key : new Uint8Array(NH), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}

async function expand(prk: Bytes, info: Bytes, length: number): Promise<Bytes> {
  const out: Bytes[] = [];
  let t: Bytes = new Uint8Array(0);
  for (let i = 1, have = 0; have < length; i++) {
    t = await hmac(prk, concat(t, info, new Uint8Array([i])));
    out.push(t);
    have += t.length;
  }
  return concat(...out).slice(0, length);
}

const labeledExtract = (suite: Bytes, salt: Bytes, label: string, ikm: Bytes) => hmac(salt, concat(V1, suite, te.encode(label), ikm));
const labeledExpand = (suite: Bytes, prk: Bytes, label: string, info: Bytes, length: number) =>
  expand(prk, concat(i2osp(length, 2), V1, suite, te.encode(label), info), length);

/** An X25519 private key from its 32 raw bytes (PKCS#8 wraps them; WebCrypto has no raw private import). */
async function importPrivate(sk: Bytes): Promise<CryptoKey> {
  const pkcs8 = concat(
    new Uint8Array([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]),
    sk,
  );
  return crypto.subtle.importKey("pkcs8", pkcs8, { name: "X25519" }, true, ["deriveBits"]);
}

async function publicOf(sk: CryptoKey): Promise<Bytes> {
  const jwk = await crypto.subtle.exportKey("jwk", sk);
  return new Uint8Array(Buffer.from(jwk.x!, "base64url"));
}

async function dh(sk: CryptoKey, pk: Bytes): Promise<Bytes> {
  const pub = await crypto.subtle.importKey("raw", pk, { name: "X25519" }, false, []);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: pub }, sk, 256));
}

async function sharedSecret(dhOut: Bytes, enc: Bytes, pkR: Bytes): Promise<Bytes> {
  const prk = await labeledExtract(KEM_SUITE, new Uint8Array(0), "eae_prk", dhOut);
  return labeledExpand(KEM_SUITE, prk, "shared_secret", concat(enc, pkR), NSECRET);
}

/** An HPKE context, base mode: seals (or opens) messages in sequence. */
export class Context {
  private seq = 0;
  private aes?: CryptoKey;

  constructor(
    readonly sharedSecret: Bytes,
    readonly key: Bytes,
    readonly baseNonce: Bytes,
  ) {}

  private async next(): Promise<{ key: CryptoKey; iv: Bytes }> {
    this.aes ??= await crypto.subtle.importKey("raw", this.key, "AES-GCM", false, ["encrypt", "decrypt"]);
    const iv = this.baseNonce.slice();
    const s = i2osp(this.seq++, NN);
    for (let i = 0; i < NN; i++) iv[i]! ^= s[i]!;
    return { key: this.aes, iv };
  }

  async seal(aad: Bytes, pt: Bytes): Promise<Bytes> {
    const { key, iv } = await this.next();
    return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, key, pt));
  }

  async open(aad: Bytes, ct: Bytes): Promise<Bytes> {
    const { key, iv } = await this.next();
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, key, ct));
  }
}

async function keySchedule(shared: Bytes, info: Bytes): Promise<Context> {
  const empty = new Uint8Array(0);
  const pskIdHash = await labeledExtract(HPKE_SUITE, empty, "psk_id_hash", empty);
  const infoHash = await labeledExtract(HPKE_SUITE, empty, "info_hash", info);
  const context = concat(new Uint8Array([0]), pskIdHash, infoHash);
  const secret = await labeledExtract(HPKE_SUITE, shared, "secret", empty);
  return new Context(
    shared,
    await labeledExpand(HPKE_SUITE, secret, "key", context, NK),
    await labeledExpand(HPKE_SUITE, secret, "base_nonce", context, NN),
  );
}

/**
 * The sender's side: a context for recipient key `pkR` (32 raw bytes) and its `enc`. `ephemeral` (32 raw
 * bytes) is for test vectors only; otherwise a fresh key pair is made.
 */
export async function setupBaseS(pkR: Bytes, info: Bytes, ephemeral?: Bytes): Promise<{ enc: Bytes; context: Context }> {
  const skE = ephemeral
    ? await importPrivate(ephemeral)
    : ((await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair).privateKey;
  const enc = await publicOf(skE);
  const shared = await sharedSecret(await dh(skE, pkR), enc, pkR);
  return { enc, context: await keySchedule(shared, info) };
}

/** The recipient's side: a context from `enc` and its private key `skR` (32 raw bytes). */
export async function setupBaseR(enc: Bytes, skR: Bytes, info: Bytes): Promise<Context> {
  const sk = await importPrivate(skR);
  const shared = await sharedSecret(await dh(sk, enc), enc, await publicOf(sk));
  return keySchedule(shared, info);
}

/**
 * A push sealed to a device's `pushKey` (base64url, 32 bytes): base64url(enc ‖ ciphertext) of `payload`, info
 * PUSH_INFO, no aad (PROTOCOL.md "Push"). A string is sealed as its UTF-8 bytes (an alert is an lm-alert JWS,
 * relay-push.ts); an object as its JSON.
 */
export async function sealPush(pushKey: string, payload: object | string, ephemeral?: Bytes): Promise<string> {
  const pkR = new Uint8Array(Buffer.from(pushKey, "base64url"));
  if (pkR.length !== 32) throw new Error("a push key is 32 bytes");
  const { enc, context } = await setupBaseS(pkR, te.encode(PUSH_INFO), ephemeral);
  const ct = await context.seal(new Uint8Array(0), te.encode(typeof payload === "string" ? payload : JSON.stringify(payload)));
  return Buffer.from(concat(enc, ct)).toString("base64url");
}

/** Opens a sealed push with the device's private push key (32 raw bytes) to its text: what the app's extension does. */
export async function openPushText(skR: Bytes, sealed: string): Promise<string> {
  const bytes = new Uint8Array(Buffer.from(sealed, "base64url"));
  const context = await setupBaseR(bytes.slice(0, 32), skR, te.encode(PUSH_INFO));
  return new TextDecoder().decode(await context.open(new Uint8Array(0), bytes.slice(32)));
}

/** Opens a sealed push whose payload is JSON. */
export async function openPush(skR: Bytes, sealed: string): Promise<unknown> {
  return JSON.parse(await openPushText(skR, sealed));
}

/** A fresh push key pair: the 32-byte private key and the public key as base64url (tests; the app makes its own). */
export async function generatePushKey(): Promise<{ privateKey: Bytes; pushKey: string }> {
  const pair = (await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"])) as CryptoKeyPair;
  const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
  return { privateKey: new Uint8Array(Buffer.from(jwk.d!, "base64url")), pushKey: jwk.x! };
}
