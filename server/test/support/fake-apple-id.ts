// A stand-in for Sign in with Apple (the cloud's apple-sign-in-spec.md §11, D102): a local RSA key in place of
// Apple's, served as a JWKS, that signs identity tokens and server-to-server notifications as Apple does.
import { exportJWK, generateKeyPair, SignJWT, type JWK } from "jose";
import { APPLE_AUDIENCES, APPLE_ISSUER } from "../../src/account/apple.ts";

export async function fakeAppleId() {
  const keys: Array<{ kid: string; privateKey: CryptoKey; jwk: JWK }> = [];
  const addKey = async (kid: string) => {
    const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
    keys.push({ kid, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg: "RS256", use: "sig" } });
  };
  await addKey("k1");
  const now = () => Math.floor(Date.now() / 1000);
  const apple = {
    /** How often the keys were fetched. */
    fetched: 0,
    /** Serves Apple's keys (as https://appleid.apple.com/auth/keys). */
    fetch: (async () => {
      apple.fetched++;
      return Response.json({ keys: keys.map((k) => k.jwk) });
    }) as unknown as typeof fetch,
    /** Apple rotates: a new key signs from now on (the old one stays listed unless `drop`). */
    rotate: async (kid: string, drop = false) => {
      if (drop) keys.splice(0);
      await addKey(kid);
    },
    /** An identity token for Apple user `sub`, with this nonce (none: `nonce: undefined`); `email`, `is_private_email` as Apple gives them. */
    token: (o: {
      sub: string;
      nonce?: string;
      aud?: string;
      iat?: number;
      exp?: number;
      kid?: string;
      signWith?: string;
      email?: string;
      is_private_email?: string | boolean;
    }) => {
      const key = keys.find((k) => k.kid === (o.signWith ?? o.kid ?? keys.at(-1)!.kid)) ?? keys.at(-1)!;
      const iat = o.iat ?? now();
      return new SignJWT({
        ...(o.nonce !== undefined ? { nonce: o.nonce } : {}),
        email: o.email ?? "lee@privaterelay.appleid.com",
        ...(o.is_private_email !== undefined ? { is_private_email: o.is_private_email } : {}),
      })
        .setProtectedHeader({ alg: "RS256", kid: o.kid ?? key.kid })
        .setIssuer(APPLE_ISSUER)
        .setAudience(o.aud ?? APPLE_AUDIENCES[0]!)
        .setSubject(o.sub)
        .setIssuedAt(iat)
        .setExpirationTime(o.exp ?? iat + 600)
        .sign(key.privateKey);
    },
    /** Apple's server-to-server notification (consent-revoked, account-delete). */
    notification: (o: { sub: string; type: string; at: number }) =>
      new SignJWT({ events: JSON.stringify({ type: o.type, sub: o.sub, event_time: o.at * 1000 }) })
        .setProtectedHeader({ alg: "RS256", kid: keys.at(-1)!.kid })
        .setIssuer(APPLE_ISSUER)
        .setAudience(APPLE_AUDIENCES[0]!)
        .setIssuedAt(o.at)
        .setJti(crypto.randomUUID())
        .sign(keys.at(-1)!.privateKey),
  };
  return apple;
}
