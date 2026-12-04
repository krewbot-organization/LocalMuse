// The KrewBot account at a running server (the cloud's apple-sign-in-spec.md §5, D192–D196): a self-hosted assistant
// is on no account (D193): no owner, every paired device equal; a code pairing from a signed-in device just pairs.
// Hosted (its account given as a policy would), through the relay (RELAY_DIR): an invite is redeemed signed in
// with Apple (D196): the owner's Apple ID makes an owner device, another a guest, refused what only the owner does;
// and, through a relay that knows lm-join (localmuse-relay PROTOCOL.md "Join"), the owner's device joins once
// approved. Apple's keys and the account log are local stand-ins.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { accountHash, assistantNonce, joinNonce } from "../../src/account/apple.ts";
import type { LocalMuseClient } from "../../src/client/client.ts";
import { recentProblems } from "../../src/core/log.ts";
import type { PublicJwk } from "../../src/protocol/http.ts";
import { generateIdentity, sign, type Identity } from "../../src/relay/signed.ts";
import { fakeAppleId } from "../support/fake-apple-id.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { RelayDevice } from "../support/relay-device.ts";

const RELAY_DIR = process.env.RELAY_DIR ?? resolve(import.meta.dir, "../../../../localmuse-relay");
const haveRelay = existsSync(join(RELAY_DIR, "src/bun.ts"));
// Only a relay that forwards joins (its lm-join kind).
const relayJoins = (() => {
  try {
    return readFileSync(join(RELAY_DIR, "src/signed.ts"), "utf8").includes("lm-join") && existsSync(join(RELAY_DIR, "src/bun.ts"));
  } catch {
    return false;
  }
})();

const LEE = "001234.lee";
const SAM = "009999.sam";
let t: TestServer;
let apple: Awaited<ReturnType<typeof fakeAppleId>>;
let cloud: ReturnType<typeof Bun.serve>;
let phone: LocalMuseClient;
let mac: Identity;
let oh: string;
const logEntries: string[] = [];

async function until<T>(what: string, f: () => Promise<T | undefined> | T | undefined, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) {
    const v = await f();
    if (v !== undefined && v !== false) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}

const now = () => Math.floor(Date.now() / 1000);
type AccountInternals = {
  d: {
    identity: Identity;
    hosted: () => { ownerHash?: string; root?: string } | undefined;
    db: { query(q: string): { run(...a: unknown[]): unknown } };
  };
};
const internals = () => t.app.services.account as unknown as AccountInternals;
const aidKey = () => internals().d.identity.publicJwk;
/** The account a hosted assistant's policy would give it (D193): this server stays on the relay the Mac's way. */
const hostOn = (policy: { ownerHash?: string; root?: string } | undefined) => {
  internals().d.hosted = () => policy;
};
/** The account turned automatic join off (D241: on until it does). */
const autoJoinOff = (account: string) =>
  internals()
    .d.db.query(
      "INSERT INTO account_trust (oh, role, set_at, auto_join, auto_join_iat) VALUES (?, 'owner', ?, 0, 1) ON CONFLICT(oh) DO UPDATE SET auto_join = 0, auto_join_iat = 1",
    )
    .run(account, now());

beforeAll(async () => {
  apple = await fakeAppleId();
  cloud = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const url = new URL(req.url);
      if (url.pathname === "/keys") return apple.fetch(req);
      if (url.pathname === "/v1/account/log") {
        const { after } = (await req.json()) as { after?: string };
        return Response.json({ entries: logEntries.slice(Number(after ?? 0)), cursor: String(logEntries.length) });
      }
      return new Response("no", { status: 404 });
    },
  });
  t = await startTestServer();
  const file = join(t.dirs.dataDir, "settings.json");
  const base = `http://127.0.0.1:${cloud.port}`;
  writeFileSync(
    file,
    JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), cloud: { url: base }, account: { appleKeysUrl: `${base}/keys` } }, null, 2),
  );
  const devices = t.app.services.devices as unknown as {
    addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string }>;
  };
  phone = await t.connect(t.baseUrl, (await devices.addDevice("Lee's iPhone", "iphone", false)).token);
  mac = await generateIdentity();
  oh = await accountHash(LEE);
  await until("the settings", () => t.app.services.settings.file.value.account?.appleKeysUrl !== undefined);
}, 30_000);
afterAll(async () => {
  await t?.stop();
  cloud?.stop(true);
}, 30_000);

