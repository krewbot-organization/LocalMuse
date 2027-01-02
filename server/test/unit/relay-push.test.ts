// Pushes through the relay (src/push/relay-push.ts, design §16): grants checked before they're kept, the
// sealed payload a signed lm-alert within the relay's limit, and the per-device choice between the relay
// and direct APNs.
import { describe, expect, test } from "bun:test";
import type { PushAddress } from "../../src/devices/device-registry.ts";
import type { ApnsKey, ApnsNotifier } from "../../src/push/apns.ts";
import { generatePushKey, openPushText, sealPush } from "../../src/push/hpke.ts";
import type { Notice } from "../../src/push/notifier.ts";
import {
  alertFor,
  checkGrant,
  MAX_SEALED_PLAINTEXT,
  PUBLISHED_TOPIC,
  RelayPushNotifier,
  RoutedNotifier,
  viaRelay,
} from "../../src/push/relay-push.ts";
import { generateIdentity, sign, verify, type Identity } from "../../src/relay/signed.ts";

const TOKEN = "ab".repeat(32);
const now = () => Math.floor(Date.now() / 1000);

describe("checkGrant", async () => {
  const assistant = await generateIdentity();
  const device = await generateIdentity();
  const { pushKey } = await generatePushKey();
  const grant = (claims: Record<string, unknown> = {}, by = device) =>
    sign(
      "lm-pushgrant",
      { did: device.id, aid: assistant.id, apnsToken: TOKEN, env: "production", pushKey, iat: now(), exp: now() + 86_400, ...claims },
      by,
    );
  const want = { aid: assistant.id, did: device.id, token: TOKEN, environment: "production", nowSeconds: now() };

  test("a grant signed by the device's relay key, for us and its token, gives its push key", async () => {
    expect(await checkGrant(await grant(), want)).toEqual({ pushKey });
  });

  test("anything else is refused, saying why", async () => {
    const other = await generateIdentity();
    const cases: Array<[Promise<string> | string, Partial<typeof want>, string]> = [
      [grant(), { did: undefined }, "relay key"],
      [grant({}, other), {}, "signed"],
      [grant({ aid: other.id }), {}, "another"],
      [grant({ apnsToken: "cd".repeat(32) }), {}, "match"],
      [grant({ env: "sandbox" }), {}, "match"],
      [grant({ pushKey: "AAAA" }), {}, "push key"],
      [grant({ exp: undefined }), {}, "expiry"],
      [sign("lm-pass", { aid: assistant.id, did: device.id, iat: now() }, device), {}, "signed"],
    ];
    for (const [g, w, why] of cases) await expect(checkGrant(await g, { ...want, ...w })).rejects.toThrow(why);
  });
});

describe("signed alerts (lm-alert)", async () => {
  const assistant = await generateIdentity();
  const to = { aid: assistant.id, did: "device-did", iat: now() };

  test("the alert is the notice signed by the assistant, for that device", async () => {
    const { claims, keyId } = await verify("lm-alert", await alertFor({ title: "T", body: "B", chatId: "c" }, to, assistant), {
      now: now(),
      id: assistant.id,
    });
    expect(keyId).toBe(assistant.id);
    expect(claims).toEqual({ aid: assistant.id, did: "device-did", title: "T", body: "B", chatId: "c", iat: to.iat });
  });

  test("a new friend's alert carries the friend, so the tap opens what to share with them (2026-11-27)", async () => {
    const { claims } = await verify("lm-alert", await alertFor({ title: "T", body: "B", chatId: "c", friendId: "f1" }, to, assistant), {
      now: now(),
      id: assistant.id,
    });
    expect(claims.friendId).toBe("f1");
  });

  test("its body is cut so the sealed result fits the relay's 3,000 characters", async () => {
    const { pushKey } = await generatePushKey();
    for (const body of ["x".repeat(10_000), "é".repeat(5000), "😀".repeat(3000), '"'.repeat(3000)]) {
      const jws = await alertFor({ title: "T".repeat(300), body, chatId: "c".repeat(26) }, to, assistant);
      expect(jws.length).toBeLessThanOrEqual(MAX_SEALED_PLAINTEXT);
      expect(jws.length).toBeGreaterThan(MAX_SEALED_PLAINTEXT - 40);
      expect((await sealPush(pushKey, jws)).length).toBeLessThanOrEqual(3000);
      const { claims } = await verify("lm-alert", jws, { now: now() });
      expect((claims.body as string).endsWith("…")).toBe(true);
      expect((claims.title as string).length).toBe(200);
    }
  });
});

