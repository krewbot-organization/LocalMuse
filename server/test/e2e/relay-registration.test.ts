// Registering the assistant with the relay by the Mac's DeviceCheck (design §4), against a stand-in relay that
// checks what the real one checks: an lm-register signed by the key whose hash is the aid. The email-code
// registration is gone.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { decodePairingLink, pairDevice } from "../../src/client/client.ts";
import { cli } from "../support/cli.ts";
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

const setRelayUrl = (url: string) => {
  const file = join(t.dirs.dataDir, "settings.json");
  const d = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...d, relay: { url } }, null, 2));
};

describe("relay registration", () => {
  test("without a relay set, the assistant already has its aid", async () => {
    const s = await t.host.call("relay.status", {});
    expect(s.url).toBeUndefined();
    expect(s.aid).toHaveLength(43);
  });

  test("unregistered: the relay refuses the link, and the status says why", async () => {
    setRelayUrl(relay.url);
    for (let i = 0; i < 100 && !(await t.host.call("relay.status", {})).url; i++) await Bun.sleep(50); // settings.json is watched
    const { aid } = await t.host.call("relay.status", {});
    for (let i = 0; i < 100 && !relay.refused.includes(aid); i++) await Bun.sleep(50);
    expect(await t.host.call("relay.status", {})).toMatchObject({ link: "error", linkError: "unknown_assistant" });
  });

  test("the CLI has no email registration any more", async () => {
    const out = await cli(t, ["relay", "register", "sam@example.com"]);
    expect(out.out + out.err).toContain("Usage: krewbot relay status");
    expect((await cli(t, ["help", "relay"])).out).not.toContain("register");
  });

  test("the Mac joins by DeviceCheck; refusals come back as data, and once joined it links at once", async () => {
    const { aid } = await t.host.call("relay.status", {});
    relay.refuseNextDevice = "device_limit";
    const refused = await t.host.call("relay.registerDevice", { deviceCheck: "dc-token" }).catch((e: unknown) => e);
    expect(String((refused as Error).message)).toContain("already set up with KrewBot this month");
    expect(refused).toMatchObject({ code: 1303, data: { error: "device_limit" } });

    // A token Apple didn't vouch for (an app another team signed).
    relay.refuseNextDevice = "bad_token";
    const badToken = await t.host.call("relay.registerDevice", { deviceCheck: "dc-token" }).catch((e: unknown) => e);
    expect(badToken).toMatchObject({ code: 1303, data: { error: "bad_token" } });
    expect(String((badToken as Error).message)).toContain("Apple couldn't vouch for this Mac");

    // Banned, and Apple or the relay saying "later": codes of their own.
    relay.refuseNextDevice = "device_banned";
    expect(await t.host.call("relay.registerDevice", { deviceCheck: "dc-token" }).catch((e: unknown) => e)).toMatchObject({
      code: 1304,
      data: { error: "device_banned" },
    });
    // Kept like the Mac's own tries: the app sees why.
    expect((await t.host.call("relay.status", {})).retry).toMatchObject({ error: "device_banned" });
    relay.refuseNextDevice = "apple_unavailable";
    expect(await t.host.call("relay.registerDevice", { deviceCheck: "dc-token" }).catch((e: unknown) => e)).toMatchObject({
      code: 1305,
      data: { error: "apple_unavailable" },
    });
    // The app's tries again can't reach Apple: the server's own next try isn't pushed further out.
    const waited = (await t.host.call("relay.status", {})).retry;
    for (let i = 0; i < 3; i++) {
      relay.refuseNextDevice = "apple_unavailable";
      await t.host.call("relay.registerDevice", { deviceCheck: "dc-token" }).catch(() => {});
    }
    expect((await t.host.call("relay.status", {})).retry).toEqual(waited);
    relay.refuseNextDevice = "identity_pool_full";
    expect(await t.host.call("relay.registerDevice", { deviceCheck: "dc-token" }).catch((e: unknown) => e)).toMatchObject({
      code: 1305,
      data: { error: "identity_pool_full", retryAfter: 7200 },
    });
    // The relay busy setting up other devices: a quiet try later too.
    relay.refuseNextDevice = "rate_limited";
    expect(await t.host.call("relay.registerDevice", { deviceCheck: "dc-token" }).catch((e: unknown) => e)).toMatchObject({
      code: 1305,
      data: { error: "rate_limited" },
    });

    // Past the month's limit, the Mac app signed in to a KrewBot account brings the account's voucher for the aid.
    await t.host.call("relay.registerDevice", { deviceCheck: "dc-token", voucher: "lm-gwvoucher" });
    expect(relay.deviceRegistered).toContainEqual({ deviceCheck: "dc-token", aid, voucher: { gateway: "lm-gwvoucher" } });
    for (let i = 0; i < 40 && (await t.host.call("relay.status", {})).link !== "ready"; i++) await Bun.sleep(50);
    expect(await t.host.call("relay.status", {})).toMatchObject({ link: "ready", registeredBy: "device" });
    expect(relay.linked).toContain(aid);
  });

  test("only the Mac running the server can join by DeviceCheck", async () => {
    const { link } = await t.host.call("pairing.create", {});
    const { token } = await pairDevice(t.baseUrl, decodePairingLink(link).code, "Phone", "iphone");
    const phone = await t.connect(t.baseUrl, token);
    await expect(phone.call("relay.registerDevice", { deviceCheck: "dc-token" })).rejects.toThrow("Join from the Mac running KrewBot");
  });

  test("joined by DeviceCheck alone, pairing links carry the relay route", async () => {
    const mac = await startTestServer();
    try {
      const file = join(mac.dirs.dataDir, "settings.json");
      writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), relay: { url: relay.url } }, null, 2));
      for (let i = 0; i < 100 && (await mac.host.call("relay.status", {})).url !== relay.url; i++) await Bun.sleep(50);
      expect(new URL((await mac.host.call("pairing.create", {})).link).searchParams.get("a")).toBeNull();
      await mac.host.call("relay.registerDevice", { deviceCheck: "dc-token" });
      expect(await mac.host.call("relay.status", {})).toMatchObject({ registeredBy: "device" });
      const { aid } = await mac.host.call("relay.status", {});
      const link = new URL((await mac.host.call("pairing.create", {})).link);
      expect({ a: link.searchParams.get("a"), r: link.searchParams.get("r") }).toEqual({ a: aid, r: relay.url });
    } finally {
      await mac.stop();
    }
  });
});