describe("self-hosted: on no account (D193)", () => {
  test("no owner and no account methods; any paired device makes codes and removes devices; no roles", async () => {
    const s = await t.host.call("account.status", {});
    expect(s.owner).toBeUndefined();
    expect(s).toMatchObject({ guests: [], devices: [], log: [] });
    expect(s.publicJwk).toEqual(aidKey() as PublicJwk);
    await expect(phone.call("account.status", {})).rejects.toThrow("Only the machine running KrewBot");
    // account.setOwner and the rest are gone (old Mac apps get "method not found").
    await expect((phone.call as (m: string, p: object) => Promise<unknown>)("account.setOwner", {})).rejects.toThrow();
    // The iPhone makes a code (D193: not only the host, not only an "owner"), and removes another device.
    expect((await phone.call("pairing.create", {})).code).toBeTruthy();
    const devices = t.app.services.devices;
    const other = await devices.pair((await devices.createPairingCode()).code, "Old iPad", "iphone");
    // Even one with an account from before D193 counts as nothing special.
    devices.setAccount(other.device.id, { oh: await accountHash(SAM), joinedVia: "code-grant" });
    const listed = (await phone.call("devices.list", {})).devices;
    expect(listed.every((d) => d.role === undefined && d.shared === undefined)).toBe(true);
    await phone.call("devices.remove", { deviceId: other.device.id });
    expect((await t.host.call("devices.list", {})).devices.some((d) => d.id === other.device.id)).toBe(false);
    expect(phone.contractViolations).toEqual([]);
  });
});

