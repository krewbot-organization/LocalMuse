// Identity tokens (the cloud's protocol): an RS256 JWT Apple (the iPhone and Mac apps) or Google (the Android app)
// signs when a device signs in. The device asks with a nonce bound to its own key, so the token says "this Apple ID
// (or Google Account) approves this key". Checked here with that provider's keys, which this server fetches itself
// (never from the gateway or the accounts service), against our own apps' client IDs, fresh, for the key on the
// channel, and once each. An Apple account and a Google one are separate, whatever email they share.
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify, type JSONWebKeySet, type JWK, type JWTPayload } from "jose";
import { logger } from "../core/log.ts";
import type { Db } from "../db/database.ts";

const log = logger("account");

export const APPLE_ISSUER = "https://appleid.apple.com";
export const APPLE_KEYS_URL = "https://appleid.apple.com/auth/keys";
/** The published iPhone and Mac apps, and the Services ID the Mac signs in with on Apple's web page. */
export const APPLE_AUDIENCES: readonly string[] = ["com.krewbot.ios", "com.krewbot.mac", "com.krewbot.web.signin"];
export const GOOGLE_KEYS_URL = "https://www.googleapis.com/oauth2/v3/certs";
/**
 * KrewBot's web client ID (a Google token's `aud`) and the Android app's own client IDs (its `azp`). Empty until the
 * company's Google clients exist: every Google token is refused then, unless the settings name some.
 */
export const GOOGLE_AUDIENCES: readonly string[] = [];
export const GOOGLE_ANDROID_CLIENTS: readonly string[] = [];
export const TOKEN_MAX_AGE_SECONDS = 600;
/** Clock slack on `exp` and a future `iat`. */
const SKEW_SECONDS = 60;
const MAX_TOKEN_LENGTH = 8192;

/** Who vouches for an account. */
export type Provider = "apple" | "google";

/**
 * What differs between them: the token's `iss`, and what the account hash starts with (Apple's came first and names
 * no provider, so an equal `sub` of the two never gives the same hash).
 */
const PROVIDERS: Record<Provider, { name: string; issuers: string[]; owner: string }> = {
  apple: { name: "Apple", issuers: [APPLE_ISSUER], owner: "krewbot-owner:" },
  google: { name: "Google", issuers: ["https://accounts.google.com", "accounts.google.com"], owner: "krewbot-owner:google:" },
};

/** Whose token `token` says it is, before any check: only to pick the provider it's then checked with. */
export function claimedProvider(token: unknown): Provider | undefined {
  if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) return undefined;
  try {
    const { iss } = decodeJwt(token);
    return (Object.keys(PROVIDERS) as Provider[]).find((p) => iss !== undefined && PROVIDERS[p].issuers.includes(iss));
  } catch {
    return undefined;
  }
}

/** Why a token (or a join) was refused, as the device is told. */
export type RefusalCode =
  | "bad_token"
  | "not_fresh"
  | "wrong_account"
  | "approval_needed"
  | "removed_key"
  | "account_off"
  | "log_unavailable"
  | "too_many_devices"
  /** A hosted assistant's invite is redeemed signed in to a KrewBot account. */
  | "sign_in_needed";

export class AccountRefusal extends Error {
  constructor(
    readonly code: RefusalCode,
    message: string = code,
  ) {
    super(message);
  }
}

const b64url = (b: ArrayBuffer | Uint8Array) => Buffer.from(b instanceof Uint8Array ? b : new Uint8Array(b)).toString("base64url");
const sha256 = async (...parts: Uint8Array[]) => new Uint8Array(await crypto.subtle.digest("SHA-256", Buffer.concat(parts)));

