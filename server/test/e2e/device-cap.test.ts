// The relay's device cap, as the assistant knows it and frees it, against a stand-in relay that sends a
// cap on `ready` and answers forget notes as the real one does (the relay's protocol): the
// apps see the cap in relay.status, a device of a kind that's full is refused before it pairs, and removing one
// tells the relay, again on the next link if the note didn't get through.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodePairingLink, pairDevice } from "../../src/client/client.ts";
import type { PublicJwk } from "../../src/protocol/http.ts";
import type { Platform } from "../../src/protocol/models.ts";
import { generateIdentity, type Identity } from "../../src/relay/signed.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { keyProof, pairNonce } from "../support/relay-device.ts";
import { standInRelay } from "../support/stand-in-relay.ts";

const relay = await standInRelay();
relay.maxDevices = { mac: 1, mobile: 1 };
let t: TestServer;

async function until(what: string, f: () => unknown, ms = 10_000) {
  for (const end = Date.now() + ms; !(await f()); await Bun.sleep(25))
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
}
const linked = () => until("the link", async () => (await t.host.call("relay.status", {})).link === "ready");
/** The relay drops the link, and it links again at once (not after its backoff). */
async function relinked() {
  // Waits for the new link's hello, not to see the link down: it links again so fast the down state can come and go
  // between two looks (seen on CI).
  const before = relay.hellos.length;
  relay.dropLinks();
  t.app.services.relayLink.relink();
  await until("a new link", () => relay.hellos.length > before);
  await linked();
}

beforeAll(async () => {
  t = await startTestServer();
  const file = join(t.dirs.dataDir, "settings.json");
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), relay: { url: relay.url } }, null, 2));
  // This suite tests the cap. Load the stand-in URL even on runners without filesystem watch events.
  t.app.services.settings.file.reload();
  await until("the relay url", async () => !!(await t.host.call("relay.status", {})).url);
  await t.host.call("relay.registerDevice", { deviceCheck: "dc-token" });
  await linked();
}, 30_000);
afterAll(async () => {
  await t?.stop();
  relay.stop();
});

const code = async () => decodePairingLink((await t.host.call("pairing.create", {})).link).code;

/** Pairs at home with a relay key (as the apps do when the QR has the relay route), or without one. */
async function pair(c: string, name: string, platform: Platform, key?: Identity) {
  const proof = key && (await keyProof(key, t.app.services.relayGate.aid, await pairNonce(c)));
  return pairDevice(t.baseUrl, c, name, platform, key ? { deviceKey: key.publicJwk as PublicJwk, proof } : {});
}

const FULL = "You can have 1 Mac and 1 mobile device on this assistant. Remove one from another paired device first.";

describe("the relay's device cap", () => {
  const phone = { key: undefined as unknown as Identity, id: "" };
  const mac = { key: undefined as unknown as Identity, id: "" };

  test("the cap the relay sends on its link is in relay.status", async () => {
    expect((await t.host.call("relay.status", {})).maxDevices).toEqual({ mac: 1, mobile: 1 });
  });

  test("a second iPhone or iPad with a relay key is refused before its code is spent; the host, keyless devices and the same key again don't count", async () => {
    phone.key = await generateIdentity();
    phone.id = (await pair(await code(), "Lee's iPhone", "iphone", phone.key)).device.id;
    const c = await code();
    await expect(pair(c, "Lee's iPad", "iphone", await generateIdentity())).rejects.toThrow(FULL);
    await expect(pair(c, "Pixel", "android", await generateIdentity())).rejects.toThrow(FULL);
    // The code wasn't spent: a Mac pairs with it (the host Mac doesn't take the Mac's place).
    mac.key = await generateIdentity();
    mac.id = (await pair(c, "Work Mac", "mac", mac.key)).device.id;
    await expect(pair(await code(), "Home Mac", "mac", await generateIdentity())).rejects.toThrow(FULL);
    // Without a key it never uses the relay: not counted, not refused.
    await pair(await code(), "Old iPhone", "iphone");
    // The same phone paired again (its app forgot the pairing) keeps its place, and the relay isn't told to forget it.
    phone.id = (await pair(await code(), "Lee's iPhone", "iphone", phone.key)).device.id;
    await Bun.sleep(100);
    expect(relay.forgotten).toEqual([]);
  });

  test("removing a device frees its place at the relay at once", async () => {
    await t.host.call("devices.remove", { deviceId: phone.id });
    await until("the relay to forget the phone", () => relay.forgotten.includes(phone.key.id));
    await until("nothing left to tell", () => t.app.services.devices.pendingForgets().length === 0);
    // The removed device's record no longer has its key (it's refused all the same) and a new iPhone fits.
    expect(t.app.services.devices.byDid(phone.key.id)).toBeUndefined();
    await pair(await code(), "New iPhone", "iphone", await generateIdentity());
  });

  test("a note the relay couldn't take, or that couldn't go, is sent on the next link", async () => {
    relay.refuseNextForget = "failed";
    await t.host.call("devices.remove", { deviceId: mac.id });
    await Bun.sleep(200);
    expect(relay.forgotten).not.toContain(mac.key.id);
    expect(t.app.services.devices.pendingForgets()).toEqual([mac.key.id]);
    await relinked();
    await until("the relay to forget the Mac", () => relay.forgotten.includes(mac.key.id));
    await until("nothing left to tell", () => t.app.services.devices.pendingForgets().length === 0);

    // The link down when a device is removed: told once it's back.
    const other = await generateIdentity();
    const { device } = await pair(await code(), "Other Mac", "mac", other);
    t.app.services.relayLink.stop();
    await t.host.call("devices.remove", { deviceId: device.id });
    expect(t.app.services.devices.pendingForgets()).toEqual([other.id]);
    t.app.services.relayLink.start();
    await until("the relay to forget it", () => relay.forgotten.includes(other.id));
  });

  test("a relay that sends no cap: none here", async () => {
    relay.maxDevices = undefined;
    await relinked();
    expect((await t.host.call("relay.status", {})).maxDevices).toBeUndefined();
    await pair(await code(), "Second iPhone", "iphone", await generateIdentity());
  });
});
