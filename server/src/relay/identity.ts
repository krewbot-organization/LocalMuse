// The assistant's identity for the relay (localmuse-relay PROTOCOL.md "Keys and IDs"): one P-256 key, made on
// first start and kept in the secret store, so it moves with a live migration (every secret does) and devices
// that pinned it keep working. Its ID is the aid. A hosted assistant gets its key from the gateway as a file
// (design R24); that one wins, and is kept in the secrets too so it moves with a migration.
import { existsSync, readFileSync } from "node:fs";
import type { JWK } from "jose";
import type { SecretStore } from "../secrets/secret-store.ts";
import { generateIdentity, keyId, type Identity } from "./signed.ts";

/** The secret holding the private key, as a JWK. */
export const IDENTITY_SECRET = "relay-identity";

const P256 = { name: "ECDSA", namedCurve: "P-256" } as const;

/** Where a gateway delivers a hosted assistant's key (R24). */
export const IDENTITY_FILE = "/run/secrets/krewbot_identity";

/**
 * The assistant's identity: the gateway's file if there is one, else the stored one, else a new one stored
 * now. The private key can't be exported again.
 */
export async function loadIdentity(secrets: SecretStore, file = IDENTITY_FILE): Promise<Identity> {
  const stored = await secrets.get(IDENTITY_SECRET);
  if (existsSync(file)) {
    const given = readFileSync(file, "utf8").trim();
    const identity = await fromPrivateJwk(JSON.parse(given) as JWK);
    if (!stored || (JSON.parse(stored) as JWK).d !== (JSON.parse(given) as JWK).d) await secrets.set(IDENTITY_SECRET, given);
    return identity;
  }
  if (stored) return fromPrivateJwk(JSON.parse(stored) as JWK);
  const fresh = await generateIdentity();
  const privateJwk = (await crypto.subtle.exportKey("jwk", fresh.privateKey)) as JWK;
  await secrets.set(IDENTITY_SECRET, JSON.stringify(privateJwk));
  return fromPrivateJwk(privateJwk);
}

export async function fromPrivateJwk(jwk: JWK): Promise<Identity> {
  if (jwk.kty !== "EC" || jwk.crv !== "P-256" || !jwk.d) throw new Error("The relay identity isn't a P-256 private key");
  const publicJwk: JWK = { kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y };
  const privateKey = await crypto.subtle.importKey("jwk", jwk as never, P256, false, ["sign"]);
  return { id: await keyId(publicJwk), publicJwk, privateKey };
}
