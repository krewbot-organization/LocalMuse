// Pushes through the relay for the published app (design §16, and the relay's push protocol). The
// published app's APNs key is its publisher's, at the relay; so this server seals each alert to the device's
// own push key (HPKE) and hands it to the relay with the device's grant and a pass. The relay and Apple see
// only a token and opaque bytes; the app's notification service extension opens them.
//
// What's sealed is an lm-alert JWS signed by this assistant's key: claims {aid, did, title, body,
// chatId?, messageId?, browserId?, friendId?, kind?, join?, iat} (kind "account-join": a KrewBot account card). The extension checks it against the key it pinned when it paired, that `did` is its own and
// that it's at most 7 days old; anything else shows only the relay's generic text. The body is cut so the
// sealed result fits the relay's 3,000 characters.
//
// Which way an alert goes, per device (RoutedNotifier): through the relay when the device sent a grant and
// either this server has no APNs key of its own or the device runs the published app (its topic); otherwise
// straight to APNs with the owner's key (a self-built app), as before.
import { RpcError } from "../core/errors.ts";
import type { PushAddress } from "../devices/device-registry.ts";
import { sign, verify, type Identity } from "../relay/signed.ts";
import type { ApnsKey, ApnsNotifier } from "./apns.ts";
import { sealPush } from "./hpke.ts";
import type { Delivery, Notice, Notifier } from "./notifier.ts";

/** The published iPhone app's bundle ID (apps/project.yml, Release): the relay's APNs topic. */
export const PUBLISHED_TOPIC = "com.krewbot.ios";
/** The relay takes `sealed` up to 3,000 base64url characters: 2,250 bytes, less enc (32) and the tag (16). */
export const MAX_SEALED_PLAINTEXT = 2200;
/** An ES256 signature in a compact JWS: 64 bytes, base64url. */
const SIGNATURE_CHARS = 86;

/** What the relay answered a push: no code when APNs took it (the relay's push protocol). */
export interface PushAnswer {
  code?: string;
}

export interface RelayPushDeps {
  /** Sends `{t:"push", …}` on the relay link and resolves with the relay's `pushed` (RelayLink.push). */
  push(m: { grant: string; pass: string; sealed?: string; activity?: string; collapseId?: string }): Promise<PushAnswer>;
  /** A fresh pass for the device (RelayGate.issuePass): the relay checks the grant against it. */
  passFor(did: string): Promise<string>;
  /** The relay link is set up (a URL this server may use); it may still be connecting. */
  configured(): boolean;
  /**
   * This server may use the relay (the published Mac app, a hosted assistant, or one a Mac registered).
   * False for a self-hosted server. Independent of whether relay.url is set.
   */
  eligible(): boolean;
  /** This assistant's key: each alert is an lm-alert it signs. */
  identity: Pick<Identity, "id" | "publicJwk" | "privateKey">;
  /** Now, in seconds (tests). */
  now?: () => number;
}

/**
 * Checks a device's lm-pushgrant before it's kept (devices.setPushToken): signed by the device's own relay key,
 * for this assistant, for the token and environment it sent with it, with an exp in the future and a 32-byte
 * X25519 push key.
 */
export async function checkGrant(
  grant: string,
  want: { aid: string; did: string | undefined; token: string; environment: string; nowSeconds: number; activity?: boolean },
): Promise<{ pushKey: string }> {
  const bad = (why: string) => new RpcError(-32602, `The push grant ${why}.`);
  if (!want.did) throw bad("needs this device's relay key: connect through the relay once first");
  let claims: Record<string, unknown>;
  try {
    ({ claims } = await verify("lm-pushgrant", grant, { now: want.nowSeconds, id: want.did }));
  } catch {
    throw bad("isn't signed by this device's relay key");
  }
  if (claims.did !== want.did || claims.aid !== want.aid) throw bad("is for another device or assistant");
  if ((claims.activity === true) !== !!want.activity) throw bad("has the wrong purpose");
  if (claims.apnsToken !== want.token || claims.env !== want.environment) throw bad("doesn't match the token it came with");
  // The relay refuses a grant without exp, or past it: one kept here would never work.
  if (typeof claims.exp !== "number" || claims.exp <= want.nowSeconds) throw bad("has no expiry, or has expired");
  const pushKey = claims.pushKey;
  if (typeof pushKey !== "string" || !/^[A-Za-z0-9_-]{43}$/.test(pushKey) || Buffer.from(pushKey, "base64url").length !== 32)
    throw bad("has no usable push key");
  return { pushKey };
}

/** An alert's claims (lm-alert), as the extension reads them. */
export interface AlertClaims {
  aid: string;
  did: string;
  title: string;
  body: string;
  chatId?: string;
  messageId?: string;
  browserId?: string;
  friendId?: string;
  kind?: "account-join";
  join?: Notice["join"];
  iat: number;
}

const b64urlLength = (bytes: number) => Math.ceil((bytes * 4) / 3);

/**
 * The lm-alert for one device: the notice signed by the assistant, its body cut (with "…") so the JWS fits
 * MAX_SEALED_PLAINTEXT, which keeps the sealed result within the relay's limit.
 */