/** A stand-in for the relay link: opens what it's given with the devices' keys, as the phone would. */
async function fakeRelay(assistant: Identity) {
  const keys = new Map<string, Uint8Array<ArrayBuffer>>();
  const shown: Array<{ token: string; title: string; body: string }> = [];
  const passes: string[] = [];
  let configured = true;
  let eligible = false;
  const deps = {
    identity: assistant,
    configured: () => configured,
    eligible: () => eligible,
    passFor: async (did: string) => {
      passes.push(did);
      return `pass-for-${did}`;
    },
    push: async (m: { grant: string; pass: string; sealed: string }) => {
      const [token] = m.grant.split(":");
      if (token!.startsWith("dead")) return { code: "gone" };
      const { claims } = await verify("lm-alert", await openPushText(keys.get(token!)!, m.sealed), { now: now(), id: assistant.id });
      const n = claims as unknown as Notice;
      shown.push({ token: token!, title: n.title, body: n.body });
      return {};
    },
  };
  const address = async (kind: "live" | "gone", topic = PUBLISHED_TOPIC): Promise<PushAddress> => {
    const k = await generatePushKey();
    const token = `${kind === "gone" ? "dead" : "ab"}${crypto.randomUUID().replaceAll("-", "")}`;
    keys.set(token, k.privateKey);
    return { token, environment: "production", topic, relay: { grant: `${token}:grant`, pushKey: k.pushKey, did: `did-${token}` } };
  };
  return {
    deps,
    address,
    shown,
    passes,
    setConfigured: (v: boolean) => (configured = v),
    setEligible: (v: boolean) => (eligible = v),
  };
}

describe("RelayPushNotifier", () => {
  test("Live Activity delivery sends only the phase with the device grant and pass", async () => {
    const r = await fakeRelay(await generateIdentity());
    const address = await r.address("live");
    const calls: unknown[] = [];
    const notifier = new RelayPushNotifier({
      ...r.deps,
      push: async (m) => {
        calls.push(m);
        return {};
      },
    });
    expect(await notifier.deliver([address], { title: "private", body: "private", chatId: "private", activity: "tools" })).toEqual([
      { ok: true },
    ]);
    expect(calls).toEqual([{ grant: address.relay!.grant, pass: "pass-for-" + address.relay!.did, activity: "tools" }]);
  });

  test("seals each alert to the device's push key and sends it with the grant and a fresh pass", async () => {
    const r = await fakeRelay(await generateIdentity());
    const a = await r.address("live");
    const n = new RelayPushNotifier(r.deps);
    expect(await n.deliver([a], { title: "Done", body: "Your task finished", chatId: "c1" })).toEqual([{ ok: true }]);
    expect(r.shown).toEqual([{ token: a.token, title: "Done", body: "Your task finished" }]);
    expect(r.passes).toEqual([a.relay!.did]);
  });

  test("gone from the relay is gone; other codes aren't the address's fault", async () => {
    const r = await fakeRelay(await generateIdentity());
    const n = new RelayPushNotifier({ ...r.deps, push: async () => ({ code: "rate_limited" }) });
    const [limited] = await n.deliver([await r.address("live")], { title: "t", body: "b" });
    expect(limited).toEqual({ ok: false, gone: false, reason: "relay: rate_limited" });
    const [gone] = await new RelayPushNotifier(r.deps).deliver([await r.address("gone")], { title: "t", body: "b" });
    expect(gone).toMatchObject({ ok: false, gone: true });
  });
});

