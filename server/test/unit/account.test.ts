// The KrewBot account at an assistant (the cloud's protocol): Apple's identity tokens checked
// against a stand-in Apple key, the approval chain, joins, dated removals, the account log, invites and roles (hosted
// only); and the
// cloud's vectors (protocol/fixtures/cloud/apple-join.json and google-join.json, byte-for-byte copies of the cloud's).
import { beforeEach, describe, expect, test } from "bun:test";
import { Account } from "../../src/account/account.ts";
import {
  AccountRefusal,
  accountHash,
  assistantNonce,
  claimedProvider,
  IdentityTokens,
  joinNonce,
  PRE_1_2_1_APPS,
} from "../../src/account/identity-tokens.ts";
import { chainApproves } from "../../src/account/chain.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { DeviceRegistry } from "../../src/devices/device-registry.ts";
import type { Notice } from "../../src/push/notifier.ts";
import { generateIdentity, sign, verify, type Identity } from "../../src/relay/signed.ts";
import { fakeAppleId } from "../support/fake-apple-id.ts";
import { fakeGoogleId, GOOGLE_ANDROID_CLIENT, GOOGLE_WEB_CLIENT } from "../support/fake-google-id.ts";
import { RelayGate } from "../../src/relay/gate.ts";
import V from "../../../protocol/fixtures/cloud/apple-join.json";
import G from "../../../protocol/fixtures/cloud/google-join.json";

const SUB = "001234.lee";
const OTHER = "009999.sam";
let nowS = Math.floor(Date.now() / 1000);
const now = () => nowS * 1000;

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => "admitted",
    (e: unknown) => (e instanceof AccountRefusal ? e.code : String(e)),
  );

async function until(f: () => boolean, ms = 5_000): Promise<void> {
  for (const end = Date.now() + ms; !f(); await Bun.sleep(10)) if (Date.now() > end) throw new Error("timed out");
}

const APPLE_KEYS = "https://apple.test/keys";
const GOOGLE_KEYS = "https://google.test/keys";
let apple: Awaited<ReturnType<typeof fakeAppleId>>;
let google: Awaited<ReturnType<typeof fakeGoogleId>>;
const clients = {
  apple: { keysUrl: () => APPLE_KEYS, audiences: () => ["com.krewbot.ios"] },
  google: { keysUrl: () => GOOGLE_KEYS, audiences: () => [GOOGLE_WEB_CLIENT], androidClients: () => [GOOGLE_ANDROID_CLIENT] },
};
/** Each provider's keys at its own address. */
const providersFetch = ((url: string) => (url === GOOGLE_KEYS ? google : apple).fetch(url)) as unknown as typeof fetch;
let tokens: IdentityTokens;
let tokensDb: ReturnType<typeof openDatabase>;

beforeEach(async () => {
  tokensDb = openDatabase(":memory:");
  nowS = Math.floor(Date.now() / 1000);
  apple = await fakeAppleId();
  google = await fakeGoogleId();
  tokens = new IdentityTokens({
    db: tokensDb,
    ...clients,
    maxAgeSeconds: () => 600,
    fetch: providersFetch,
    now,
  });
});

describe("Apple's identity token", () => {
  test("a fresh token for this key and account is accepted once per purpose", async () => {
    const key = await generateIdentity();
    const nonce = await joinNonce(key.publicJwk);
    const jwt = await apple.token({ sub: SUB, nonce, iat: nowS });
    const t = await tokens.check(jwt, { provider: "apple", nonce, oh: await accountHash(SUB), purpose: "join" });
    expect(t.oh).toBe(await accountHash(SUB));
    tokens.use(t, "join");
    expect(await refusal(tokens.check(jwt, { provider: "apple", nonce, purpose: "join" }))).toBe("bad_token"); // replay
    expect((await tokens.check(jwt, { provider: "apple", nonce, purpose: "grant" })).sub).toBe(SUB); // another purpose
  });

  test("a token taken by one device is used already for any other; the same device may present it again", async () => {
    const key = await generateIdentity();
    const nonce = await joinNonce(key.publicJwk);
    const jwt = await apple.token({ sub: SUB, nonce, iat: nowS });
    tokens.use(await tokens.check(jwt, { provider: "apple", nonce, purpose: "join", spender: key.id }), "join", undefined, key.id);
    const again = await tokens.check(jwt, { provider: "apple", nonce, purpose: "join", spender: key.id });
    tokens.use(again, "join", undefined, key.id); // idempotent for its spender
    expect(await refusal(tokens.check(jwt, { provider: "apple", nonce, purpose: "join", spender: "another-did" }))).toBe("bad_token");
    expect(await refusal(tokens.check(jwt, { provider: "apple", nonce, purpose: "join" }))).toBe("bad_token");
    expect(() => tokens.use(again, "join", undefined, "another-did")).toThrow("used already");
    expect(() => tokens.use(again, "join")).toThrow("used already");
  });

  test("a used token spelled another way (its signature decodes the same) is still used", async () => {
    const other = (t: string) => {
      const abc = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
      return t.slice(0, -1) + abc[abc.indexOf(t.at(-1)!) ^ 1]!;
    };
    for (const [provider, jwt] of [
      ["apple", await apple.token({ sub: SUB, nonce: "n", iat: nowS })],
      ["google", await google.token({ sub: SUB, nonce: "n", iat: nowS })],
    ] as const) {
      const want = { provider, nonce: "n", purpose: "invite" };
      expect(await refusal(tokens.check(other(jwt), want))).toBe("admitted"); // the same signature
      tokens.use(await tokens.check(jwt, want), "invite");
      for (const again of [jwt, other(jwt), `${jwt}==`, `${jwt}\n`]) expect(await refusal(tokens.check(again, want))).toBe("bad_token");
    }
  });

  test("a token taken stays taken across a restart (the same database), until it'd be too old anyway", async () => {
    const key = await generateIdentity();
    const nonce = await joinNonce(key.publicJwk);
    const jwt = await apple.token({ sub: SUB, nonce, iat: nowS });
    tokens.use(await tokens.check(jwt, { provider: "apple", nonce, purpose: "join" }), "join");
    const again = new IdentityTokens({
      db: tokensDb,
      ...clients,
      maxAgeSeconds: () => 600,
      fetch: providersFetch,
      now,
    });
    expect(await refusal(again.check(jwt, { provider: "apple", nonce, purpose: "join" }))).toBe("bad_token");
    const t = await again.check(jwt, { provider: "apple", nonce, purpose: "grant" });
    again.use(t, "grant");
    expect(() => tokens.use(t, "grant")).toThrow("used already"); // two racing uses: only one takes it
    expect(tokensDb.query("SELECT COUNT(*) AS n FROM account_spent").get()).toEqual({ n: 2 });
    nowS += 3600; // past its window: pruned on the next take
    tokens.use(await again.check(await apple.token({ sub: SUB, nonce, iat: nowS }), { provider: "apple", nonce, purpose: "join" }), "join");
    expect(tokensDb.query("SELECT COUNT(*) AS n FROM account_spent").get()).toEqual({ n: 1 });
  });

  test("refused: no nonce, another key's nonce, the wrong aud, stale, expired, another account", async () => {
    const key = await generateIdentity();
    const nonce = await joinNonce(key.publicJwk);
    const want = { provider: "apple" as const, nonce, oh: await accountHash(SUB), purpose: "join" };
    expect(await refusal(tokens.check(await apple.token({ sub: SUB }), want))).toBe("bad_token");
    expect(
      await refusal(tokens.check(await apple.token({ sub: SUB, nonce: await joinNonce((await generateIdentity()).publicJwk) }), want)),
    ).toBe("bad_token");
    expect(await refusal(tokens.check(await apple.token({ sub: SUB, nonce, aud: "com.krewbot.web" }), want))).toBe("bad_token");
    expect(await refusal(tokens.check(await apple.token({ sub: SUB, nonce, iat: nowS - 601, exp: nowS + 3600 }), want))).toBe("not_fresh");
    expect(await refusal(tokens.check(await apple.token({ sub: SUB, nonce, iat: nowS + 120 }), want))).toBe("not_fresh");
    expect(await refusal(tokens.check(await apple.token({ sub: SUB, nonce, iat: nowS - 300, exp: nowS - 61 }), want))).toBe("not_fresh");
    expect(await refusal(tokens.check(await apple.token({ sub: OTHER, nonce }), want))).toBe("wrong_account");
  });

  test("an unknown kid fetches Apple's keys again, once", async () => {
    const key = await generateIdentity();
    const nonce = await joinNonce(key.publicJwk);
    await tokens.check(await apple.token({ sub: SUB, nonce }), { provider: "apple", nonce, purpose: "a" });
    expect(apple.fetched).toBe(1);
    await apple.rotate("k2");
    await tokens.check(await apple.token({ sub: SUB, nonce }), { provider: "apple", nonce, purpose: "b" });
    expect(apple.fetched).toBe(2);
    expect(
      await refusal(tokens.check(await apple.token({ sub: SUB, nonce, kid: "nope" }), { provider: "apple", nonce, purpose: "c" })),
    ).toBe("bad_token");
    expect(apple.fetched).toBe(3);
  });
});

