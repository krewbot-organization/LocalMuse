// A device paired before its server joined the relay gets the relay route by itself (approved 2026-11-12,
// "relay.enroll"): over its authenticated direct connection it gives its relay key, the server records it on
// that device (as /pair does for a device that sent it) and answers with the route and a pass. The key comes with
// a proof the device holds it (C1); called again, enroll renews the pass (C2).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePairingLink, pairDevice } from "../../src/client/client.ts";
import type { PublicJwk } from "../../src/protocol/http.ts";
import { ErrorCodes } from "../../src/protocol/methods.ts";
import { generateIdentity, verify, type Identity } from "../../src/relay/signed.ts";
import { keyProof } from "../support/relay-device.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { standInRelay } from "../support/stand-in-relay.ts";

const relay = await standInRelay();
let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
  relay.stop();
});

async function pairPhone(name: string) {
  const { link } = await t.host.call("pairing.create", {});
  const { token, device } = await pairDevice(t.baseUrl, decodePairingLink(link).code, name, "iphone");
  return { phone: await t.connect(t.baseUrl, token), device };
}

/** relay.enroll's params, as the apps send them. */
async function enroll(key: Identity, deviceId: string, opts: { aid?: string; nonce?: string; iat?: number } = {}) {
  const aid = opts.aid ?? t.app.services.relayGate.aid;
  return { publicJwk: key.publicJwk as PublicJwk, proof: await keyProof(key, aid, opts.nonce ?? `enroll:${deviceId}`, opts.iat) };
}

describe("relay.enroll", () => {
  test("refused while the server hasn't joined a relay; the device stays home-network only", async () => {
    const { phone, device } = await pairPhone("Early iPhone");
    const key = await generateIdentity();
    await expect(phone.call("relay.enroll", await enroll(key, device.id))).rejects.toThrow("isn't on the KrewBot relay");
    const listed = (await phone.call("devices.list", {})).devices.find((d) => d.id === device.id)!;
    expect(listed.relay).toBeUndefined();
  });

  test("once joined: the device's key is recorded on it, and it gets the route and a pass the relay gate admits", async () => {
    const { phone, device } = await pairPhone("Lee's iPhone");
    const file = join(t.dirs.dataDir, "settings.json");
    const own = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    writeFileSync(file, JSON.stringify({ ...own, relay: { url: relay.url } }, null, 2));
    for (let i = 0; i < 100 && !(await t.host.call("relay.status", {})).url; i++) await Bun.sleep(50);
    await t.host.call("relay.registerDevice", { deviceCheck: "dc-token" });

    const key = await generateIdentity();
    // Without a good proof of the key: refused (another device's id in the nonce, another assistant, too old).
    for (const bad of [{ nonce: "enroll:someone-else" }, { aid: key.id }, { iat: Math.floor(Date.now() / 1000) - 120 }])
      await expect(phone.call("relay.enroll", await enroll(key, device.id, bad))).rejects.toMatchObject({ code: ErrorCodes.BadProof });
    expect(t.app.services.devices.byDid(key.id)).toBeUndefined();
    const route = await phone.call("relay.enroll", await enroll(key, device.id));
    const { aid } = await t.host.call("relay.status", {});
    expect(route).toMatchObject({ url: relay.url, aid, key: t.app.services.relayRoute()!.key });
    const pass = await verify("lm-pass", route.pass, { now: Math.floor(Date.now() / 1000), id: aid });
    expect(pass.claims.did).toBe(key.id);
    expect(t.app.services.devices.byDid(key.id)).toEqual({ id: device.id, removed: false });
    const admitted = await t.app.services.relayGate.admit(key.id, { pass: route.pass }, Math.floor(Date.now() / 1000));
    expect(admitted).toEqual({ ok: true });
    // Settings → Devices can say so.
    expect((await t.host.call("devices.list", {})).devices.find((d) => d.id === device.id)!.relay).toBe(true);

    // C2: enrolled already, it renews the pass (same shape).
    await Bun.sleep(1100); // a later iat
    const again = await phone.call("relay.enroll", await enroll(key, device.id));
    expect(again).toMatchObject({ url: relay.url, aid });
    expect(again.pass).not.toBe(route.pass);
    const renewed = await verify("lm-pass", again.pass, { now: Math.floor(Date.now() / 1000), id: aid });
    expect(renewed.claims.did).toBe(key.id);
    expect(renewed.claims.exp as number).toBeGreaterThan(pass.claims.exp as number);

    // S1: the same key, proved, from another record is the same device paired again: the old record is retired.
    const other = await pairPhone("Lee's iPad");
    await other.phone.call("relay.enroll", await enroll(key, other.device.id));
    expect(t.app.services.devices.byDid(key.id)).toEqual({ id: other.device.id, removed: false });
    expect((await t.host.call("devices.list", {})).devices.some((d) => d.id === device.id)).toBe(false);
  });

  test("the Mac running the server needs no route; a key that isn't P-256 is refused", async () => {
    const key = await generateIdentity();
    await expect(t.host.call("relay.enroll", await enroll(key, "host"))).rejects.toThrow("runs the server");
    const { phone, device } = await pairPhone("Odd iPhone");
    const params = await enroll(key, device.id);
    await expect(phone.call("relay.enroll", { ...params, publicJwk: { kty: "EC", crv: "P-256", x: "AAAA", y: "AAAA" } })).rejects.toThrow(
      "isn't a P-256 public key",
    );
  });

  test("hosted (its gateway registered it, no email): a device renews its pass all the same (D1)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "krewbot-policy-"));
    const policyFile = join(dir, "policy.json");
    writeFileSync(policyFile, JSON.stringify({ enforced: { gateway: { url: "http://127.0.0.1:9/" } } }));
    const h = await startTestServer({ onMac: false, policyFile });
    try {
      const file = join(h.dirs.dataDir, "settings.json");
      const own = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
      writeFileSync(file, JSON.stringify({ ...own, relay: { url: relay.url } }, null, 2));
      for (let i = 0; i < 100 && !(await h.host.call("relay.status", {})).url; i++) await Bun.sleep(50);
      expect(await h.host.call("relay.status", {})).toMatchObject({ hosted: true });
      expect((await h.host.call("relay.status", {})).registeredBy).toBeUndefined();
      // A hosted server takes no pairing codes: add the device directly.
      const devices = h.app.services.devices as unknown as {
        addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string; device: { id: string } }>;
      };
      const { token, device } = await devices.addDevice("Hosted iPhone", "iphone", false);
      const phone = await h.connect(h.baseUrl, token);
      const key = await generateIdentity();
      const aid = h.app.services.relayGate.aid;
      const route = await phone.call("relay.enroll", {
        publicJwk: key.publicJwk as PublicJwk,
        proof: await keyProof(key, aid, `enroll:${device.id}`),
      });
      expect(route).toMatchObject({ url: relay.url, aid });
      phone.close();
    } finally {
      await h.stop();
    }
  }, 60_000);

  test("only an authenticated device can ask", async () => {
    await expect(t.connect(t.baseUrl, "lm_dev_not-a-token")).rejects.toThrow();
  });
});