describe("routing", () => {
  const key: ApnsKey = { keyId: "K", teamId: "T", pem: "" };
  const plain: PushAddress = { token: TOKEN, environment: "sandbox", topic: "app.localmuse.ios" };
  const granted = (topic: string): PushAddress => ({ ...plain, topic, relay: { grant: "g", pushKey: "k", did: "d" } });

  test("the relay when the device has a grant and there's no APNs key, or it runs the published app", () => {
    expect(viaRelay(plain, undefined)).toBe(false);
    expect(viaRelay(plain, key)).toBe(false);
    expect(viaRelay(granted("app.localmuse.ios"), undefined)).toBe(true);
    expect(viaRelay(granted("app.localmuse.ios"), key)).toBe(false); // a self-built app with the owner's key
    expect(viaRelay(granted(PUBLISHED_TOPIC), key)).toBe(true);
  });

  test("one alert to several devices goes each its own way, answered in order; the key is read once", async () => {
    const r = await fakeRelay(await generateIdentity());
    const direct: string[] = [];
    let reads = 0;
    const apns = {
      deliverWith: async (k: ApnsKey | undefined, to: PushAddress[]) => {
        expect(k).toBe(key);
        direct.push(...to.map((a) => a.token));
        return to.map(() => ({ ok: true as const }));
      },
    } as unknown as ApnsNotifier;
    const routed = new RoutedNotifier(apns, new RelayPushNotifier(r.deps), async () => {
      reads++;
      return key;
    });
    const viaRelayLive = await r.address("live");
    const viaRelayGone = await r.address("gone");
    const self = { ...plain, token: "cd".repeat(32) };
    const out = await routed.deliver([viaRelayGone, self, viaRelayLive], { title: "t", body: "b" });
    expect(out.map((d) => d.ok)).toEqual([false, true, true]);
    expect(direct).toEqual([self.token]);
    expect(r.shown.map((s) => s.token)).toEqual([viaRelayLive.token]);
    expect(reads).toBe(1);
  });

  test("ready with an APNs key or a relay; otherwise it says what to do", async () => {
    const r = await fakeRelay(await generateIdentity());
    const apns = {} as ApnsNotifier;
    expect(await new RoutedNotifier(apns, new RelayPushNotifier(r.deps), async () => undefined).ready()).toEqual({ ok: true });
    r.setConfigured(false);
    expect(await new RoutedNotifier(apns, new RelayPushNotifier(r.deps), async () => key).ready()).toEqual({ ok: true });
    const none = await new RoutedNotifier(apns, new RelayPushNotifier(r.deps), async () => undefined).ready();
    expect(none).toEqual({
      ok: false,
      reason:
        "Without a relay, the App Store app cannot receive background notifications. " +
        "Use a paid Apple Developer account, sign the app with that team and run `krewbot push set-key` with its APNs key.",
    });
    // The published Mac app (or a hosted assistant) with the relay turned off: turn it back on.
    r.setEligible(true);
    const off = await new RoutedNotifier(apns, new RelayPushNotifier(r.deps), async () => undefined).ready();
    expect(off).toEqual({
      ok: false,
      reason:
        'The relay is turned off (relay.url is "" in settings.json). ' +
        "Turn it back on for background notifications to the App Store app. A paid Apple Developer account is not required.",
    });
  });
});

test("the shared fixture (protocol/fixtures/push/alert.json) opens and verifies as the extension does", async () => {
  const f = JSON.parse(await Bun.file(`${import.meta.dir}/../../../protocol/fixtures/push/alert.json`).text());
  const jws = await openPushText(new Uint8Array(Buffer.from(f.privateKey, "base64url")), f.sealed);
  expect(jws).toBe(f.jws);
  const { claims } = await verify("lm-alert", jws, { now: f.now, id: f.aid });
  expect(claims).toEqual(f.claims);
  expect(claims.did).toBe(f.did);
});