describe("Google's identity token", () => {
  const check = (t: IdentityTokens, token: unknown) => t.check(token, { provider: "google", nonce: "n", purpose: "join" });

  test("its keys are Google's own: kept apart from Apple's, and neither signs for the other", async () => {
    expect((await check(tokens, await google.token({ sub: SUB, nonce: "n", iat: nowS }))).provider).toBe("google");
    expect([google.fetched, apple.fetched]).toEqual([1, 0]);
    // Apple's key saying it's Google: the kid isn't among Google's.
    const forged = await apple.token({ sub: SUB, nonce: "n", aud: GOOGLE_WEB_CLIENT, iat: nowS });
    expect(await refusal(check(tokens, forged))).toBe("bad_token");
    expect(claimedProvider(forged)).toBe("apple");
    expect(claimedProvider(await google.token({ sub: SUB, nonce: "n" }))).toBe("google");
    expect(claimedProvider("a.b.c")).toBeUndefined();
  });

  test("until KrewBot has Google client IDs, every Google token is refused", async () => {
    const token = await google.token({ sub: SUB, nonce: "n", iat: nowS });
    const without = (o: Partial<(typeof clients)["google"]>) =>
      new IdentityTokens({
        db: tokensDb,
        ...clients,
        google: { ...clients.google, ...o },
        maxAgeSeconds: () => 600,
        fetch: providersFetch,
        now,
      });
    expect(await refusal(check(without({}), token))).toBe("admitted");
    expect(await refusal(check(without({ audiences: () => [] }), token))).toBe("bad_token");
    expect(await refusal(check(without({ androidClients: () => [] }), token))).toBe("bad_token");
  });
});

/** lm-approve: `by` approves `did` on account `oh`. */
const approve = (by: Identity, did: string, oh: string, iat = nowS) =>
  sign("lm-approve", { oh, did, name: "iPad", platform: "iphone", by: by.id, iat, jti: crypto.randomUUID() }, by);

describe("the approval chain", () => {
  test("valid from the root down; broken when a link skips; refused when a signer was removed before signing", async () => {
    const oh = await accountHash(SUB);
    const [root, phone, ipad, stranger] = await Promise.all([
      generateIdentity(),
      generateIdentity(),
      generateIdentity(),
      generateIdentity(),
    ]);
    const chain = [await approve(root, phone.id, oh), await approve(phone, ipad.id, oh)];
    const check = (did: string, removed: Record<string, number> = {}) => ({
      oh,
      root: root.id,
      did,
      removedAt: (d: string) => removed[d],
      nowSeconds: nowS,
    });
    expect(await chainApproves(chain, check(ipad.id))).toBe(true);
    expect(await chainApproves([], check(root.id))).toBe(true);
    expect(await chainApproves([chain[1]!], check(ipad.id))).toBe(false); // doesn't start at the root
    expect(await chainApproves([chain[0]!, await approve(stranger, ipad.id, oh)], check(ipad.id))).toBe(false);
    expect(await chainApproves([chain[0]!, await approve(phone, ipad.id, await accountHash(OTHER))], check(ipad.id))).toBe(false);
    expect(await chainApproves(chain, check(stranger.id))).toBe(false);
    expect(await chainApproves(chain, check(ipad.id, { [phone.id]: nowS - 10 }))).toBe(false);
    expect(await chainApproves(chain, check(ipad.id, { [phone.id]: nowS + 10 }))).toBe(true); // removed after it signed
    // Hosted only: the admin key may start a chain.
    const admin = await generateIdentity();
    expect(await chainApproves([await approve(admin, ipad.id, oh)], check(ipad.id))).toBe(false);
    expect(await chainApproves([await approve(admin, ipad.id, oh)], { ...check(ipad.id), adminKey: admin.id })).toBe(true);
  });
});

