// Push through the relay for the published app (design §16, localmuse-relay PROTOCOL.md "Push"): the phone's
// grant is checked and kept with its push address; an alert for a phone that isn't connected is sealed to its
// push key and handed to the relay, which (a stand-in for APNs behind it) delivers bytes only the phone opens:
// an lm-alert the assistant signed (C3). A grant that doesn't check out is logged and left out; the address
// itself is still kept (B6).
// The relay part runs against the relay checkout (RELAY_DIR, default ../localmuse-relay) when it has push.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { pairDevice, type LocalMuseClient } from "../../src/client/client.ts";
import { decodePairingLink } from "../../src/protocol/http.ts";
import { generatePushKey, openPushText } from "../../src/push/hpke.ts";
import { PUBLISHED_TOPIC } from "../../src/push/relay-push.ts";
import { generateIdentity, sign, verify, type Identity } from "../../src/relay/signed.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

const RELAY_DIR = process.env.RELAY_DIR ?? resolve(import.meta.dir, "../../../../localmuse-relay");
const relayHasPush = existsSync(join(RELAY_DIR, "src/push.ts"));
const token = "ab".repeat(32);

describe("push through the relay", () => {
  let t: TestServer;
  let phone: LocalMuseClient;
  let phoneId: string;
  let device: Identity;
  let pushKey: Awaited<ReturnType<typeof generatePushKey>>;
  const nowSec = () => Math.floor(Date.now() / 1000);
  const grant = (claims: Record<string, unknown> = {}) =>
    sign(
      "lm-pushgrant",
      {
        did: device.id,
        aid: t.app.services.relayGate.aid,
        apnsToken: token,
        env: "production",
        pushKey: pushKey.pushKey,
        iat: nowSec(),
        exp: nowSec() + 30 * 86_400,
        ...claims,
      },
      device,
    );
  const targets = () => t.app.services.devices.pushTargets();

  beforeAll(async () => {
    t = await startTestServer({});
    const { link } = await t.host.call("pairing.create", {});
    const paired = await pairDevice(t.baseUrl, decodePairingLink(link).code, "Test iPhone", "iphone");
    phoneId = paired.device.id;
    phone = await t.connect(t.baseUrl, paired.token);
    device = await generateIdentity();
    pushKey = await generatePushKey();
  }, 30_000);
  afterAll(async () => {
    await t?.stop();
  });

  test("a grant needs the device's relay key; once it has one, a grant it signed is kept with the address", async () => {
    const params = { token, environment: "production" as const, topic: PUBLISHED_TOPIC };
    // No relay key yet: the address is kept, without the grant (B6).
    await phone.call("devices.setPushToken", { ...params, grant: await grant() });
    expect(targets()[0]!.address).toEqual({ ...params, environment: "production" });
    t.app.services.devices.setDid(phoneId, device.id);
    await phone.call("devices.setPushToken", { ...params, grant: await grant() });
    expect(targets()[0]!.address.relay).toEqual({ grant: expect.any(String), pushKey: pushKey.pushKey, did: device.id });
  });

  test("a grant for another token, signed by another key, expired or without exp is left out; the address is still saved", async () => {
    const params = { token, environment: "production" as const, topic: PUBLISHED_TOPIC };
    const stranger = await generateIdentity();
    const forged = await sign(
      "lm-pushgrant",
      { did: device.id, aid: t.app.services.relayGate.aid, apnsToken: token, env: "production", pushKey: pushKey.pushKey, iat: nowSec() },
      stranger,
    );
    for (const bad of [
      await grant({ apnsToken: "cd".repeat(32) }),
      forged,
      await grant({ exp: nowSec() - 1 }),
      // S5: exp is required, and a number.
      await grant({ exp: undefined }),
      await grant({ exp: String(nowSec() + 3600) }),
    ]) {
      await phone.call("devices.setPushToken", { ...params, grant: await grant() });
      expect(targets()[0]!.address.relay?.did).toBe(device.id);
      await phone.call("devices.setPushToken", { ...params, grant: bad });
      expect(targets()[0]!.address).toMatchObject({ token, topic: PUBLISHED_TOPIC });
      expect(targets()[0]!.address.relay).toBeUndefined();
    }
  });

  test("a token sent without a grant drops the grant (direct APNs only); sent again with one, it is kept", async () => {
    await phone.call("devices.setPushToken", { token, environment: "production", topic: PUBLISHED_TOPIC });
    expect(targets()[0]!.address.relay).toBeUndefined();
    await phone.call("devices.setPushToken", { token, environment: "production", topic: PUBLISHED_TOPIC, grant: await grant() });
    expect(targets()[0]!.address.relay).toBeDefined();
  });

  test.skipIf(!relayHasPush)("an alert for the phone, away, goes through the relay sealed; only its push key opens it", async () => {
    const { startRelay } = await import(join(RELAY_DIR, "src/bun.ts"));
    const { FakeTurn } = await import(join(RELAY_DIR, "src/turn.ts"));
    const { FakePusher } = await import(join(RELAY_DIR, "src/push.ts"));
    const apns = new FakePusher();
    const relay = startRelay({ port: 0, turn: new FakeTurn(), push: apns });
    try {
      t.app.services.settings.file.update((d) => void (d.relay = { url: relay.url }));
      await until("linked to the relay", () => t.app.services.relayLink.state().state === "ready" || undefined);
      phone.close();
      await until("the phone away", () => !targets()[0]!.connected || undefined);
      t.app.services.events.publish({ type: "alert", chatId: t.mainChatId, title: "Daily summary", body: "Your summary is ready." });
      const sent = await until("pushed through the relay", () => apns.sent[0]);
      expect(sent.to).toEqual({ token, env: "production" });
      const alert = await openPushText(pushKey.privateKey, sent.sealed);
      const { claims } = await verify("lm-alert", alert, { now: nowSec(), id: t.app.services.relayGate.aid });
      expect(claims).toEqual({
        aid: t.app.services.relayGate.aid,
        did: device.id,
        title: "Daily summary",
        body: "Your summary is ready.",
        chatId: t.mainChatId,
        iat: expect.any(Number),
      });
      // APNs says the token is dead: the address (and its grant) is forgotten.
      apns.outcome = "gone";
      t.app.services.events.publish({ type: "alert", chatId: t.mainChatId, title: "Again", body: "b" });
      await until("the dead address forgotten", () => targets().length === 0 || undefined);
    } finally {
      relay.stop();
    }
  });
});
