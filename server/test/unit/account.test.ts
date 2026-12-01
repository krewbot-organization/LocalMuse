// The KrewBot account at an assistant (the cloud's apple-sign-in-spec.md §2–§8): Apple's identity tokens checked
// against a stand-in Apple key, the approval chain, joins, dated removals, the account log and code grants; and the
// cloud's vectors (protocol/fixtures/cloud/apple-join.json, its vectors/apple-join.json byte for byte).
import { beforeEach, describe, expect, test } from "bun:test";
import { Account } from "../../src/account/account.ts";
import { AccountRefusal, accountHash, AppleTokens, joinNonce } from "../../src/account/apple.ts";
import { chainApproves } from "../../src/account/chain.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { DeviceRegistry } from "../../src/devices/device-registry.ts";
import type { PublicJwk } from "../../src/protocol/http.ts";
import type { Notice } from "../../src/push/notifier.ts";
import { generateIdentity, sign, type Identity } from "../../src/relay/signed.ts";
import { fakeAppleId } from "../support/fake-apple-id.ts";
import { RelayGate } from "../../src/relay/gate.ts";
import V from "../../../protocol/fixtures/cloud/apple-join.json";

const SUB = "001234.lee";
const OTHER = "009999.sam";
let nowS = Math.floor(Date.now() / 1000);
const now = () => nowS * 1000;

const refusal = (p: Promise<unknown>) =>
  p.then(
    () => "admitted",
    (e: unknown) => (e instanceof AccountRefusal ? e.code : String(e)),
  );

let apple: Awaited<ReturnType<typeof fakeAppleId>>;
let tokens: AppleTokens;
let tokensDb: ReturnType<typeof openDatabase>;

beforeEach(async () => {
  tokensDb = openDatabase(":memory:");
  nowS = Math.floor(Date.now() / 1000);
  apple = await fakeAppleId();
  tokens = new AppleTokens({
    db: tokensDb,
    keysUrl: () => "https://apple.test/keys",
    audiences: () => ["com.krewbot.ios"],
    maxAgeSeconds: () => 600,
    fetch: apple.fetch,
    now,
  });
});

describe("Apple's identity token (§2)", () => {
  test("a fresh token for this key and account is accepted once per purpose", async () => {
    const key = await generateIdentity();
    const nonce = await joinNonce(key.publicJwk);
    const jwt = await apple.token({ sub: SUB, nonce, iat: nowS });
    const t = await tokens.check(jwt, { nonce, oh: await accountHash(SUB), purpose: "join" });
    expect(t.oh).toBe(await accountHash(SUB));
    tokens.use(t, "join");
    expect(await refusal(tokens.check(jwt, { nonce, purpose: "join" }))).toBe("bad_token"); // replay
    expect((await tokens.check(jwt, { nonce, purpose: "grant" })).sub).toBe(SUB); // another purpose
  });

  test("a token taken stays taken across a restart (the same database), until it'd be too old anyway", async () => {
    const key = await generateIdentity();
    const nonce = await joinNonce(key.publicJwk);
    const jwt = await apple.token({ sub: SUB, nonce, iat: nowS });
    tokens.use(await tokens.check(jwt, { nonce, purpose: "join" }), "join");
    const again = new AppleTokens({
      db: tokensDb,
      keysUrl: () => "k",
      audiences: () => ["com.krewbot.ios"],
      maxAgeSeconds: () => 600,
      fetch: apple.fetch,
      now,
    });
    expect(await refusal(again.check(jwt, { nonce, purpose: "join" }))).toBe("bad_token");
    const t = await again.check(jwt, { nonce, purpose: "grant" });
    again.use(t, "grant");
    expect(() => tokens.use(t, "grant")).toThrow("used already"); // two racing uses: only one takes it
    expect(tokensDb.query("SELECT COUNT(*) AS n FROM account_spent").get()).toEqual({ n: 2 });
    nowS += 3600; // past its window: pruned on the next take
    tokens.use(await again.check(await apple.token({ sub: SUB, nonce, iat: nowS }), { nonce, purpose: "join" }), "join");
    expect(tokensDb.query("SELECT COUNT(*) AS n FROM account_spent").get()).toEqual({ n: 1 });
  });

  test("refused: no nonce, another key's nonce, the wrong aud, stale, expired, another account", async () => {
    const key = await generateIdentity();
    const nonce = await joinNonce(key.publicJwk);
    const want = { nonce, oh: await accountHash(SUB), purpose: "join" };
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
    await tokens.check(await apple.token({ sub: SUB, nonce }), { nonce, purpose: "a" });
    expect(apple.fetched).toBe(1);
    await apple.rotate("k2");
    await tokens.check(await apple.token({ sub: SUB, nonce }), { nonce, purpose: "b" });
    expect(apple.fetched).toBe(2);
    expect(await refusal(tokens.check(await apple.token({ sub: SUB, nonce, kid: "nope" }), { nonce, purpose: "c" }))).toBe("bad_token");
    expect(apple.fetched).toBe(3);
  });
});

