// A stand-in for Sign in with Google (the Android app; the cloud's account protocol): a local RSA key in place of
// Google's, served as a JWKS, that signs ID tokens as Google does (an hour's `exp`, `azp`, `email_verified`).
import { exportJWK, generateKeyPair, SignJWT } from "jose";

export const GOOGLE_WEB_CLIENT = "test-web.apps.googleusercontent.com";
export const GOOGLE_ANDROID_CLIENT = "test-android.apps.googleusercontent.com";

export async function fakeGoogleId() {
  const { publicKey, privateKey } = await generateKeyPair("RS256", { extractable: true });
  const jwk = { ...(await exportJWK(publicKey)), kid: "g1", alg: "RS256", use: "sig" };
  const google = {
    /** How often the keys were fetched. */
    fetched: 0,
    /** Serves Google's keys (as https://www.googleapis.com/oauth2/v3/certs). */
    fetch: (async () => {
      google.fetched++;
      return Response.json({ keys: [jwk] });
    }) as unknown as typeof fetch,
    /** An ID token for Google user `sub`, with this nonce; `claims` replaces any claim (undefined: leaves it out). */
    token: (o: { sub: string; nonce: string; iat?: number; claims?: Record<string, unknown> }) => {
      const iat = o.iat ?? Math.floor(Date.now() / 1000);
      return new SignJWT({
        iss: "https://accounts.google.com",
        aud: GOOGLE_WEB_CLIENT,
        azp: GOOGLE_ANDROID_CLIENT,
        sub: o.sub,
        nonce: o.nonce,
        email: "sam@example.com",
        email_verified: true,
        iat,
        exp: iat + 3600,
        ...o.claims,
      })
        .setProtectedHeader({ alg: "RS256", kid: jwk.kid })
        .sign(privateKey);
    },
  };
  return google;
}
