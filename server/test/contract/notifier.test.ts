// Every Notifier in this repo against the shared contract.
import { afterAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { ApnsNotifier, ApnsSender } from "../../src/push/apns.ts";
import { generatePushKey, openPushText } from "../../src/push/hpke.ts";
import { generateIdentity, verify } from "../../src/relay/signed.ts";
import type { Notice } from "../../src/push/notifier.ts";
import { PUBLISHED_TOPIC, RelayPushNotifier } from "../../src/push/relay-push.ts";
import { FakeApns } from "../support/fake-apns.ts";
import { notifierContract } from "./notifier.contract.ts";

const apns = new FakeApns();
afterAll(() => apns.stop());

describe("Notifier", () => {
  test("APNs reads its key once for an alert to several devices (on a Mac, each read is a Keychain process)", async () => {
    if (!apns.url) await apns.start();
    const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    let reads = 0;
    const n = new ApnsNotifier(new ApnsSender({ sandbox: apns.url, production: apns.url }), async () => {
      reads++;
      return { keyId: "ABC123DEFG", teamId: "TEAM123456", pem };
    });
    const to = (i: number) => ({ token: `ab${i}${"0".repeat(59)}`, environment: "production" as const, topic: "app.localmuse.ios" });
    await n.deliver([to(1), to(2), to(3)], { title: "t", body: "b" });
    expect(reads).toBe(1);
  });

  notifierContract("APNs with the owner's own key", async () => {
    if (!apns.url) await apns.start();
    const pem = generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
    const sender = new ApnsSender({ sandbox: apns.url, production: apns.url });
    const key = { keyId: "ABC123DEFG", teamId: "TEAM123456", pem };
    return {
      notifier: new ApnsNotifier(sender, async () => key),
      unconfigured: new ApnsNotifier(sender, async () => undefined),
      address: (kind) => ({
        token: `${kind === "gone" ? "dead" : "ab"}${"0".repeat(60)}`,
        environment: "production",
        topic: "app.localmuse.ios",
      }),
      shown: () =>
        apns.received.map((r) => ({ token: r.path.replace("/3/device/", ""), title: r.body.aps.alert.title, body: r.body.aps.alert.body })),
    };
  });

  notifierContract("the relay, sealed to each device's push key", async () => {
    const device = await generatePushKey();
    const assistant = await generateIdentity();
    const shown: Array<{ token: string; title: string; body: string }> = [];
    // A stand-in for the relay link and the phone: the grant names the token; the phone opens what's sealed.
    const relay = (configured: boolean) => ({
      configured: () => configured,
      eligible: () => false,
      passFor: async (did: string) => `pass:${did}`,
      identity: assistant,
      push: async (m: { grant: string; sealed?: string }) => {
        if (!m.sealed) throw new Error("expected sealed alert");
        if (m.grant.startsWith("dead")) return { code: "gone" };
        // The sealed text is an lm-alert the assistant signed, checked as the extension does.
        const { claims } = await verify("lm-alert", await openPushText(device.privateKey, m.sealed), {
          now: Math.floor(Date.now() / 1000),
          id: assistant.id,
        });
        const n = claims as unknown as Notice;
        shown.push({ token: m.grant, title: n.title, body: n.body });
        return {};
      },
    });
    return {
      notifier: new RelayPushNotifier(relay(true)),
      unconfigured: new RelayPushNotifier(relay(false)),
      address: (kind) => {
        const token = `${kind === "gone" ? "dead" : "ab"}${"0".repeat(60)}`;
        return { token, environment: "production", topic: PUBLISHED_TOPIC, relay: { grant: token, pushKey: device.pushKey, did: "d" } };
      },
      shown: () => shown,
    };
  });
});
