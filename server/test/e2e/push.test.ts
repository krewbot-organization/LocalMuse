// Push notifications (design §16): the iPhone registers its APNs token, the owner's APNs key is stored
// encrypted, and alerts and waiting approvals are pushed to devices that aren't connected. A fake APNs
// (HTTP/2, like Apple's) records what arrives and checks the JWT against the key's public half.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync, verify, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pairDevice, type LocalMuseClient } from "../../src/client/client.ts";
import { decodePairingLink } from "../../src/protocol/http.ts";
import type { Approval } from "../../src/protocol/models.ts";
import { FakeApns } from "../support/fake-apns.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { stays, until } from "../support/wait.ts";

const jwtValid = (jwt: string, pub: KeyObject, keyId: string, teamId: string) => {
  const [h, c, sig] = jwt.split(".");
  const header = JSON.parse(Buffer.from(h!, "base64url").toString());
  const claims = JSON.parse(Buffer.from(c!, "base64url").toString());
  const signed = verify("sha256", Buffer.from(`${h}.${c}`), { key: pub, dsaEncoding: "ieee-p1363" }, Buffer.from(sig!, "base64url"));
  return signed && header.alg === "ES256" && header.kid === keyId && claims.iss === teamId && typeof claims.iat === "number";
};

describe("push notifications", () => {
  const apns = new FakeApns();
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const token = "ab".repeat(32);
  let t: TestServer;
  let phone: LocalMuseClient;
  let phoneId: string;

  beforeAll(async () => {
    await apns.start();
    t = await startTestServer({ apnsHosts: { sandbox: apns.url, production: apns.url } });
    const { link } = await t.host.call("pairing.create", {});
    const paired = await pairDevice(t.baseUrl, decodePairingLink(link).code, "Test iPhone", "iphone");
    phoneId = paired.device.id;
    phone = await t.connect(t.baseUrl, paired.token);
  }, 30_000);
  afterAll(async () => {
    await t?.stop();
    apns.stop();
  });

  const targets = () => t.app.services.devices.pushTargets();

  test("the key is stored encrypted, only its IDs in settings.json; a file that isn't a key is refused", async () => {
    await expect(t.host.call("push.setKey", { keyId: "KEY1234567", teamId: "TEAM123456", key: "x".repeat(200) })).rejects.toThrow();
    await t.host.call("push.setKey", { keyId: "KEY1234567", teamId: "TEAM123456", key: pem });
    const settings = readFileSync(join(t.dirs.dataDir, "settings.json"), "utf8");
    expect(JSON.parse(settings).push).toEqual({ keyId: "KEY1234567", teamId: "TEAM123456" });
    expect(settings).not.toContain("PRIVATE KEY");
    // One line: the macOS Keychain store refuses newlines.
    expect(await t.app.services.secrets.get("apns-key")).toMatch(/^[A-Za-z0-9+/=]+$/);
  });

  test("the phone registers its token; a test push reaches it, signed with the key", async () => {
    await phone.call("devices.setPushToken", { token, environment: "sandbox", topic: "com.example.krewbot" });
    expect(targets()).toEqual([
      { deviceId: phoneId, connected: true, address: { token, environment: "sandbox", topic: "com.example.krewbot" } },
    ]);
    expect(await t.host.call("push.test", {})).toEqual({ sent: 1, errors: [] });
    const r = apns.received.at(-1)!;
    expect(r.path).toBe(`/3/device/${token}`);
    expect(r.topic).toBe("com.example.krewbot");
    expect(r.pushType).toBe("alert");
    // A new assistant starts as KrewBot. The next push must pick up a name chosen later in chat.
    expect(r.body.aps.alert).toEqual({ title: "KrewBot", body: "Push notifications work." });
    await t.host.call("settings.setAssistantName", { name: "Nova" });
    expect(await t.host.call("push.test", {})).toEqual({ sent: 1, errors: [] });
    expect(apns.received.at(-1)!.body.aps.alert).toEqual({ title: "Nova", body: "Push notifications work." });
    expect(jwtValid(r.jwt, publicKey, "KEY1234567", "TEAM123456")).toBe(true);
  });

  test("an alert isn't pushed while the phone is connected (it shows it itself), and is once it's gone", async () => {
    const before = apns.received.length;
    const events = t.app.services.events;
    events.publish({ type: "alert", chatId: t.mainChatId, title: "Daily summary", body: "Your summary is ready." });
    await stays("pushed to a connected phone", () => apns.received.length > before, 300);

    phone.close();
    await until("the phone disconnected", () => !targets()[0]?.connected);
    events.publish({ type: "alert", chatId: t.mainChatId, title: "Daily summary", body: "Your summary is ready." });
    const r = await until("the alert pushed", () => apns.received[before]);
    expect(r.body.aps.alert).toEqual({ title: "Daily summary", body: "Your summary is ready." });
    expect(r.body.chatId).toBe(t.mainChatId);
  });

  test("a waiting approval is pushed once, however often it's updated; reminders push again", async () => {
    const approval: Approval = {
      id: 7,
      chatId: t.mainChatId,
      tool: "Bash",
      action: "git push origin main",
      status: "pending",
      createdAt: Date.now(),
      expiresAt: Date.now() + 86_400_000,
    };
    const before = apns.received.length;
    const events = t.app.services.events;
    events.publish({ type: "approval.upserted", approval });
    events.publish({ type: "approval.upserted", approval });
    const first = await until("the approval pushed", () => apns.received[before]);
    expect(first.body.aps.alert).toEqual({ title: "Approval #7 is waiting", body: "git push origin main" });
    await stays("pushed twice", () => apns.received.length > before + 1, 300);

    events.publish({ type: "approval.reminder", approval, reason: "expiry_day" });
    const reminder = await until("the reminder pushed", () => apns.received[before + 1]);
    expect(reminder.body.aps.alert.title).toBe("Approval #7 expires today");
  });

  test("a phone paired again takes its push token from its old entry, so alerts don't arrive twice", async () => {
    const devices = t.app.services.devices;
    const token = `abcd${"1".repeat(60)}`;
    const address = { token, environment: "production" as const, topic: "com.example.krewbot" };
    devices.setPushAddress(phoneId, address);
    const { link } = await t.host.call("pairing.create", {});
    const again = await pairDevice(t.baseUrl, decodePairingLink(link).code, "Test iPhone", "iphone");
    devices.setPushAddress(again.device.id, address);
    expect(
      targets()
        .filter((x) => x.address.token === token)
        .map((x) => x.deviceId),
    ).toEqual([again.device.id]);
    devices.setPushAddress(again.device.id, null);
  });

  test("a token APNs says is gone is forgotten; turning push off deletes the key", async () => {
    t.app.services.devices.setPushAddress(phoneId, {
      token: `dead${"0".repeat(60)}`,
      environment: "production",
      topic: "com.example.krewbot",
    });
    const result = await t.host.call("push.test", {});
    expect(result.sent).toBe(0);
    expect(result.errors[0]).toContain("410 Unregistered");
    expect(targets()).toEqual([]);

    await t.host.call("push.setKey", { keyId: "KEY1234567", teamId: "TEAM123456" });
    expect(JSON.parse(readFileSync(join(t.dirs.dataDir, "settings.json"), "utf8")).push).toBeUndefined();
    expect(await t.app.services.settings.apnsKey()).toBeUndefined();
  });
});