describe("the account at an assistant", () => {
  let db: ReturnType<typeof openDatabase>;
  let devices: DeviceRegistry;
  let aid: Identity;
  let account: Account;
  let oh: string;
  let log: string[];
  let logUp: boolean;
  let reads: number;
  let pushed: Array<{ to: string[]; n: Notice }>;
  let guestAdds: Array<{ add: string; identityToken: string; device: unknown }>;
  let hosted: { ownerHash?: string; root?: string; adminKey?: string } | undefined;
  let mac: Identity;

  const joinToken = async (key: Identity, sub = SUB, iat = nowS) =>
    apple.token({ sub, nonce: await assistantNonce(key.publicJwk, aid.id), iat });
  const join = async (key: Identity, chain: string[] = [], o: { sub?: string; iat?: number; apple?: string } = {}) =>
    account.admitJoin({
      did: key.id,
      key: key.publicJwk,
      oh: await accountHash(o.sub ?? SUB),
      join: { apple: o.apple ?? (await joinToken(key, o.sub ?? SUB, o.iat)), chain },
      name: "iPad Pro",
      platform: "iphone",
    });
  const admitted = async (key: Identity, chain: string[] = []) => {
    const { joinIat } = await join(key, chain);
    return devices.addRelayDevice(key.id, "iPad Pro", "iphone", { oh, joinedVia: "account", joinIat });
  };
  const entry = (by: Identity, claims: Record<string, unknown>, chain: string[] = []) =>
    sign("lm-acctlog", { oh, iat: nowS, jti: crypto.randomUUID(), chain, ...claims }, by);

  beforeEach(async () => {
    db = openDatabase(":memory:");
    devices = new DeviceRegistry(db, new EventHub(db));
    await devices.ensureHostDevice("This Mac", "mac");
    aid = await generateIdentity();
    mac = await generateIdentity();
    oh = await accountHash(SUB);
    log = [];
    logUp = true;
    reads = 0;
    pushed = [];
    guestAdds = [];
    hosted = undefined;
    account = new Account({
      db,
      devices,
      identity: aid,
      tokens,
      settings: () => ({}),
      hosted: () => hosted,
      cloudUrl: () => "https://accounts.test",
      assistantName: () => "Ada",
      push: (to, n) => void pushed.push({ to, n }),
      now,
      fetch: (async (url: URL | string, init: RequestInit) => {
        if (String(url).endsWith("/v1/account/guests/add")) {
          guestAdds.push(JSON.parse(String(init.body)));
          return Response.json({ request: "r", result: {} });
        }
        reads++;
        if (!logUp) return new Response("down", { status: 503 });
        const { after } = JSON.parse(String(init.body)) as { after?: string };
        const from = after ? Number(after) : 0;
        return Response.json({ entries: log.slice(from), cursor: String(log.length) });
      }) as unknown as typeof fetch,
    });
  });

  /** The account turned automatic join off (on until it does), as a setting entry would. */
  const autoJoinOff = () =>
    db
      .query(
        "INSERT INTO account_trust (oh, role, set_at, auto_join, auto_join_iat) VALUES (?, 'owner', ?, 0, 1) ON CONFLICT(oh) DO UPDATE SET auto_join = 0, auto_join_iat = 1",
      )
      .run(oh, nowS);
  /** Hosted, as the policy says: the owner's account, its root (a device key) and the admin key. */
  const host = (root?: Identity, admin?: Identity) => {
    hosted = { ownerHash: oh, ...(root ? { root: root.id } : {}), ...(admin ? { adminKey: admin.id } : {}) };
  };
  const inviteToken = async (key: Identity, sub = SUB, extra: { email?: string; is_private_email?: string } = {}) =>
    apple.token({ sub, nonce: await assistantNonce(key.publicJwk, aid.id), ...extra });
  /** A device redeems an invite: checked, paired, admitted. */
  const redeem = async (key: Identity, sub = SUB, extra: { email?: string; is_private_email?: string } = {}) => {
    const who = await account.checkInvite(key.publicJwk, { apple: await inviteToken(key, sub, extra) });
    const device = await devices.addRelayDevice(key.id, sub === SUB ? "Lee's iPad" : "Sam's iPhone", "iphone");
    account.admitInvite(device.id, who);
    return devices.get(device.id);
  };

  test("A self-hosted assistant is on no account: no owner, no joins, no roles, nothing mirrored or synced", async () => {
    // Even with a binding a Mac made before self-hosted assistants left accounts still in its database.
    db.query("INSERT INTO account_trust (oh, role, root, set_at) VALUES (?, 'owner', ?, ?)").run(oh, mac.id, nowS);
    expect(account.owner()).toBeUndefined();
    expect(account.hosted).toBe(false);
    expect(await refusal(join(mac))).toBe("account_off");
    expect(account.roleOf({ account: await accountHash(OTHER) })).toBeUndefined();
    expect(account.roleOf({})).toBeUndefined();
    expect(account.mirror()).toEqual({ removed: [], guests: [] });
    await account.syncAll();
    expect(reads).toBe(0);
    expect(account.status()).toMatchObject({ guests: [], devices: [], log: [] });
    expect(account.status().owner).toBeUndefined();
  });

  test("join: the root and chained devices get in; others wait for approval (one card each); autoJoin lets them in", async () => {
    host(mac);
    autoJoinOff();
    await devices.addRelayDevice(mac.id, "Lee's Mac", "mac", { oh, joinedVia: "account" });
    const phone = await generateIdentity();
    expect(await refusal(join(phone))).toBe("approval_needed");
    expect(await refusal(join(phone))).toBe("approval_needed");
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.n).toMatchObject({ kind: "account-join", collapseId: `join:${phone.id.slice(0, 16)}`, join: { did: phone.id, oh } });
    // Approved meanwhile: it comes back with its chain and the token it asked with, minutes later.
    const asked = await joinToken(phone);
    expect(await refusal(join(phone, [], { apple: asked }))).toBe("approval_needed");
    nowS += 900;
    expect(await refusal(join(phone, [await approve(mac, phone.id, oh)], { apple: asked }))).toBe("admitted");
    expect(await refusal(join(phone, [await approve(mac, phone.id, oh)], { apple: asked }))).toBe("not_fresh"); // its wait is over
    // The setting on (a signed entry from an approved device): no chain needed, and the others hear of it.
    log.push(await entry(mac, { op: "setting", value: { autoJoin: true } }));
    nowS += 120; // the log is synced again before the next join
    const ipad = await generateIdentity();
    pushed = [];
    await devices.addRelayDevice(phone.id, "iPhone", "iphone", { oh, joinedVia: "account" });
    expect(await refusal(join(ipad))).toBe("admitted");
    expect(pushed[0]!.n.join).toMatchObject({ did: ipad.id, joined: true });
  });

  test("a join whose session closed before the device was added: the same token joins on the retry (2026-12-02)", async () => {
    host(mac);
    await devices.addRelayDevice(mac.id, "Lee's Mac", "mac", { oh, joinedVia: "account" });
    const phone = await generateIdentity();
    const chain = [await approve(mac, phone.id, oh)];
    const token = await joinToken(phone);
    // Admitted (the token spent), then the session ended before the device was added (sessions.ts `if (s.ended)`).
    expect(await refusal(join(phone, chain, { apple: token }))).toBe("admitted");
    expect(devices.list().some((d) => d.name === "iPad Pro")).toBe(false);
    // The app's retry, with the token it still holds: no tap, no new sign-in.
    expect(await refusal(join(phone, chain, { apple: token }))).toBe("admitted");
  });

  test("An approved owner device joins on its key alone, hours after its sign-in; anyone else still needs the token", async () => {
    const admin = await generateIdentity();
    host(mac, admin);
    const tokenless = (key: Identity, chain: string[] = []) =>
      account.admitJoin({ did: key.id, key: key.publicJwk, oh, join: { chain }, name: "iPhone", platform: "iphone" });
    // A server bought long after the sign-in (its token long stale): the root and chain-approved devices join, no sheet.
    nowS += 3 * 3600;
    expect(await refusal(tokenless(mac))).toBe("admitted");
    const phone = await generateIdentity();
    const chain = [await approve(mac, phone.id, oh)];
    expect(await tokenless(phone, chain)).toEqual({ joinIat: nowS });
    const recovered = await generateIdentity();
    expect(await refusal(tokenless(recovered, [await approve(admin, recovered.id, oh)]))).toBe("admitted");
    // Not approved: Apple's token, as before (approval, autoJoin and the Apple fallback all start from one).
    const stranger = await generateIdentity();
    expect(await refusal(tokenless(stranger))).toBe("bad_token");
    expect(await refusal(tokenless(stranger, [await approve(stranger, stranger.id, oh)]))).toBe("bad_token");
    log.push(await entry(mac, { op: "setting", value: { autoJoin: true } }));
    nowS += 120;
    expect(await refusal(tokenless(stranger))).toBe("bad_token");
    expect(pushed).toHaveLength(0);
  });

  test("A removed or signed-out key gets no tokenless join: back to a fresh Apple sign-in", async () => {
    host(mac);
    await devices.addRelayDevice(mac.id, "Lee's Mac", "mac", { oh, joinedVia: "account" });
    const tokenless = (key: Identity, chain: string[] = []) =>
      account.admitJoin({ did: key.id, key: key.publicJwk, oh, join: { chain }, name: "iPhone", platform: "iphone" });
    const phone = await generateIdentity();
    const chain = [await approve(mac, phone.id, oh)];
    await admitted(phone, chain);
    nowS += 5;
    log.push(await entry(mac, { op: "remove", did: phone.id })); // removed by the root
    nowS += 120;
    expect(await refusal(tokenless(phone, chain))).toBe("removed_key");
    nowS += 1;
    // A fresh sign-in after the removal and an Allow made after it.
    expect(await refusal(join(phone, [await approve(mac, phone.id, oh)]))).toBe("admitted");
    // Apple's Stop Using (account-wide): even the root needs a fresh sign-in.
    log.push(await apple.notification({ sub: SUB, type: "consent-revoked", at: nowS }));
    nowS += 120;
    expect(await refusal(tokenless(mac))).toBe("removed_key");
  });

  test("Automatic join is on until the account turns it off: a new device of the owner's Apple ID gets in", async () => {
    host(mac);
    await devices.addRelayDevice(mac.id, "Lee's Mac", "mac", { oh, joinedVia: "account" });
    expect(account.owner()?.autoJoin).toBe(true);
    expect(await refusal(join(await generateIdentity()))).toBe("admitted");
    autoJoinOff();
    expect(await refusal(join(await generateIdentity()))).toBe("approval_needed");
  });

  test("A removed device anywhere in a chain voids it for the tokenless join, whatever the links' dates", async () => {
    host(mac);
    await devices.addRelayDevice(mac.id, "Lee's Mac", "mac", { oh, joinedVia: "account" });
    const tokenless = (key: Identity, chain: string[] = []) =>
      account.admitJoin({ did: key.id, key: key.publicJwk, oh, join: { chain }, name: "iPhone", platform: "iphone" });
    const phone = await generateIdentity();
    const ipad = await generateIdentity();
    const toPhone = await approve(mac, phone.id, oh);
    const chain = [toPhone, await approve(phone, ipad.id, oh)];
    await admitted(phone, [toPhone]);
    nowS += 5;
    // The phone is removed; then it signs an approval dated before its removal (backdated).
    log.push(await entry(mac, { op: "remove", did: phone.id }));
    nowS += 120;
    const stolen = await generateIdentity();
    const backdated = await sign(
      "lm-approve",
      { oh, did: stolen.id, name: "x", platform: "iphone", by: phone.id, iat: nowS - 600, jti: crypto.randomUUID() },
      phone,
    );
    expect(await refusal(tokenless(stolen, [toPhone, backdated]))).toBe("bad_token");
    // A device it approved before its removal needs one Apple sign-in, then joins as before.
    expect(await refusal(tokenless(ipad, chain))).toBe("bad_token");
    expect(await refusal(join(ipad, chain))).toBe("admitted");
  });

  test("An entry is judged by its place in the log: a removed device's backdated entries aren't applied", async () => {
    host(mac);
    await devices.addRelayDevice(mac.id, "Lee's Mac", "mac", { oh, joinedVia: "account" });
    const phone = await generateIdentity();
    const toPhone = await approve(mac, phone.id, oh);
    await admitted(phone, [toPhone]);
    nowS += 5;
    log.push(await entry(mac, { op: "remove", did: phone.id }));
    // After its removal, dated before it: removing the Mac, turning automatic join on.
    log.push(
      await sign("lm-acctlog", { oh, iat: nowS - 60, jti: crypto.randomUUID(), chain: [toPhone], op: "remove", did: mac.id }, phone),
    );
    log.push(
      await sign(
        "lm-acctlog",
        { oh, iat: nowS - 60, jti: crypto.randomUUID(), chain: [toPhone], op: "setting", value: { autoJoin: false } },
        phone,
      ),
    );
    nowS += 120;
    await account.syncAll();
    expect(account.removedAt(oh, mac.id)).toBeUndefined();
    expect(account.owner()?.autoJoin).toBe(true);
    // Approved again after its removal, its entries count again.
    const again = await approve(mac, phone.id, oh);
    log.push(
      await sign(
        "lm-acctlog",
        { oh, iat: nowS, jti: crypto.randomUUID(), chain: [again], op: "setting", value: { autoJoin: false } },
        phone,
      ),
    );
    nowS += 120;
    await account.syncAll();
    expect(account.owner()?.autoJoin).toBe(false);
  });

  test("not the owner's account, or no owner: account_off; a log that can't be read: log_unavailable (fail closed)", async () => {
    const phone = await generateIdentity();
    hosted = {};
    expect(await refusal(join(phone))).toBe("account_off");
    host(mac);
    expect(await refusal(join(phone, [], { sub: OTHER }))).toBe("account_off");
    logUp = false;
    nowS += 120;
    expect(await refusal(join(mac))).toBe("log_unavailable");
    logUp = true;
    expect(await refusal(join(mac))).toBe("admitted");
  });

  test("a removed key comes back only with a token issued after the removal", async () => {
    host(mac);
    await devices.addRelayDevice(mac.id, "Lee's Mac", "mac", { oh, joinedVia: "account" });
    const phone = await generateIdentity();
    const chain = [await approve(mac, phone.id, oh)];
    await admitted(phone, chain);
    const token = await joinToken(phone, SUB, nowS - 1);
    nowS += 5;
    log.push(await entry(phone, { op: "remove", did: phone.id })); // Sign out, from itself
    nowS += 120;
    expect(await refusal(join(phone, chain, { apple: token }))).toBe("removed_key");
    expect(devices.list().some((d) => d.name === "iPad Pro")).toBe(false); // its record went with the entry
    nowS += 1;
    // A fresh token alone doesn't bring it back, automatic join on or not: its old chain is void, and
    // only an Allow made after its removal admits it.
    expect(account.owner()?.autoJoin).toBe(true);
    expect(await refusal(join(phone, chain))).toBe("approval_needed");
    expect(await refusal(join(phone))).toBe("approval_needed");
    expect(await refusal(join(phone, [await approve(mac, phone.id, oh)]))).toBe("admitted");
    // A removal signed by a stranger isn't applied.
    const stranger = await generateIdentity();
    log.push(await entry(stranger, { op: "remove", did: mac.id }));
    nowS += 120;
    await account.syncAll();
    expect(account.removedAt(oh, mac.id)).toBeUndefined();
  });

  test("Apple's Stop Using (an apple entry): every device of the account admitted before it goes", async () => {
    host(mac);
    await devices.addRelayDevice(mac.id, "Lee's Mac", "mac", { oh, joinedVia: "account" });
    const phone = await generateIdentity();
    await admitted(phone, [await approve(mac, phone.id, oh)]);
    // After the phone's join, whose Apple token has the real clock's iat: on a slow runner that's past nowS (CI, 2026-11-28).
    const at = Math.max(nowS, Math.floor(Date.now() / 1000)) + 1;
    log.push(await apple.notification({ sub: SUB, type: "consent-revoked", at }));
    log.push(await apple.notification({ sub: OTHER, type: "consent-revoked", at })); // not this account
    nowS = at + 119;
    await account.syncAll();
    expect(devices.accountDevices()).toEqual([]);
    expect(account.removedAt(oh, phone.id)).toBe(at);
    expect(await refusal(join(phone, [await approve(mac, phone.id, oh)], { iat: nowS - 200 }))).toBe("removed_key");
    expect(await refusal(join(phone, [await approve(mac, phone.id, oh)]))).toBe("admitted"); // signed in again since
  });

  test("hosted: a device the admin key just approved (the cloud's automatic join) is to be announced, once", async () => {
    const admin = await generateIdentity();
    host(mac, admin);
    autoJoinOff(); // the assistant's own automatic join is off: the cloud's approval alone lets it in
    await devices.addRelayDevice(mac.id, "Lee's Mac", "mac", { oh, joinedVia: "account" });
    const phone = await generateIdentity();
    const chain = [await approve(admin, phone.id, oh)];
    const joined = await join(phone, chain);
    // Announced once it's added (the relay session does), not before: a join whose session closes isn't news.
    expect(joined.announce).toBe(true);
    expect(pushed).toEqual([]);
    account.announceJoin(oh, { did: phone.id, name: "iPad Pro", platform: "iphone" });
    expect(pushed.map((p) => p.n.join)).toEqual([{ did: phone.id, name: "iPad Pro", platform: "iphone", oh, joined: true }]);
    await devices.addRelayDevice(phone.id, "iPad Pro", "iphone", { oh, joinedVia: "account", joinIat: joined.joinIat });
    // Reconnecting, with or without a token, it's no news.
    const tokenless = await account.admitJoin({
      did: phone.id,
      key: phone.publicJwk,
      oh,
      join: { chain },
      name: "iPad Pro",
      platform: "iphone",
    });
    expect(tokenless.announce).toBeUndefined();
    expect((await join(phone, chain)).announce).toBeUndefined();
    // Nor is a device that another device approved.
    const ipad = await generateIdentity();
    expect((await join(ipad, [await approve(mac, ipad.id, oh)])).announce).toBeUndefined();
    // Nor one the admin key approved long ago (another assistant of the account, a server rebuilt empty).
    const old = await generateIdentity();
    expect((await join(old, [await approve(admin, old.id, oh, nowS - 3600)])).announce).toBeUndefined();
  });

  test("hosted: the policy's owner; its first device becomes the root; the admin key approves; a forget does nothing", async () => {
    host();
    const first = await generateIdentity();
    await admitted(first);
    autoJoinOff();
    expect(account.status().owner).toMatchObject({ oh, root: first.id, hosted: true });
    const second = await generateIdentity();
    expect(await refusal(join(second))).toBe("approval_needed");
    const admin = await generateIdentity();
    hosted = { ownerHash: oh, adminKey: admin.id };
    expect(await refusal(join(second, [await approve(admin, second.id, oh)]))).toBe("admitted");
    log.push(await entry(first, { op: "forget", aid: aid.id }));
    nowS += 120;
    await account.syncAll();
    expect(account.status().owner?.oh).toBe(oh);
  });

  test("The Apple fallback: no owner device left here and the root removed, a fresh sign-in alone admits", async () => {
    host(mac);
    autoJoinOff();
    await devices.addRelayDevice(mac.id, "Lee's Mac", "mac", { oh, joinedVia: "account" });
    const phone = await generateIdentity();
    // An owner device is still here: approval needed.
    expect(await refusal(join(phone))).toBe("approval_needed");
    // The Mac is removed (signed out, from itself): none left, and the root is gone.
    nowS += 5;
    log.push(await entry(mac, { op: "remove", did: mac.id }));
    nowS += 120;
    await account.syncAll();
    expect(devices.accountDevices()).toEqual([]);
    // A guest device doesn't count as an owner device.
    const sam = await generateIdentity();
    await redeem(sam, OTHER);
    nowS += 1;
    expect(await refusal(join(phone))).toBe("admitted");
    const added = await devices.addRelayDevice(phone.id, "Lee's iPhone", "iphone", { oh, joinedVia: "account", joinIat: nowS });
    // It's the root here while the policy still names the Mac: its approvals count.
    expect(account.owner()).toMatchObject({ root: mac.id, fallbackRoot: phone.id });
    const ipad = await generateIdentity();
    expect(await refusal(join(ipad))).toBe("approval_needed");
    expect(await refusal(join(ipad, [await approve(phone, ipad.id, oh)]))).toBe("admitted");
    // The policy catches up (the cloud's new root): one root again.
    host(phone);
    expect(account.owner()).toMatchObject({ root: phone.id });
    expect(account.owner()?.fallbackRoot).toBeUndefined();
    expect(devices.get(added.id).account).toBe(oh);
  });

  test("No fallback while the root isn't removed (a lost device): the cloud names the new root or approves", async () => {
    const lost = await generateIdentity();
    host(lost);
    autoJoinOff();
    const phone = await generateIdentity();
    expect(await refusal(join(phone))).toBe("approval_needed");
    const admin = await generateIdentity();
    host(lost, admin);
    expect(await refusal(join(phone, [await approve(admin, phone.id, oh)]))).toBe("admitted");
  });

  test("An invite needs Apple's sign-in; the owner's Apple ID makes an owner device, anyone else's a guest", async () => {
    host(mac);
    const ipad = await generateIdentity();
    expect(await refusal(account.checkInvite(ipad.publicJwk, undefined))).toBe("sign_in_needed");
    expect(await refusal(account.checkInvite(ipad.publicJwk, { chain: [] }))).toBe("sign_in_needed");
    // A token for another key doesn't do.
    expect(await refusal(account.checkInvite(ipad.publicJwk, { apple: await inviteToken(mac) }))).toBe("bad_token");
    // Nor the account's sign-in token (JOIN_NONCE), nor one made for another assistant; and the
    // same goes for a join.
    const signIn = await apple.token({ sub: SUB, nonce: await joinNonce(ipad.publicJwk) });
    const elsewhere = await apple.token({ sub: SUB, nonce: await assistantNonce(ipad.publicJwk, mac.id) });
    // (While PRE_1_2_1_APPS an older app's token, made with JOIN_NONCE, still passes.)
    if (PRE_1_2_1_APPS) expect((await account.checkInvite(ipad.publicJwk, { apple: signIn })).role).toBe("owner");
    else expect(await refusal(account.checkInvite(ipad.publicJwk, { apple: signIn }))).toBe("bad_token");
    expect(await refusal(account.checkInvite(ipad.publicJwk, { apple: elsewhere }))).toBe("bad_token");
    if (!PRE_1_2_1_APPS) expect(await refusal(join(ipad, [await approve(mac, ipad.id, oh)], { apple: signIn }))).toBe("bad_token");
    const owned = await redeem(ipad);
    expect(owned).toMatchObject({ account: oh, joinedVia: "invite" });
    expect(owned.email).toBeUndefined();
    expect(account.roleOf(owned)).toBe("owner");
    const sam = await generateIdentity();
    const guest = await redeem(sam, OTHER, { email: "abc123@privaterelay.appleid.com", is_private_email: "true" });
    const samOh = await accountHash(OTHER);
    expect(guest).toMatchObject({ account: samOh, joinedVia: "invite", email: "abc123@privaterelay.appleid.com", emailPrivate: true });
    expect(account.roleOf(guest)).toBe("guest");
    expect(account.status().guests).toEqual([expect.objectContaining({ oh: samOh })]);
    expect(account.mirror().guests).toEqual([samOh]);
    // Audit 31: the guest's own invite sign-in, forwarded for the cloud to record it (the owner's isn't), then its log.
    await until(() => guestAdds.length === 1 && reads > 0);
    const [added] = guestAdds;
    expect(added!.device).toEqual(sam.publicJwk);
    const claims = (await verify("lm-guest", added!.add, { now: nowS, maxAgeSeconds: 120 })).claims;
    expect(claims).toMatchObject({ aid: aid.id, oh: samOh });
    expect(
      await refusal(
        tokens.check(added!.identityToken, { provider: "apple", nonce: await assistantNonce(sam.publicJwk, aid.id), purpose: "other" }),
      ),
    ).toBe("admitted");
    // A device paired before accounts (no account) is the owner's, as it was.
    expect(account.roleOf({})).toBe("owner");
    // A guest's Apple ID can't join through the account: per device only.
    expect(await refusal(join(await generateIdentity(), [], { sub: OTHER }))).toBe("account_off");
    // The same token, once.
    const again = await generateIdentity();
    const t = await inviteToken(again, OTHER);
    const who = await account.checkInvite(again.publicJwk, { apple: t });
    account.admitInvite((await devices.addRelayDevice(again.id, "Sam's iPad", "iphone")).id, who);
    expect(await refusal(account.checkInvite(again.publicJwk, { apple: t }))).toBe("bad_token");
  });

  test("A guest's sign-out or Apple's Stop Using unpairs that guest's device; its last one drops the account", async () => {
    host(mac);
    const [sam, samIpad] = await Promise.all([generateIdentity(), generateIdentity()]);
    const samOh = await accountHash(OTHER);
    const phone = await redeem(sam, OTHER);
    const ipad = await redeem(samIpad, OTHER);
    nowS += 2;
    // Sam's iPhone signs out (its own removal, in Sam's account's log).
    log.push(await sign("lm-acctlog", { oh: samOh, iat: nowS, jti: crypto.randomUUID(), chain: [], op: "remove", did: sam.id }, sam));
    // Sam's iPhone removing Sam's iPad isn't followed: nothing follows the guest's account but its own exits.
    log.push(await sign("lm-acctlog", { oh: samOh, iat: nowS, jti: crypto.randomUUID(), chain: [], op: "remove", did: samIpad.id }, sam));
    nowS += 120;
    await account.syncAll();
    expect(devices.list().map((d) => d.id)).not.toContain(phone.id);
    expect(devices.list().map((d) => d.id)).toContain(ipad.id);
    // Apple's Stop Using for Sam: the iPad goes too.
    log.push(await apple.notification({ sub: OTHER, type: "consent-revoked", at: nowS }));
    nowS += 120;
    await account.syncAll();
    expect(devices.list().map((d) => d.id)).not.toContain(ipad.id);
    account.dropUnusedGuests();
    expect(account.status().guests).toEqual([]);
  });

  // ---- Google (the Android app) ----

  /** Hosted on a Google account: `sub`'s. */
  const hostGoogle = async (sub: string, root?: Identity) => {
    oh = await accountHash(sub, "google");
    host(root);
  };
  const googleToken = async (key: Identity, sub: string, claims: Record<string, unknown> = {}) =>
    google.token({ sub, nonce: await assistantNonce(key.publicJwk, aid.id), iat: nowS, claims });
  const joinWith = (key: Identity, proof: { idToken?: unknown; apple?: unknown; chain?: unknown }) =>
    account.admitJoin({ did: key.id, key: key.publicJwk, oh, join: proof, name: "Pixel", platform: "iphone" });

  test("Google: the owner's account joins as an Apple one does: approval, the same token once allowed, automatic join", async () => {
    await hostGoogle(SUB, mac);
    autoJoinOff();
    await devices.addRelayDevice(mac.id, "Lee's first phone", "iphone", { oh, joinedVia: "account" });
    const phone = await generateIdentity();
    const asked = await googleToken(phone, SUB);
    expect(await refusal(joinWith(phone, { idToken: asked }))).toBe("approval_needed");
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.n.body).toBe("Pixel signed in with your Google Account and wants to join Ada. Allow?");
    nowS += 900; // allowed a while later: the token it asked with still does
    const chain = [await approve(mac, phone.id, oh)];
    expect(await refusal(joinWith(phone, { idToken: asked, chain }))).toBe("admitted");
    // Taken by this phone: never by another device, whose key its nonce isn't for anyway.
    expect(await refusal(joinWith(await generateIdentity(), { idToken: asked }))).toBe("not_fresh");
    // An approved phone reconnects on its key alone.
    expect(await refusal(joinWith(phone, { chain }))).toBe("admitted");
    log.push(await entry(mac, { op: "setting", value: { autoJoin: true } }));
    nowS += 120;
    const tablet = await generateIdentity();
    expect(await refusal(joinWith(tablet, { idToken: await googleToken(tablet, SUB) }))).toBe("admitted");
  });

  test("Google: the account's first phone becomes the root here", async () => {
    await hostGoogle(SUB);
    const phone = await generateIdentity();
    expect(await refusal(joinWith(phone, { idToken: await googleToken(phone, SUB) }))).toBe("admitted");
    expect(account.owner()?.root).toBe(phone.id);
  });

  test("Google and Apple accounts are separate, even with the same sub: neither joins the other's assistant", async () => {
    const phone = await generateIdentity();
    host(); // Lee's Apple account
    expect(await refusal(joinWith(phone, { idToken: await googleToken(phone, SUB) }))).toBe("wrong_account");
    await hostGoogle(SUB);
    expect(await refusal(joinWith(phone, { apple: await joinToken(phone) }))).toBe("wrong_account");
    expect(await refusal(joinWith(phone, { idToken: await joinToken(phone) }))).toBe("wrong_account");
    // `apple` takes Apple's only, whatever the token says it is.
    expect(await refusal(joinWith(phone, { apple: await googleToken(phone, SUB) }))).toBe("bad_token");
  });

  test("Google: refused without this assistant's nonce, or with no token, or one that says it's neither's", async () => {
    await hostGoogle(SUB);
    const phone = await generateIdentity();
    const withNonce = (nonce: string) => google.token({ sub: SUB, nonce, iat: nowS });
    // The account's sign-in token never joins an assistant: no older Android app needs it to (PRE_1_2_1_APPS is Apple's).
    expect(await refusal(joinWith(phone, { idToken: await withNonce(await joinNonce(phone.publicJwk)) }))).toBe("bad_token");
    expect(await refusal(joinWith(phone, { idToken: await withNonce(await assistantNonce(phone.publicJwk, mac.id)) }))).toBe("bad_token");
    for (const idToken of ["", "nonsense", null, 7, {}, await googleToken(phone, SUB, { iss: "https://evil.example" })])
      expect(await refusal(joinWith(phone, { idToken }))).toBe("bad_token");
    expect(await refusal(account.checkInvite(phone.publicJwk, { idToken: "nonsense" }))).toBe("bad_token");
    expect(await refusal(account.checkInvite(phone.publicJwk, { idToken: null }))).toBe("sign_in_needed");
  });

  test("Google: a guest redeems an invite; the cloud is given its token; only a verified email is shown", async () => {
    host(mac); // an Apple owner's assistant
    const samOh = await accountHash(OTHER, "google");
    const redeemGoogle = async (key: Identity, claims: Record<string, unknown> = {}) => {
      const idToken = await googleToken(key, OTHER, claims);
      const who = await account.checkInvite(key.publicJwk, { idToken });
      const device = await devices.addRelayDevice(key.id, "Sam's Pixel", "iphone");
      account.admitInvite(device.id, who);
      expect(await refusal(account.checkInvite(key.publicJwk, { idToken }))).toBe("bad_token"); // once
      return { idToken, device: devices.get(device.id) };
    };
    const sam = await generateIdentity();
    const { idToken, device } = await redeemGoogle(sam);
    expect(device).toMatchObject({ account: samOh, joinedVia: "invite", email: "sam@example.com" });
    expect(device.emailPrivate).toBeUndefined();
    expect(account.roleOf(device)).toBe("guest");
    await until(() => guestAdds.length === 1);
    expect(guestAdds[0]).toMatchObject({ identityToken: idToken, device: sam.publicJwk });
    expect((await redeemGoogle(await generateIdentity(), { email_verified: false })).device.email).toBeUndefined();
    // The owner's own Google Account makes an owner device.
    await hostGoogle(OTHER);
    const own = await generateIdentity();
    expect((await account.checkInvite(own.publicJwk, { idToken: await googleToken(own, OTHER) })).role).toBe("owner");
  });

  test("Google: a guest's phone signing out leaves; a Google-signed log entry removes no one", async () => {
    host(mac);
    const samOh = await accountHash(OTHER, "google");
    const [sam, tablet] = await Promise.all([generateIdentity(), generateIdentity()]);
    for (const key of [sam, tablet]) {
      const who = await account.checkInvite(key.publicJwk, { idToken: await googleToken(key, OTHER) });
      account.admitInvite((await devices.addRelayDevice(key.id, "Sam's", "iphone")).id, who);
    }
    await account.syncAll();
    nowS += 2;
    log.push(await sign("lm-acctlog", { oh: samOh, iat: nowS, jti: crypto.randomUUID(), chain: [], op: "remove", did: sam.id }, sam));
    const events = JSON.stringify({ type: "account-delete", sub: OTHER, event_time: nowS * 1000 });
    log.push(await google.token({ sub: OTHER, nonce: "n", iat: nowS, claims: { events } }));
    await account.syncAll();
    const left = devices.accountDevices().map((d) => devices.didOf(d.deviceId));
    expect(left).toEqual([tablet.id]);
  });
});