export async function alertFor(
  n: Notice,
  to: { aid: string; did: string; iat: number },
  signer: Pick<Identity, "publicJwk" | "privateKey">,
): Promise<string> {
  const chars = [...n.body];
  const claims = (keep: number): AlertClaims => ({
    aid: to.aid,
    did: to.did,
    title: [...n.title].slice(0, 200).join(""),
    body: keep < chars.length ? `${chars.slice(0, keep).join("")}…` : n.body,
    ...(n.chatId ? { chatId: n.chatId } : {}),
    ...(n.messageId ? { messageId: n.messageId } : {}),
    ...(n.browserId ? { browserId: n.browserId } : {}),
    ...(n.friendId ? { friendId: n.friendId } : {}),
    ...(n.kind ? { kind: n.kind } : {}),
    ...(n.join ? { join: n.join } : {}),
    iat: to.iat,
  });
  // The header is fixed (sign() puts the key in it), so the JWS's length is known before signing.
  const header = JSON.stringify({
    alg: "ES256",
    typ: "lm-alert",
    jwk: { kty: "EC", crv: "P-256", x: signer.publicJwk.x, y: signer.publicJwk.y },
  });
  const fixed = b64urlLength(Buffer.byteLength(header)) + 2 + SIGNATURE_CHARS;
  const fits = (keep: number) => fixed + b64urlLength(Buffer.byteLength(JSON.stringify(claims(keep)))) <= MAX_SEALED_PLAINTEXT;
  let keep = chars.length;
  if (!fits(keep)) {
    // The longest start of the body that fits (characters encode to 1–6 bytes of JSON, so search for it).
    let [lo, hi] = [0, chars.length - 1];
    while (lo < hi) {
      const mid = Math.ceil((lo + hi) / 2);
      if (fits(mid)) lo = mid;
      else hi = mid - 1;
    }
    keep = lo;
  }
  for (;;) {
    const jws = await sign("lm-alert", { ...claims(keep) }, signer);
    if (jws.length <= MAX_SEALED_PLAINTEXT || keep === 0) return jws;
    keep = Math.floor(keep * 0.9); // never expected: the length above is exact
  }
}

/** Alerts through the relay, sealed to each device's push key. */
export class RelayPushNotifier implements Notifier {
  constructor(private readonly d: RelayPushDeps) {}

  /** This server may use the relay when one is set (see RelayPushDeps.eligible). */
  eligible(): boolean {
    return this.d.eligible();
  }

  async ready(): Promise<{ ok: true } | { ok: false; reason: string }> {
    return this.d.configured() ? { ok: true } : { ok: false, reason: "Push through the relay needs a relay (relay.url in settings.json)." };
  }

  deliver(to: PushAddress[], n: Notice): Promise<Delivery[]> {
    return Promise.all(to.map((a) => this.deliverOne(a, n)));
  }

  private async deliverOne(to: PushAddress, n: Notice): Promise<Delivery> {
    const relay = to.relay;
    if (!relay) return { ok: false, gone: false, reason: "No push grant from this device" };
    if (!this.d.configured()) return { ok: false, gone: false, reason: "No relay" };
    let answer: PushAnswer;
    try {
      const iat = (this.d.now ?? (() => Math.floor(Date.now() / 1000)))();
      if (n.activity) answer = await this.d.push({ grant: relay.grant, pass: await this.d.passFor(relay.did), activity: n.activity });
      else {
        const alert = await alertFor(n, { aid: this.d.identity.id, did: relay.did, iat }, this.d.identity);
        const sealed = await sealPush(relay.pushKey, alert);
        answer = await this.d.push({
          grant: relay.grant,
          pass: await this.d.passFor(relay.did),
          sealed,
          ...(n.collapseId ? { collapseId: n.collapseId } : {}),
        });
      }
    } catch (err) {
      return { ok: false, gone: false, reason: String(err) };
    }
    if (!answer.code) return { ok: true };
    // gone: APNs says the token is dead; the device sends a new grant with its next token. expired: the grant
    // is past its exp (the pass's); the app sends a fresh one when it next opens, so the address stays.
    return { ok: false, gone: answer.code === "gone", reason: `relay: ${answer.code}` };
  }
}

/** True when this address goes through the relay rather than straight to APNs (see the header). */
export const viaRelay = (a: PushAddress, key: ApnsKey | undefined) => !!a.relay && (!key || a.topic === PUBLISHED_TOPIC);

/** Direct APNs or the relay, per device (see the header). Reads the APNs key once per alert. */
export class RoutedNotifier implements Notifier {
  constructor(
    private readonly apns: ApnsNotifier,
    private readonly relay: RelayPushNotifier,
    private readonly key: () => Promise<ApnsKey | undefined>,
  ) {}

  async ready(): Promise<{ ok: true } | { ok: false; reason: string }> {
    if (await this.key()) return { ok: true };
    if ((await this.relay.ready()).ok) return { ok: true };
    // A server that may use the relay, with relay.url "", only needs it turned back on.
    if (this.relay.eligible()) {
      return {
        ok: false,
        reason:
          'The relay is turned off (relay.url is "" in settings.json). ' +
          "Turn it back on for background notifications to the App Store app. A paid Apple Developer account is not required.",
      };
    }
    return {
      ok: false,
      reason:
        "Without a relay, the App Store app cannot receive background notifications. " +
        "Use a paid Apple Developer account, sign the app with that team and run `krewbot push set-key` with its APNs key.",
    };
  }

  async deliver(to: PushAddress[], n: Notice): Promise<Delivery[]> {
    const key = await this.key(); // once: on a Mac each read starts a Keychain process
    const relayed = to.map((a) => viaRelay(a, key));
    const [direct, viaR] = await Promise.all([
      this.apns.deliverWith(
        key,
        to.filter((_, i) => !relayed[i]),
        n,
      ),
      this.relay.deliver(
        to.filter((_, i) => relayed[i]),
        n,
      ),
    ]);
    return relayed.map((r) => (r ? viaR.shift()! : direct.shift()!));
  }
}
