// Push through the relay for the published app (design §16, the relay's PROTOCOL.md "Push"): the phone's grant is
// checked and kept with its push address. A grant that doesn't check out is logged and left out; the address itself
// is still kept (B6).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { pairDevice, type LocalMuseClient } from "../../src/client/client.ts";
import { decodePairingLink } from "../../src/protocol/http.ts";
import { generatePushKey } from "../../src/push/hpke.ts";
import { PUBLISHED_TOPIC } from "../../src/push/relay-push.ts";
import { generateIdentity, sign, type Identity } from "../../src/relay/signed.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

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
});