describe.skipIf(!haveRelay)("invites through the relay (D193, D196)", () => {
  let relay: { url: string; stop(): void };
  let aid: string;
  beforeAll(async () => {
    const { startRelay } = await import(join(RELAY_DIR, "src/bun.ts"));
    const { FakeTurn } = await import(join(RELAY_DIR, "src/turn.ts"));
    relay = startRelay({ port: 0, turn: new FakeTurn() });
    const file = join(t.dirs.dataDir, "settings.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), relay: { url: relay.url } }, null, 2));
    await until("the link", async () => (await t.host.call("relay.status", {})).link === "ready");
    aid = (await t.host.call("relay.status", {})).aid;
  }, 30_000);
  afterAll(() => {
    hostOn(undefined);
    relay?.stop();
  });

  const keyOf = (d: RelayDevice) => (d as unknown as { identity: Identity }).identity;
  const redeem = async (device: RelayDevice, name: string, grant?: { apple: string }) =>
    device
      .connect(relay.url, aid, await t.app.services.relayGate.issueTicket(), { name, platform: "iphone", ...(grant ? { grant } : {}) })
      .then(
        (c) => c,
        (e: { code?: string }) => e.code ?? String(e),
      );

  test("self-hosted: a code pairing from a device signed in with Apple just pairs; no account is recorded", async () => {
    const ipad = await RelayDevice.create();
    const c = await redeem(ipad, "Lee's iPad", { apple: await apple.token({ sub: LEE, nonce: await joinNonce(keyOf(ipad).publicJwk) }) });
    if (typeof c === "string") throw new Error(c);
    expect(c.grant).toBeUndefined();
    const { devices } = await t.host.call("devices.list", {});
    expect(devices.find((d) => d.id === c.deviceId)?.account).toBeUndefined();
    c.close();
  });

  test("hosted: an invite needs Sign in with Apple; the owner's Apple ID makes an owner device, another a guest", async () => {
    hostOn({ ownerHash: oh });
    // Signed out: refused before the code is spent, so the same code works once signed in.
    const ipad = await RelayDevice.create();
    const ticket = await t.app.services.relayGate.issueTicket();
    const tryWith = (grant?: { apple: string }) =>
      ipad.connect(relay.url, aid, ticket, { name: "Lee's iPad", platform: "iphone", ...(grant ? { grant } : {}) }).then(
        (c) => c,
        (e: { code?: string }) => e.code ?? String(e),
      );
    expect(await tryWith()).toBe("sign_in_needed");
    // A token for another key: refused bad_token, and the log says which check (never the token).
    const other = await assistantNonce(keyOf(await RelayDevice.create()).publicJwk, aid);
    expect(await tryWith({ apple: await apple.token({ sub: LEE, nonce: other }) })).toBe("bad_token");
    expect(recentProblems().some((l) => l.includes("relay session refused") && l.includes('"detail":"nonce"'))).toBe(true);
    const owned = await tryWith({ apple: await apple.token({ sub: LEE, nonce: await assistantNonce(keyOf(ipad).publicJwk, aid) }) });
    if (typeof owned === "string") throw new Error(owned);
    expect(owned.grant).toBe("ok");
    // Sam, signed in with another Apple ID: a guest, its Apple email kept for the owner's devices.
    const sam = await RelayDevice.create();
    const guest = await redeem(sam, "Sam's iPhone", {
      apple: await apple.token({ sub: SAM, nonce: await assistantNonce(keyOf(sam).publicJwk, aid), email: "sam@example.com" }),
    });
    if (typeof guest === "string") throw new Error(guest);
    expect(guest.grant).toBe("ok");
    const listed = (await owned.client.call("devices.list", {})).devices;
    expect(listed.find((d) => d.id === owned.deviceId)).toMatchObject({ role: "owner", account: oh, joinedVia: "invite" });
    expect(listed.find((d) => d.id === owned.deviceId)?.email).toBeUndefined();
    expect(listed.find((d) => d.id === guest.deviceId)).toMatchObject({ role: "guest", email: "sam@example.com", shared: true });

    // A guest uses the assistant, but makes no invites, removes no one else, doesn't rename or erase it.
    expect((await guest.client.call("chats.list", {})).chats.length).toBeGreaterThan(0);
    await expect(guest.client.call("pairing.create", {})).rejects.toThrow("only its owner can add devices");
    await expect(guest.client.call("devices.remove", { deviceId: owned.deviceId })).rejects.toThrow("only its owner can remove devices");
    await expect(guest.client.call("settings.setAssistantName", { name: "Sam's now" })).rejects.toThrow("only its owner can do that");
    await expect(guest.client.call("server.erase", { confirm: "erase" })).rejects.toThrow("only its owner can do that");
    // Audit 38, 39: nor set or clear the passcode, nor share the conversations; audit 37: nor approve removing a device.
    await expect(guest.client.call("passcode.set", { code: "1234" })).rejects.toThrow("only its owner can do that");
    await expect(guest.client.call("settings.setShareConversations", { enabled: true })).rejects.toThrow("only its owner can do that");
    const chatId = (await guest.client.call("chats.list", {})).chats[0]!.id;
    const card = (id: string) =>
      t.app.services.approvals.queue(
        chatId,
        "remove_device",
        JSON.stringify({ kind: "krewbot", tool: "remove_device", args: { id } }),
        "Remove",
        {
          kind: "devices",
        },
      ).id;
    await expect(guest.client.call("approvals.decide", { id: card(owned.deviceId), decision: "approve" })).rejects.toThrow(
      "only its owner can remove devices",
    );
    expect((await guest.client.call("approvals.decide", { id: card(guest.deviceId), decision: "reject" })).approval.status).toBe(
      "rejected",
    );
    // A guest's wrong passcodes lock that guest out, never the owner's devices.
    await owned.client.call("passcode.set", { code: "1234" });
    for (let i = 0; i < 5; i++) await guest.client.call("passcode.verify", { code: "9999" }).catch(() => undefined);
    await expect(guest.client.call("passcode.verify", { code: "1234" })).rejects.toThrow("Too many wrong tries");
    expect(await owned.client.call("passcode.verify", { code: "1234" })).toEqual({ ok: true });
    await owned.client.call("passcode.clear", { current: "1234" });
    // The owner's device makes invites; the guest leaves (removes itself).
    expect((await owned.client.call("pairing.create", {})).code).toBeTruthy();
    // Its channel closes as it goes, maybe before the answer.
    await guest.client.call("devices.remove", { deviceId: guest.deviceId }).catch(() => undefined);
    await until("the guest gone", async () => !(await t.host.call("devices.list", {})).devices.some((d) => d.id === guest.deviceId));
    expect((await t.host.call("devices.list", {})).devices.some((d) => d.id === guest.deviceId)).toBe(false);
    expect((await t.host.call("account.status", {})).guests).toEqual([]); // its last device gone: not read any more
    owned.close();
    guest.close();
    hostOn(undefined);
  }, 30_000);
});

describe.skipIf(!relayJoins)("joining through the relay (§5)", () => {
  let relay: { url: string; stop(): void };
  let aid: string;
  beforeAll(async () => {
    const { startRelay } = await import(join(RELAY_DIR, "src/bun.ts"));
    const { FakeTurn } = await import(join(RELAY_DIR, "src/turn.ts"));
    relay = startRelay({ port: 0, turn: new FakeTurn() });
    // The link is still "ready" to the previous block's relay: wait for a ready after it left that one (F-4).
    let left = false;
    let linked = false;
    const off = t.app.services.relayLink.onChange((s) => (s.state === "ready" ? (linked = left) : (left = true)));
    const file = join(t.dirs.dataDir, "settings.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), relay: { url: relay.url } }, null, 2));
    await until("the link to this relay", async () => linked);
    off();
    aid = (await t.host.call("relay.status", {})).aid;
  }, 30_000);
  afterAll(() => relay?.stop());

  const lmJoin = (device: RelayDevice, account: string) =>
    sign(
      "lm-join",
      { aid, did: device.did, oh: account, iat: now(), jti: crypto.randomUUID() },
      (device as unknown as { identity: Identity }).identity,
    );
  const tryJoin = async (device: RelayDevice, sub: string, chain: string[] = []) => {
    const apple_ = await apple.token({
      sub,
      nonce: await assistantNonce((device as unknown as { identity: Identity }).identity.publicJwk, aid),
    });
    return device
      .connect(
        relay.url,
        aid,
        { join: await lmJoin(device, await accountHash(sub)), apple: apple_, chain },
        { name: "Lee's iPad", platform: "iphone" },
      )
      .then(
        (c) => c,
        (e: { code?: string }) => e.code ?? String(e),
      );
  };

  test("hosted: a device signed in with the owner's Apple ID waits for approval, then joins with its chain", async () => {
    hostOn({ ownerHash: oh, root: mac.id });
    autoJoinOff(oh);
    await t.app.services.devices.addRelayDevice(mac.id, "Lee's Mac", "mac", { oh, joinedVia: "account" });
    const ipad = await RelayDevice.create();
    expect(await tryJoin(ipad, LEE)).toBe("approval_needed");
    const ipadId = (ipad as unknown as { identity: Identity }).identity.id;
    const approval = await sign(
      "lm-approve",
      { oh, did: ipadId, name: "Lee's iPad", platform: "iphone", by: mac.id, iat: now(), jti: crypto.randomUUID() },
      mac,
    );
    const joined = await tryJoin(ipad, LEE, [approval]);
    if (typeof joined === "string") throw new Error(joined);
    const { devices } = await t.host.call("devices.list", {});
    expect(devices.find((d) => d.id === joined.deviceId)).toMatchObject({ account: oh, joinedVia: "account", did: ipadId });
    joined.close();
    // D240 (audit 13): Devices → Remove of it removes its key here at once, as the account's removal will.
    await t.host.call("devices.remove", { deviceId: joined.deviceId });
    expect(t.app.services.account.removedAt(oh, ipadId)).toBeDefined();
    // Another Apple ID's device: this assistant isn't on that account.
    expect(await tryJoin(await RelayDevice.create(), SAM)).toBe("account_off");
  });

  test("self-hosted: no account joins (D193)", async () => {
    hostOn(undefined);
    expect(await tryJoin(await RelayDevice.create(), LEE)).toBe("account_off");
  });
});
