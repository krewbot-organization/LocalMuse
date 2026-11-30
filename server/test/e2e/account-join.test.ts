// The KrewBot account at a running server (the cloud's apple-sign-in-spec.md §5, §6): the host Mac binds its
// assistant to its Apple account (refused from any other device), and, through a relay that knows lm-join
// (localmuse-relay PROTOCOL.md "Join", RELAY_DIR), a device signed in with Apple joins once approved, and a
// code pairing on a signed-in device shares the assistant with that device's account. Apple's keys and the
// account log are local stand-ins.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { accountHash, joinNonce } from "../../src/account/apple.ts";
import type { LocalMuseClient } from "../../src/client/client.ts";
import type { PublicJwk } from "../../src/protocol/http.ts";
import { ErrorCodes } from "../../src/protocol/methods.ts";
import { generateIdentity, sign, type Identity } from "../../src/relay/signed.ts";
import { fakeAppleId } from "../support/fake-apple-id.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { RelayDevice } from "../support/relay-device.ts";

const RELAY_DIR = process.env.RELAY_DIR ?? resolve(import.meta.dir, "../../../../localmuse-relay");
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
const aidKey = () => (t.app.services.account as unknown as { d: { identity: Identity } }).d.identity.publicJwk;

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

describe("owner binding (§6)", () => {
  test("the host Mac binds with its own sign-in token (JOIN_NONCE of its key); only the host", async () => {
    const token = await apple.token({ sub: LEE, nonce: await joinNonce(mac.publicJwk) });
    await expect(phone.call("account.setOwner", { apple: token, chain: [], key: mac.publicJwk as PublicJwk })).rejects.toThrow(
      "Only the Mac running KrewBot",
    );
    await expect(phone.call("account.status", {})).rejects.toThrow("Only the Mac running KrewBot");
    await expect(phone.call("account.registration", {})).rejects.toThrow("Only the Mac running KrewBot");
    // A token for another key (here the assistant's own) is refused with its code.
    const wrong = await apple.token({ sub: LEE, nonce: await joinNonce(aidKey()) });
    const refused = await t.host
      .call("account.setOwner", { apple: wrong, chain: [], key: mac.publicJwk as PublicJwk })
      .catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: ErrorCodes.AccountRefused, data: { error: "bad_token" } });

    const s = await t.host.call("account.setOwner", { apple: token, chain: [], key: mac.publicJwk as PublicJwk });
    expect(s.owner).toMatchObject({ oh, root: mac.id, autoJoin: false });
    expect(s.devices).toEqual([expect.objectContaining({ oh, joinedVia: "host" })]);
    const { devices } = await t.host.call("devices.list", {});
    expect(devices.find((d) => d.isHost)).toMatchObject({ account: oh, joinedVia: "host" });
    const { registration } = await t.host.call("account.registration", {});
    expect(JSON.parse(Buffer.from(registration.split(".")[1]!, "base64url").toString())).toMatchObject({ oh, place: "mac" });
    expect(phone.contractViolations).toEqual([]);
  });

  test("account.status gives the assistant's public key", async () => {
    expect((await t.host.call("account.status", {})).publicJwk).toEqual(aidKey() as PublicJwk);
  });
});

describe.skipIf(!relayJoins)("joining through the relay (§5)", () => {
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
  afterAll(() => relay?.stop());

  const lmJoin = (device: RelayDevice, account: string) =>
    sign(
      "lm-join",
      { aid, did: device.did, oh: account, iat: now(), jti: crypto.randomUUID() },
      (device as unknown as { identity: Identity }).identity,
    );
  const tryJoin = async (device: RelayDevice, sub: string, chain: string[] = []) => {
    const apple_ = await apple.token({ sub, nonce: await joinNonce((device as unknown as { identity: Identity }).identity.publicJwk) });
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

  test("a device signed in with the owner's Apple ID waits for approval, then joins with its chain", async () => {
    if (!(await t.host.call("account.status", {})).owner) throw new Error("bind first");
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
    expect(devices.find((d) => d.id === joined.deviceId)).toMatchObject({ account: oh, joinedVia: "account" });
    joined.close();
    // Another Apple ID's device: this assistant isn't on that account.
    expect(await tryJoin(await RelayDevice.create(), SAM)).toBe("account_off");
  });

  test("a code pairing on a device signed in to another account shares the assistant with it (a guest)", async () => {
    const samPhone = await RelayDevice.create();
    const key = (samPhone as unknown as { identity: Identity }).identity.publicJwk;
    const grant = { apple: await apple.token({ sub: SAM, nonce: await joinNonce(key) }), chain: [] };
    const c = await samPhone.connect(relay.url, aid, await t.app.services.relayGate.issueTicket(), {
      name: "Sam's iPhone",
      platform: "iphone",
      grant,
    });
    expect(c.grant).toBe("ok");
    const samOh = await accountHash(SAM);
    expect((await t.host.call("account.status", {})).guests).toEqual([expect.objectContaining({ oh: samOh })]);
    // A code-grant device gets an lm-acctadd with place shared, for its own account (D185).
    const { registration } = await c.client.call("account.registration", {});
    expect(JSON.parse(Buffer.from(registration.split(".")[1]!, "base64url").toString())).toMatchObject({ aid, oh: samOh, place: "shared" });
    c.close();
    // The owner removes Sam's account: Sam's devices go with it.
    await t.host.call("account.removeGuest", { oh: samOh });
    const { devices } = await t.host.call("devices.list", {});
    expect(devices.some((d) => d.id === c.deviceId)).toBe(false);
  });
});
