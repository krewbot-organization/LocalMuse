// Signed objects of the relay protocol (the relay's protocol): compact JWS, ES256
// only, `typ` names the kind. An ID is the base64url SHA-256 of the key's SPKI, so a verifier holding only an ID
// can check a key carried in the header. Kept in step with the relay by protocol/fixtures/relay/signed.json.
import { CompactSign, compactVerify, decodeProtectedHeader, type JWK } from "jose";

export type Kind =
  | "lm-ticket"
  | "lm-pass"
  | "lm-proof"
  | "lm-hello"
  | "lm-dtls"
  | "lm-devices"
  | "lm-idle"
  | "lm-goodbye"
  | "lm-heartbeat"
  | "lm-browser-start"
  | "lm-browser-idle"
  | "lm-pushgrant"
  | "lm-forget"
  | "lm-register"
  | "lm-gwregister"
  | "lm-attest"
  | "lm-alert"
  | "lm-trace"
  | "lm-usage"
  | "lm-move"
  | "lm-move-ticket"
  | "lm-move-handoff"
  // The KrewBot account (the cloud's protocol): a device's join, an approval, a log entry, an
  // assistant added to an account, its log read, and a guest it recorded (audit 31: guests/add).
  | "lm-join"
  | "lm-approve"
  | "lm-acctlog"
  | "lm-acctadd"
  | "lm-logread"
  | "lm-guest";

export type ErrorCode = "bad_signature" | "wrong_kind" | "wrong_key" | "expired" | "bad_claims";

export class SignedError extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string = code,
  ) {
    super(message);
  }
}

/** A P-256 key pair and its ID. The private key may be non-extractable (the Secure Enclave's never is). */
export interface Identity {
  id: string;
  publicJwk: JWK;
  privateKey: CryptoKey;
}

export type Claims = Record<string, unknown> & { iat?: number; exp?: number };

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;
/** How far in the future an iat may be (clock skew). */
const SKEW_SECONDS = 60;
const MAX_JWS_LENGTH = 8192;

export async function generateIdentity(): Promise<Identity> {
  const pair = (await crypto.subtle.generateKey(P256, true, ["sign", "verify"])) as CryptoKeyPair;
  const publicJwk = publicPart((await crypto.subtle.exportKey("jwk", pair.publicKey)) as JWK);
  return { id: await keyId(publicJwk), publicJwk, privateKey: pair.privateKey };
}

/** The ID of a public key: base64url(SHA-256(SPKI)). */
export async function keyId(publicJwk: JWK): Promise<string> {
  const key = await crypto.subtle.importKey("jwk", publicPart(publicJwk) as never, P256, true, ["verify"]);
  const spki = (await crypto.subtle.exportKey("spki", key)) as ArrayBuffer;
  return base64url(new Uint8Array(await crypto.subtle.digest("SHA-256", spki)));
}

export async function sign(kind: Kind, claims: Claims, signer: Pick<Identity, "publicJwk" | "privateKey">): Promise<string> {
  return new CompactSign(new TextEncoder().encode(JSON.stringify(claims)))
    .setProtectedHeader({ alg: "ES256", typ: kind, jwk: publicPart(signer.publicJwk) })
    .sign(signer.privateKey);
}

export interface VerifyOptions {
  /** Now, in seconds. */
  now: number;
  /** The ID the signing key must have. */
  id?: string;
  /** Verify with this key rather than the one in the header. */
  key?: JWK;
  /** Refuse an object whose iat is older than this. */
  maxAgeSeconds?: number;
  /** Still accept an object that expired at most this long ago (a pass within its grace, gate.ts). Default 0. */
  expiredGraceSeconds?: number;
}

export interface Verified {
  claims: Claims;
  /** The ID of the key that signed it. */
  keyId: string;
  publicJwk: JWK;
}

export async function verify(kind: Kind, jws: string, opts: VerifyOptions): Promise<Verified> {
  if (typeof jws !== "string" || jws.length > MAX_JWS_LENGTH || jws.split(".").length !== 3)
    throw new SignedError("bad_signature", "not a compact JWS");
  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(jws);
  } catch {
    throw new SignedError("bad_signature", "unreadable header");
  }
  if (header.alg !== "ES256") throw new SignedError("bad_signature", "only ES256");
  if (header.typ !== kind) throw new SignedError("wrong_kind", `expected ${kind}`);
  const jwk = opts.key ?? (header.jwk as JWK | undefined);
  if (!jwk || jwk.kty !== "EC" || jwk.crv !== "P-256" || "d" in jwk) throw new SignedError("bad_signature", "no usable P-256 public key");
  let id: string;
  try {
    id = await keyId(jwk);
  } catch {
    throw new SignedError("bad_signature", "bad key");
  }
  if (opts.id !== undefined && id !== opts.id) throw new SignedError("wrong_key");

  let payload: Uint8Array;
  try {
    const key = await crypto.subtle.importKey("jwk", publicPart(jwk) as never, P256, false, ["verify"]);
    ({ payload } = await compactVerify(jws, key, { algorithms: ["ES256"] }));
  } catch {
    throw new SignedError("bad_signature");
  }
  let claims: Claims;
  try {
    claims = JSON.parse(new TextDecoder().decode(payload)) as Claims;
  } catch {
    throw new SignedError("bad_claims", "payload isn't JSON");
  }
  if (claims === null || typeof claims !== "object" || Array.isArray(claims))
    throw new SignedError("bad_claims", "payload isn't an object");
  const { iat, exp } = claims;
  if (iat !== undefined && (typeof iat !== "number" || iat > opts.now + SKEW_SECONDS)) throw new SignedError("bad_claims", "iat");
  if (exp !== undefined && (typeof exp !== "number" || exp <= opts.now - (opts.expiredGraceSeconds ?? 0))) throw new SignedError("expired");
  if (opts.maxAgeSeconds !== undefined && (typeof iat !== "number" || iat < opts.now - opts.maxAgeSeconds))
    throw new SignedError("expired", "too old");
  return { claims, keyId: id, publicJwk: publicPart(jwk) };
}

function publicPart(jwk: JWK): JWK {
  return { kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y };
}

export function base64url(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