/** lm-approve: `by` approves `did` on account `oh`. */
const approve = (by: Identity, did: string, oh: string, iat = nowS) =>
  sign("lm-approve", { oh, did, name: "iPad", platform: "iphone", by: by.id, iat, jti: crypto.randomUUID() }, by);

describe("the approval chain (§4)", () => {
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
    // Hosted only: the admin key may start a chain (D183).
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
  let hosted: { ownerHash?: string; root?: string; adminKey?: string; purchase?: true } | undefined;
  let mac: Identity;

  const joinToken = async (key: Identity, sub = SUB, iat = nowS) => apple.token({ sub, nonce: await joinNonce(key.publicJwk), iat });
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
    hosted = undefined;
    account = new Account({
      db,
      devices,
      identity: aid,
      tokens,
      settings: () => ({}),
      hosted: () => hosted,
      cloudUrl: () => "https://accounts.test",
      relayUrl: () => "wss://relay.test",
      assistantName: () => "Ada",
      push: (to, n) => void pushed.push({ to, n }),
      now,
      fetch: (async (_url: string, init: RequestInit) => {
        reads++;
        if (!logUp) return new Response("down", { status: 503 });
        const { after } = JSON.parse(String(init.body)) as { after?: string };
        const from = after ? Number(after) : 0;
        return Response.json({ entries: log.slice(from), cursor: String(log.length) });
      }) as unknown as typeof fetch,
    });
  });

  const bind = async (chain: string[] = [], sub = SUB) =>
    account.setOwner(await apple.token({ sub, nonce: await joinNonce(mac.publicJwk) }), chain, mac.publicJwk);

  test("owner binding: the Mac's own sign-in token (JOIN_NONCE of its key, D185); the host Mac is the root", async () => {
    // Another key's nonce (here the assistant's) won't do.
    expect(await refusal(account.setOwner(await apple.token({ sub: SUB, nonce: await joinNonce(aid.publicJwk) }), [], mac.publicJwk))).toBe(
      "bad_token",
    );
    const s = await bind();
    expect(s.owner).toMatchObject({ oh, root: mac.id });
    expect(s.devices).toEqual([expect.objectContaining({ oh, joinedVia: "host" })]);
  });

  test("join: the root and chained devices get in; others wait for approval (one card each); autoJoin lets them in", async () => {
    await bind();
    const phone = await generateIdentity();
    expect(await refusal(join(phone))).toBe("approval_needed");
    expect(await refusal(join(phone))).toBe("approval_needed");
    expect(pushed).toHaveLength(1);
    expect(pushed[0]!.n).toMatchObject({ kind: "account-join", collapseId: `join:${phone.id.slice(0, 16)}`, join: { did: phone.id, oh } });
    // Approved meanwhile: it comes back with its chain and the token it asked with, minutes later (D184).
    const asked = await joinToken(phone);
    expect(await refusal(join(phone, [], { apple: asked }))).toBe("approval_needed");
    nowS += 900;
    expect(await refusal(join(phone, [await approve(mac, phone.id, oh)], { apple: asked }))).toBe("admitted");
    expect(await refusal(join(phone, [await approve(mac, phone.id, oh)], { apple: asked }))).toBe("not_fresh"); // its wait is over
    // The setting on (a signed entry from an approved device): no chain needed, and the others hear of it (D162).
    log.push(await entry(mac, { op: "setting", value: { autoJoin: true } }));
    nowS += 120; // the log is synced again before the next join
    const ipad = await generateIdentity();
    pushed = [];
    await devices.addRelayDevice(phone.id, "iPhone", "iphone", { oh, joinedVia: "account" });
    expect(await refusal(join(ipad))).toBe("admitted");
    expect(pushed[0]!.n.join).toMatchObject({ did: ipad.id, joined: true });
  });

  test("not the owner's account, or no owner: account_off; a log that can't be read: log_unavailable (fail closed)", async () => {
    const phone = await generateIdentity();
    expect(await refusal(join(phone))).toBe("account_off");
    await bind();
    expect(await refusal(join(phone, [], { sub: OTHER }))).toBe("account_off");
    logUp = false;
    nowS += 120;
    expect(await refusal(join(mac))).toBe("log_unavailable");
    logUp = true;
    expect(await refusal(join(mac))).toBe("admitted");
  });

  test("a removed key comes back only with a token issued after the removal (D181)", async () => {
    await bind();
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
    expect(await refusal(join(phone, chain))).toBe("admitted");
    // A removal signed by a stranger isn't applied.
    const stranger = await generateIdentity();
    log.push(await entry(stranger, { op: "remove", did: mac.id }));
    nowS += 120;
    await account.syncAll();
    expect(account.removedAt(oh, mac.id)).toBeUndefined();
  });

  test("Apple's Stop Using (an apple entry): every device of the account admitted before it goes", async () => {
    await bind();
    const phone = await generateIdentity();
    await admitted(phone, [await approve(mac, phone.id, oh)]);
    // After the phone's join, whose Apple token has the real clock's iat: on a slow runner that's past nowS (CI, 2026-11-28).
    const at = Math.max(nowS, Math.floor(Date.now() / 1000)) + 1;
    log.push(await apple.notification({ sub: SUB, type: "consent-revoked", at }));
    log.push(await apple.notification({ sub: OTHER, type: "consent-revoked", at })); // not this account
    nowS = at + 119;
    await account.syncAll();
    expect(devices.accountDevices().map((d) => d.joinedVia)).toEqual(["host"]);
    expect(account.removedAt(oh, phone.id)).toBe(at);
    expect(await refusal(join(phone, [await approve(mac, phone.id, oh)], { iat: nowS - 200 }))).toBe("removed_key");
    expect(await refusal(join(phone, [await approve(mac, phone.id, oh)]))).toBe("admitted"); // signed in again since
  });

  test("Forget (D177): the owner is cleared and account joins stop; code-paired devices stay", async () => {
    await bind();
    const phone = await generateIdentity();
    await admitted(phone, [await approve(mac, phone.id, oh)]);
    log.push(await entry(mac, { op: "forget", aid: aid.id }));
    nowS += 120;
    await account.syncAll();
    expect(account.status()).toMatchObject({ forgotten: true, guests: [] });
    expect(account.status().owner).toBeUndefined();
    expect(devices.list().map((d) => d.name)).toEqual(["This Mac"]);
    expect(await refusal(join(mac))).toBe("account_off");
  });

  test("a new owner account removes the devices that joined through the old one (D175)", async () => {
    await bind();
    const phone = await generateIdentity();
    await admitted(phone, [await approve(mac, phone.id, oh)]);
    await bind([], OTHER);
    expect(account.status().owner?.oh).toBe(await accountHash(OTHER));
    expect(devices.list().map((d) => d.name)).toEqual(["This Mac"]);
  });

  test("a code pairing on a signed-in device grants its account: a guest (D182), or merged into the owner's (D178)", async () => {
    await bind();
    const sam = await generateIdentity();
    const paired = await devices.addRelayDevice(sam.id, "Sam's iPhone", "iphone");
    expect(await account.grant(paired.id, sam.id, sam.publicJwk, { apple: await joinToken(sam, OTHER) })).toBeUndefined();
    const samOh = await accountHash(OTHER);
    expect(account.status().guests).toEqual([expect.objectContaining({ oh: samOh, root: sam.id })]);
    expect(devices.get(paired.id)).toMatchObject({ account: samOh, joinedVia: "code-grant" });
    expect(account.mirror().guests).toEqual([samOh]);
    // Sam's phone puts the share on Sam's account (D185): place "shared", Sam's hash; never an account not here.
    const { verify } = await import("../../src/relay/signed.ts");
    const { claims } = await verify("lm-acctadd", await account.registration(samOh), { now: nowS, id: aid.id });
    expect(claims).toMatchObject({ aid: aid.id, oh: samOh, place: "shared" });
    expect(await refusal(account.registration(await accountHash("009.nobody")))).toBe("account_off");
    // Sam's iPad, approved by Sam's iPhone, joins through Sam's account.
    const samIpad = await generateIdentity();
    expect(await refusal(join(samIpad, [await approve(sam, samIpad.id, samOh)], { sub: OTHER }))).toBe("admitted");
    // A grant whose token isn't for its key: refused, the pairing stands.
    const lee = await generateIdentity();
    const leePaired = await devices.addRelayDevice(lee.id, "Lee's iPad", "iphone");
    expect(await account.grant(leePaired.id, lee.id, lee.publicJwk, { apple: await joinToken(sam) })).toBe("bad_token");
    // The owner's own account: merged.
    expect(await account.grant(leePaired.id, lee.id, lee.publicJwk, { apple: await joinToken(lee) })).toBeUndefined();
    expect(devices.get(leePaired.id)).toMatchObject({ account: oh, joinedVia: "code-grant" });
    // The owner removes Sam's account: all its devices go.
    account.removeGuest(samOh);
    expect(account.status().guests).toEqual([]);
    expect(devices.list().map((d) => d.name)).toEqual(["This Mac", "Lee's iPad"]);
  });

  test("hosted: the policy's owner; its first device becomes the root; the admin key approves; no forget", async () => {
    hosted = { ownerHash: oh };
    expect(await refusal(bind())).toBe("account_off");
    const first = await generateIdentity();
    await admitted(first);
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

  test("D190: a purchase-made account (no Apple ID): the root and chained devices get in by their key; nothing else", async () => {
    const poh = await accountHash("purchase:2000000000000001");
    const [first, second, stranger, admin] = await Promise.all([
      generateIdentity(),
      generateIdentity(),
      generateIdentity(),
      generateIdentity(),
    ]);
    hosted = { ownerHash: poh, root: first.id, adminKey: admin.id, purchase: true };
    const tokenless = (key: Identity, chain: string[] = []) =>
      account.admitJoin({ did: key.id, key: key.publicJwk, oh: poh, join: { chain }, name: "iPhone", platform: "iphone" });
    // The root (the cloud wrote it into the policy), with no token at all.
    expect(await refusal(tokenless(first))).toBe("admitted");
    await devices.addRelayDevice(first.id, "iPhone", "iphone", { oh: poh, joinedVia: "account" });
    // Another key: waits for approval (a card on the root), even with autoJoin on.
    log.push(
      await sign(
        "lm-acctlog",
        { oh: poh, iat: nowS, jti: crypto.randomUUID(), chain: [], op: "setting", value: { autoJoin: true } },
        first,
      ),
    );
    nowS += 120;
    expect(await refusal(tokenless(stranger))).toBe("approval_needed");
    expect(pushed.at(-1)!.n.join).toMatchObject({ did: stranger.id, oh: poh });
    // Approved by the root, or by the cloud's admin key (a restore on a new iPhone, D190): in, and the account's
    // devices here hear of it.
    expect(await refusal(tokenless(second, [await approve(first, second.id, poh)]))).toBe("admitted");
    pushed = [];
    expect(await refusal(tokenless(stranger, [await approve(admin, stranger.id, poh)]))).toBe("admitted");
    expect(pushed.at(-1)!.n.join).toMatchObject({ did: stranger.id, joined: true });
    // A chain for another account, or a removed key, doesn't do.
    const other = await generateIdentity();
    expect(await refusal(tokenless(other, [await approve(first, other.id, oh)]))).toBe("approval_needed");
    log.push(await sign("lm-acctlog", { oh: poh, iat: nowS, jti: crypto.randomUUID(), chain: [], op: "remove", did: second.id }, first));
    nowS += 120;
    await account.syncAll();
    expect(await refusal(tokenless(second, [await approve(first, second.id, poh)]))).toBe("removed_key");
  });

  test("D190: without the purchase mark, a hosted account still needs Apple's token", async () => {
    const first = await generateIdentity();
    hosted = { ownerHash: oh, root: first.id };
    expect(
      await refusal(
        account.admitJoin({ did: first.id, key: first.publicJwk, oh, join: { chain: [] }, name: "iPhone", platform: "iphone" }),
      ),
    ).toBe("bad_token");
  });

  test("registration: an lm-acctadd for the accounts service, signed by this assistant", async () => {
    await bind();
    const { verify } = await import("../../src/relay/signed.ts");
    const { claims } = await verify("lm-acctadd", await account.registration(), { now: nowS, id: aid.id });
    expect(claims).toMatchObject({ aid: aid.id, oh, name: "Ada", relayUrl: "wss://relay.test", place: "mac" });
    expect(reads).toBeGreaterThan(0);
    expect(account.status().publicJwk).toEqual(aid.publicJwk as PublicJwk);
  });
});

