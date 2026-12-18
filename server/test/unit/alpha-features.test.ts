// Alpha features (docs/localmuse/alpha-features.md): off unless settings.json says true; turning one on is a
// loosening (an Ask-only card when the assistant asks), off isn't; while Friends is off the gateway mirror marks
// every friend "paused" with `friendsPaused: true` (the cloud's lm-devices contract), back on drops both.
import { describe, expect, test } from "bun:test";
import { alphaFeatures, alphaOn, alphaTurnedOn } from "../../src/settings/features.ts";
import { criticalChanges, looseningChanges } from "../../src/security/critical.ts";
import { Gateway } from "../../src/relay/gateway.ts";
import { GatewayMirror, type FriendKey } from "../../src/relay/gateway-mirror.ts";
import { generateIdentity, verify } from "../../src/relay/signed.ts";

describe("alpha features", () => {
  test("off unless true; unknown ids are ignored; features not alpha count as on", () => {
    expect(alphaOn({}, "friends")).toBe(false);
    expect(alphaOn({ alpha: { friends: false } }, "friends")).toBe(false);
    expect(alphaOn({ alpha: { friends: true } }, "friends")).toBe(true);
    expect(alphaOn({ alpha: { ideas: false } }, "ideas")).toBe(true);
    expect(alphaOn({}, "workers")).toBe(true);
    // smallMacLocalModels is no longer alpha (local models from 18 GB for everyone): a settings.json that still
    // has it is read as before, the key ignored, and Settings → Alpha features doesn't list it.
    expect(alphaFeatures({ alpha: { friends: true, ideas: true, gone: true, smallMacLocalModels: true } })).toEqual([
      expect.objectContaining({ id: "friends", title: "Friends", enabled: true }),
      expect.objectContaining({ id: "voiceCalls", title: "Voice calls", enabled: false }),
      expect.objectContaining({ id: "cua", title: "Computer use", enabled: false }),
    ]);
    expect(alphaOn({}, "voiceCalls")).toBe(false);
    expect(alphaOn({ alpha: { voiceCalls: true } }, "voiceCalls")).toBe(true);
  });

  test("turning one on is a loosening (Ask-only for the assistant); turning it off isn't", () => {
    expect(alphaTurnedOn({}, { alpha: { friends: true } })).toEqual(["Friends (alpha) turned on"]);
    expect(looseningChanges({}, { alpha: { friends: true } })).toContain("Friends (alpha) turned on");
    expect(criticalChanges({}, { alpha: { friends: true } })).toContain("Friends (alpha) turned on");
    expect(looseningChanges({ alpha: { friends: true } }, {})).toEqual([]);
    expect(looseningChanges({ alpha: { friends: true } }, { alpha: { friends: true } })).toEqual([]);
  });

  test("Friends off: the mirror sends every active friend as paused, with friendsPaused; on again, as before", async () => {
    const assistant = await generateIdentity();
    const bodies: Array<Record<string, unknown>> = [];
    const friends: FriendKey[] = [
      { did: "a".repeat(43), state: "friend" },
      { did: "r".repeat(43), state: "removed" },
    ];
    let on = true;
    const mirror = new GatewayMirror({
      gateway: new Gateway({
        identity: assistant,
        url: () => "http://gateway.internal",
        generation: 1,
        fetch: (async (_url: string, init: RequestInit) => {
          const { claims } = await verify("lm-devices", JSON.parse(String(init.body)).jws, {
            now: Math.floor(Date.now() / 1000) + 10,
            id: assistant.id,
          });
          bodies.push(claims);
          return new Response("{}", { status: 200 });
        }) as unknown as typeof fetch,
      }),
      devices: { relayDids: () => [], relayNames: () => ({}), onChanged: () => () => {} },
      friends: () => friends,
      friendsPaused: () => !on,
    });
    mirror.start();
    await mirror.settled();
    on = false;
    mirror.friendsChanged();
    await mirror.settled();
    on = true;
    mirror.friendsChanged();
    await mirror.settled();
    mirror.stop();
    expect(bodies[0]).toMatchObject({ friends });
    expect(bodies[0]).not.toHaveProperty("friendsPaused");
    expect(bodies[1]).toMatchObject({
      friendsPaused: true,
      friends: [
        { did: "a".repeat(43), state: "paused" },
        { did: "r".repeat(43), state: "removed" },
      ],
    });
    expect(bodies[2]).toMatchObject({ friends });
    expect(bodies[2]).not.toHaveProperty("friendsPaused");
  });
});