async function spki(jwk: JWK): Promise<Uint8Array> {
  const { kty, crv, x, y } = jwk;
  const key = await crypto.subtle.importKey("jwk", { kty, crv, x, y }, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
  return new Uint8Array(await crypto.subtle.exportKey("spki", key));
}

/** JOIN_NONCE(key): base64url(SHA-256("krewbot-join" || SPKI-DER(key))): the accounts service's sign-in only. */
export async function joinNonce(deviceKey: JWK): Promise<string> {
  return b64url(await sha256(Buffer.from("krewbot-join"), await spki(deviceKey)));
}

/**
 * ASSISTANT_NONCE(key, aid): base64url(SHA-256("krewbot-assistant" || SPKI-DER(key) || aid)), the nonce of a
 * token a device sends this assistant (a join, an invite). Never JOIN_NONCE: a token an assistant saw can't sign in
 * to the account, and one made for another assistant doesn't join this one.
 */
export async function assistantNonce(deviceKey: JWK, aid: string): Promise<string> {
  return b64url(await sha256(Buffer.from("krewbot-assistant"), await spki(deviceKey), Buffer.from(aid)));
}

/**
 * The per-assistant nonce's transition: until the beta and prod channels run app 1.2.1, an older app's join or invite token (made with
 * JOIN_NONCE) still passes, so those apps keep joining. TODO(remove-pre-1.2.1): once no pre-1.2.1 app is left, set
 * false and delete the fallback (grep PRE_1_2_1_APPS; the cloud has the same switch).
 */
export const PRE_1_2_1_APPS = true;

/**
 * The nonces a token a device sends this assistant may carry: ASSISTANT_NONCE (and JOIN_NONCE while PRE_1_2_1_APPS,
 * Apple's only: no app before 1.2.1 signs in with Google).
 */
export async function assistantNonces(deviceKey: JWK, aid: string, provider: Provider): Promise<string[]> {
  return [await assistantNonce(deviceKey, aid), ...(PRE_1_2_1_APPS && provider === "apple" ? [await joinNonce(deviceKey)] : [])];
}

/**
 * oh: base64url(SHA-256("krewbot-owner:" || sub)), or "krewbot-owner:google:" || sub for a Google Account: the only
 * form of the provider's user ID kept anywhere.
 */
export async function accountHash(sub: string, provider: Provider = "apple"): Promise<string> {
  return b64url(await sha256(Buffer.from(PROVIDERS[provider].owner + sub)));
}

/**
 * Takes `key` once(once per verifier), remembered in the database until `until` (seconds), when it
 * would be refused as too old anyway. False when it was taken already, unless by the same `spender` (a device key's
 * did): taking it again is then a no-op, true (a join retried by the device whose session closed mid-join).
 */
export function spendOnce(db: Db, key: string, until: number, now: number, spender?: string): boolean {
  db.query("DELETE FROM account_spent WHERE until < ?").run(now);
  const taken =
    db
      .query("INSERT INTO account_spent (key, until, spender) VALUES (?, ?, ?) ON CONFLICT(key) DO NOTHING RETURNING key")
      .get(key, until, spender ?? null) !== null;
  return taken || (spender !== undefined && spentBy(db, key, now) === spender);
}

/** Who took `key` (null: no one, or taken without a spender); undefined when it isn't taken. */
function spentBy(db: Db, key: string, now: number): string | null | undefined {
  const r = db.query("SELECT spender FROM account_spent WHERE key = ? AND until >= ?").get(key, now) as { spender: string | null } | null;
  return r ? r.spender : undefined;
}

/** Where a provider's keys are, and the client IDs its tokens may be for. */
export interface ProviderClients {
  keysUrl: () => string;
  audiences: () => readonly string[];
}

export interface IdentityTokenOptions {
  db: Db;
  apple: ProviderClients;
  /** Google's `aud` is our web client ID whichever app asked: `azp` (the Android app's own client IDs) says which. */
  google: ProviderClients & { androidClients: () => readonly string[] };
  maxAgeSeconds: () => number;
  fetch?: typeof fetch;
  /** Now, in ms. */
  now?: () => number;
}

export interface CheckedToken {
  provider: Provider;
  sub: string;
  oh: string;
  iat: number;
  /** SHA-256 of the token's signed part: how a pending join recognizes it again. */
  hash: string;
  /** The email in the token, when the person shared one (Google's: only a verified one), and whether it's Apple's private relay address. */
  email?: string;
  emailPrivate?: true;
}

export class IdentityTokens {
  private keys = new Map<Provider, ReturnType<typeof createLocalJWKSet>>();

  constructor(private readonly o: IdentityTokenOptions) {}

  private nowSeconds() {
    return Math.floor((this.o.now ?? Date.now)() / 1000);
  }

  private async fetchKeys(provider: Provider) {
    const res = await (this.o.fetch ?? fetch)(this.o[provider].keysUrl(), { signal: AbortSignal.timeout(10_000) });
    if (!res.ok) throw new Error(`${PROVIDERS[provider].name}'s keys: HTTP ${res.status}`);
    const keys = createLocalJWKSet((await res.json()) as JSONWebKeySet);
    this.keys.set(provider, keys);
    return keys;
  }

  /**
   * A verified JWT's claims (the provider's signature and issuer, our audience, Google's `azp`, exp with `expSlack`);
   * the provider's keys fetched again once on an unknown kid.
   */
  private async verified(provider: Provider, jwt: string, expSlack = SKEW_SECONDS): Promise<JWTPayload> {
    let header: ReturnType<typeof decodeProtectedHeader>;
    try {
      header = decodeProtectedHeader(jwt);
    } catch {
      throw new AccountRefusal("bad_token", "unreadable header");
    }
    if (header.alg !== "RS256") throw new AccountRefusal("bad_token", "not RS256");
    const opts = {
      issuer: PROVIDERS[provider].issuers,
      audience: [...this.o[provider].audiences()],
      algorithms: ["RS256"],
      currentDate: new Date(this.nowSeconds() * 1000),
      clockTolerance: expSlack,
    };
    const { name } = PROVIDERS[provider];
    if (!opts.audience.length) throw new AccountRefusal("bad_token", `${name} sign-in isn't set up`);
    for (let refetched = !this.keys.has(provider); ; refetched = true) {
      let keys = this.keys.get(provider);
      try {
        keys ??= await this.fetchKeys(provider);
      } catch (err) {
        log.warn(`couldn't fetch ${name}'s keys`, { error: String(err) });
        throw new AccountRefusal("bad_token", `${name}'s keys are unavailable`);
      }
      try {
        const claims = (await jwtVerify(jwt, keys, opts)).payload;
        if (provider === "google" && !(typeof claims.azp === "string" && this.o.google.androidClients().includes(claims.azp)))
          throw new AccountRefusal("bad_token", "azp");
        return claims;
      } catch (err) {
        if (err instanceof AccountRefusal) throw err;
        const code = (err as { code?: string }).code;
        if (code === "ERR_JWKS_NO_MATCHING_KEY" && !refetched) {
          this.keys.delete(provider); // it rotated its keys: fetch them again, once
          continue;
        }
        if (code === "ERR_JWT_EXPIRED") throw new AccountRefusal("not_fresh");
        // Which claim (aud, iss): the log says why without the token (relay/sessions.ts refuse).
        const claim = (err as { claim?: string }).claim;
        throw new AccountRefusal("bad_token", code ? (claim ? `${code} ${claim}` : code) : String(err));
      }
    }
  }

  /**
   * Checks an identity token for a key: `provider`'s signature, issuer and audience; fresh (exp + 60 s and iat within
   * maxAgeSeconds; a pending join's token, checked when it asked, within `maxAgeSeconds` instead); its nonce; its
   * account (`oh`, when one is expected); and not used before for this purpose, except by `spender` itself (a device
   * key's did: its join that spent the token didn't finish, so it presents the token again).
   */
  async check(
    token: unknown,
    want: {
      provider: Provider;
      nonce: string | readonly string[];
      oh?: string;
      purpose: string;
      maxAgeSeconds?: number;
      spender?: string;
    },
  ): Promise<CheckedToken> {
    if (typeof token !== "string" || token.length > MAX_TOKEN_LENGTH) throw new AccountRefusal("bad_token", "no token");
    const claims = await this.verified(want.provider, token, want.maxAgeSeconds ?? SKEW_SECONDS);
    const now = this.nowSeconds();
    const { iat, sub, nonce } = claims;
    if (typeof iat !== "number" || typeof sub !== "string" || !sub) throw new AccountRefusal("bad_token", "no iat or sub");
    if (iat > now + SKEW_SECONDS || now - iat > (want.maxAgeSeconds ?? this.o.maxAgeSeconds())) throw new AccountRefusal("not_fresh");
    if (typeof nonce !== "string" || !(typeof want.nonce === "string" ? [want.nonce] : want.nonce).includes(nonce))
      throw new AccountRefusal("bad_token", "nonce");
    const oh = await accountHash(sub, want.provider);
    if (want.oh !== undefined && oh !== want.oh) throw new AccountRefusal("wrong_account");
    // What was signed, without the signature: its base64url decodes from several spellings, each "another" token.
    const hash = b64url(await sha256(Buffer.from(token.slice(0, token.lastIndexOf(".")))));
    const by = spentBy(this.o.db, `${want.provider}:${want.purpose}:${hash}`, now);
    if (by !== undefined && (want.spender === undefined || by !== want.spender)) throw new AccountRefusal("bad_token", "used already");
    const google = want.provider === "google";
    const shared = typeof claims.email === "string" && claims.email.length <= 320 && (!google || claims.email_verified === true);
    const email = shared ? (claims.email as string) : undefined;
    const priv = !google && (claims.is_private_email === true || claims.is_private_email === "true");
    return {
      provider: want.provider,
      sub,
      oh,
      iat,
      hash,
      ...(email ? { email } : {}),
      ...(email && priv ? { emailPrivate: true as const } : {}),
    };
  }

  /**
   * Takes a token for this purpose(once per verifier and purpose), until it'd be stale. Throws
   * bad_token when it was taken meanwhile (two joins racing with one token), unless by the same `spender`.
   */
  use(t: CheckedToken, purpose: string, maxAgeSeconds = this.o.maxAgeSeconds(), spender?: string): void {
    if (!spendOnce(this.o.db, `${t.provider}:${purpose}:${t.hash}`, t.iat + maxAgeSeconds + SKEW_SECONDS, this.nowSeconds(), spender))
      throw new AccountRefusal("bad_token", "used already");
  }

  /**
   * Apple's server-to-server notification, as the account log carries it (an `apple` entry): its type, the
   * account and when (seconds). Undefined when it isn't one of ours that ends sign-ins.
   */
  async notification(jws: string): Promise<{ type: string; oh: string; at: number } | undefined> {
    const claims = await this.verified("apple", jws).catch(() => undefined);
    if (!claims) return undefined;
    let events: Record<string, unknown>;
    try {
      events = (typeof claims.events === "string" ? JSON.parse(claims.events) : claims.events) as Record<string, unknown>;
    } catch {
      return undefined;
    }
    const { type, sub, event_time } = events ?? {};
    if ((type !== "consent-revoked" && type !== "account-delete") || typeof sub !== "string" || typeof event_time !== "number")
      return undefined;
    // Apple gives event_time in milliseconds.
    return { type, oh: await accountHash(sub), at: Math.floor(event_time / 1000) };
  }
}