describe("the cloud's vectors (apple-sign-in-spec §11)", () => {
  const vNow = () => V.now * 1000;
  const vTokens = () =>
    new AppleTokens({
      db: openDatabase(":memory:"),
      keysUrl: () => "https://apple.test/keys",
      audiences: () => V.audiences,
      maxAgeSeconds: () => V.tokenMaxAgeSeconds,
      fetch: (async () => Response.json(V.appleJwks)) as unknown as typeof fetch,
      now: vNow,
    });

  test("the nonces and the account hash", async () => {
    expect(await joinNonce(V.device.publicJwk)).toBe(V.joinNonce);
    expect(await accountHash(V.sub)).toBe(V.oh);
  });

  for (const c of V.tokens)
    test(`Apple's token: ${c.name}`, async () => {
      const got = await vTokens()
        .check(c.token, { nonce: V.joinNonce, oh: V.oh, purpose: "vector" })
        .then(
          () => "ok",
          (e: unknown) => (e instanceof AccountRefusal ? e.code : String(e)),
        );
      expect(got).toBe(c.expect);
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
        nowSeconds: V.now,
      });
      expect(ok).toBe(c.valid);
    });

  for (const c of V.log)
    test(`the log: ${c.name}`, async () => {
      const db = openDatabase(":memory:");
      const devices = new DeviceRegistry(db, new EventHub(db));
      const account = new Account({
        db,
        devices,
        identity: { id: V.assistant.aid } as Identity,
        tokens: vTokens(),
        settings: () => ({}),
        hosted: () => undefined,
        cloudUrl: () => "https://accounts.test",
        relayUrl: () => undefined,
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