describe("the cloud's vectors", () => {
  const vNow = () => V.now * 1000;
  const vTokens = () =>
    new IdentityTokens({
      db: openDatabase(":memory:"),
      apple: { keysUrl: () => APPLE_KEYS, audiences: () => V.audiences },
      google: { keysUrl: () => GOOGLE_KEYS, audiences: () => G.audiences, androidClients: () => G.authorizedParties },
      maxAgeSeconds: () => V.tokenMaxAgeSeconds,
      fetch: (async (url: string) => Response.json(url === GOOGLE_KEYS ? G.googleJwks : V.appleJwks)) as unknown as typeof fetch,
      now: vNow,
    });

  test("the nonces and the account hash", async () => {
    expect(await joinNonce(V.device.publicJwk)).toBe(V.joinNonce);
    expect(await assistantNonce(V.device.publicJwk, V.assistant.aid)).toBe(V.assistantNonce);
    expect(await accountHash(V.sub)).toBe(V.oh);
  });

  for (const c of V.tokens)
    test(`Apple's token: ${c.name}`, async () => {
      const got = await vTokens()
        .check(c.token, { provider: "apple", nonce: V.joinNonce, oh: V.oh, purpose: "vector" })
        .then(
          () => "ok",
          (e: unknown) => (e instanceof AccountRefusal ? e.code : String(e)),
        );
      expect(got).toBe(c.expect);
    });

  test("Google: the nonces and the account hash, never an Apple account's", async () => {
    expect(await joinNonce(G.device.publicJwk)).toBe(G.joinNonce);
    expect(await assistantNonce(G.device.publicJwk, G.assistant.aid)).toBe(G.assistantNonce);
    expect(await accountHash(G.sub, "google")).toBe(G.oh);
    expect(await accountHash(G.sub)).toBe(G.appleOh);
  });

  for (const c of G.tokens)
    test(`Google's token: ${c.name}`, async () => {
      const want = { provider: "google" as const, nonce: G.joinNonce, oh: G.oh, purpose: "vector" };
      expect(G.now).toBe(V.now); // the clock of vTokens
      expect((await refusal(vTokens().check(c.token, want))).replace("admitted", "ok")).toBe(c.expect);
    });

  test("the join (lm-join) admits its device for the account", async () => {
    const gate = new RelayGate({
      identity: { id: V.assistant.aid } as Identity,
      db: openDatabase(":memory:"),
      devices: { byDid: () => undefined },
      onAccount: (oh) => oh === V.oh,
    });
    expect(await gate.admit(V.device.did, { join: V.join.jws }, V.now)).toEqual({ ok: true, join: V.oh });
  });

  for (const c of V.chain.cases)
    test(`the chain: ${c.name}`, async () => {
      const removals = c.removals as Record<string, number>;
      const ok = await chainApproves(c.chain, {
        oh: V.oh,
        root: V.chain.root,
        did: c.did,
        removedAt: (d) => removals[d],
        strict: (c as { strict?: boolean }).strict,
        nowSeconds: V.now,
      });
      expect(ok).toBe(c.valid);
    });

  // `forget` was a self-hosted assistant's (a hosted one is removed by an admin): no longer applied.
  for (const c of V.log.filter((c) => !c.name.includes("forgets")))
    test(`the log: ${c.name}`, async () => {
      const db = openDatabase(":memory:");
      const devices = new DeviceRegistry(db, new EventHub(db));
      const account = new Account({
        db,
        devices,
        identity: { id: V.assistant.aid } as Identity,
        tokens: vTokens(),
        settings: () => ({}),
        hosted: () => ({ ownerHash: V.oh }),
        cloudUrl: () => "https://accounts.test",
        assistantName: () => "Ada",
        now: vNow,
      });
      db.query("INSERT INTO account_trust (oh, role, root, set_at) VALUES (?, 'owner', ?, ?)").run(V.oh, V.chain.root, V.now - 3600);
      const before = JSON.stringify([db.query("SELECT * FROM account_trust").all(), db.query("SELECT * FROM account_removals").all()]);
      await account.apply(V.oh, c.jws);
      const after = JSON.stringify([db.query("SELECT * FROM account_trust").all(), db.query("SELECT * FROM account_removals").all()]);
      expect(after !== before).toBe(c.accepted);
    });
});
