// The device list a hosted assistant mirrors at its gateway (lm-devices): its devices' keys and names, friends'
// keys and spent friend tickets.
import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { openDatabase } from "../../src/db/database.ts";
import { RelayGate } from "../../src/relay/gate.ts";
import { EventHub } from "../../src/core/events.ts";
import { DeviceRegistry } from "../../src/devices/device-registry.ts";
import { Gateway } from "../../src/relay/gateway.ts";
import { friendKeysFrom, GatewayMirror, spentFriendTicketsFrom, type FriendKey } from "../../src/relay/gateway-mirror.ts";
import { generateIdentity, verify } from "../../src/relay/signed.ts";
import type { StorageBoot } from "../../src/core/paths.ts";

describe("gateway mirror", () => {
  test("Each relay device's name goes with the list, as the apps list it (numbered, at most 64 characters); none, no field", async () => {
    const assistant = await generateIdentity();
    const now = 1_800_000_000;
    const db = openDatabase(":memory:");
    const devices = new DeviceRegistry(db, new EventHub(db));
    await devices.ensureHostDevice("This Mac", "mac"); // no relay key: not on the list, but counted for numbering
    const bodies: Array<Record<string, unknown>> = [];
    const gateway = new Gateway({
      identity: assistant,
      url: () => "http://gateway.internal",
      generation: 1,
      now: () => now,
      fetch: (async (_url: string, init: RequestInit) => {
        const { claims } = await verify("lm-devices", JSON.parse(String(init.body)).jws, { now: now + 10, id: assistant.id });
        bodies.push(claims);
        return Response.json({ devices: 1 });
      }) as unknown as typeof fetch,
    });
    const mirror = new GatewayMirror({ gateway, devices });
    mirror.start();
    await mirror.settled();
    expect(bodies.at(-1)).not.toHaveProperty("names");
    const [a, b, c] = ["a", "b", "c"].map((x) => x.repeat(43));
    await devices.addRelayDevice(a!, "iPhone", "iphone");
    await mirror.settled();
    await devices.addRelayDevice(b!, "iPhone", "iphone");
    await mirror.settled();
    await devices.addRelayDevice(c!, "This Mac " + "x".repeat(80), "mac");
    await mirror.settled();
    expect(bodies.at(-1)).toMatchObject({ dids: [a, b, c], names: { [a!]: "iPhone", [b!]: "iPhone (2)" } });
    expect((bodies.at(-1)!.names as Record<string, string>)[c!]).toBe(("This Mac " + "x".repeat(80)).slice(0, 64));
    // Removing one renumbers the rest, and the list goes again.
    devices.remove(devices.list().find((d) => d.relay && d.name === "iPhone")!.id);
    await mirror.settled();
    mirror.stop();
    expect(bodies.at(-1)).toMatchObject({ dids: [b, c], names: { [b!]: "iPhone" } });
  });

  // A torn storage index (production, 2026-12-20) left the folder off for days with nothing said: what the boot's
  // storage step did goes with the up report when it wasn't a plain mount, so the cloud alerts.
  test("the boot's storage repair or failure goes with the list; a plain mount, nothing", async () => {
    const assistant = await generateIdentity();
    const now = 1_800_000_000;
    const db = openDatabase(":memory:");
    const devices = new DeviceRegistry(db, new EventHub(db));
    const bodies: Array<Record<string, unknown>> = [];
    const gateway = new Gateway({
      identity: assistant,
      url: () => "http://gateway.internal",
      generation: 1,
      now: () => now,
      fetch: (async (_url: string, init: RequestInit) => {
        bodies.push((await verify("lm-devices", JSON.parse(String(init.body)).jws, { now: now + 10, id: assistant.id })).claims);
        return Response.json({ devices: 0 });
      }) as unknown as typeof fetch,
    });
    const sent = async (storage?: StorageBoot) => {
      const mirror = new GatewayMirror({ gateway, devices, ...(storage ? { storage } : {}) });
      mirror.start();
      await mirror.settled();
      mirror.stop();
      return bodies.at(-1)!.storage;
    };
    const bootId = "6f1c7a0e-3b8e-4d7e-9a51-0b8d2f6c9e11";
    expect(await sent({ bootId, result: "wal" })).toEqual({ bootId, result: "wal" });
    expect(await sent({ bootId, result: "off", step: "config" })).toEqual({ bootId, result: "off", step: "config" });
    expect(await sent({ bootId, result: "on" })).toBeUndefined();
    expect(await sent()).toBeUndefined();
  });

  test("friends' keys: active ones as friend, removed ones as removed, never invited, requested or any other status", () => {
    // Only the columns the mirror reads (the friends table has more).
    const db = new Database(":memory:");
    db.run("CREATE TABLE friends (aid TEXT PRIMARY KEY, status TEXT NOT NULL, updated_at INTEGER NOT NULL)");
    const add = (aid: string, status: string, at: number) => db.query("INSERT INTO friends VALUES (?, ?, ?)").run(aid, status, at);
    add("a-friend", "friends", 1);
    add("b-invited", "invited", 2);
    add("c-requested", "requested", 3);
    add("d-removed", "removed", 4);
    add("e-other", "blocked", 5); // no such status: never mirrored
    add("f-friend", "friends", 6);
    expect(friendKeysFrom(db)).toEqual([
      { did: "f-friend", state: "friend" },
      { did: "a-friend", state: "friend" },
      { did: "d-removed", state: "removed" },
    ]);
  });

  test("spent friend tickets: used up (spent or out of tries) and unexpired friend invites, full jti, newest first; never device tickets or intros", async () => {
    const assistant = await generateIdentity();
    const db = openDatabase(":memory:");
    let nowMs = 1_800_000_000_000;
    const now = Math.floor(nowMs / 1000);
    const gate = new RelayGate({ identity: assistant, db, devices: { byDid: () => undefined }, now: () => nowMs });
    const spent = await gate.issueTicket((now + 3600) * 1000, { friend: true });
    const later = await gate.issueTicket((now + 7200) * 1000, { friend: true });
    const unused = await gate.issueTicket((now + 3600) * 1000, { friend: true });
    const worn = await gate.issueTicket((now + 3600) * 1000, { friend: true });
    const device = await gate.issueTicket((now + 3600) * 1000);
    for (const t of [spent, later, device]) expect(await gate.redeemTicket(t.jti, t.secret)).toBe(true);
    for (let i = 0; i < 3; i++) expect(await gate.admit("did", { ticket: worn.ticket }, now)).toMatchObject({ ok: true });
    db.query("INSERT INTO relay_tickets (jti, expires_at, secret_hash) VALUES ('intro:x', ?, NULL)").run(now + 3600);
    expect(spent.jti.startsWith("friend:")).toBe(true);
    expect(spentFriendTicketsFrom(db, now).sort()).toEqual([later.jti, spent.jti, worn.jti].sort());
    expect(spentFriendTicketsFrom(db, now)[0]).toBe(later.jti);
    expect(spentFriendTicketsFrom(db, now)).not.toContain(unused.jti);
    expect(spentFriendTicketsFrom(db, now, 1)).toEqual([later.jti]);
    nowMs += 3601_000; // the 1-hour ones expired: they wake nothing any more anyway
    expect(spentFriendTicketsFrom(db, now + 3601)).toEqual([later.jti]);
  });

  test("spent friend tickets go in the signed list (at most 100), and friendsChanged sends them at once; none: no field", async () => {
    const assistant = await generateIdentity();
    const bodies: Array<Record<string, unknown>> = [];
    let spent: string[] = [];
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
      spentFriendTickets: () => spent,
    });
    mirror.start();
    await mirror.settled();
    spent = Array.from({ length: 120 }, (_, i) => `friend:${i}`); // the invite was opened: became friends
    mirror.friendsChanged();
    await mirror.settled();
    mirror.stop();
    expect(bodies).toHaveLength(2);
    expect(bodies[0]).not.toHaveProperty("spentFriendTickets");
    expect(bodies[1]!.spentFriendTickets).toEqual(spent.slice(0, 100));
  });

  test("friend keys go in the signed list, and a status change sends it again at once", async () => {
    const assistant = await generateIdentity();
    const friend = "f".repeat(43);
    const bodies: Array<Record<string, unknown>> = [];
    let friends: FriendKey[] = [{ did: friend, state: "friend" }];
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
      devices: { relayDids: () => ["d".repeat(43)], relayNames: () => ({}), onChanged: () => () => {} },
      friends: () => friends,
    });
    mirror.start();
    await mirror.settled();
    friends = [{ did: friend, state: "removed" }]; // Remove
    mirror.friendsChanged();
    await mirror.settled();
    friends = [];
    mirror.friendsChanged();
    await mirror.settled();
    mirror.stop();
    expect(bodies).toHaveLength(3);
    expect(bodies[0]).toMatchObject({ aid: assistant.id, dids: ["d".repeat(43)], friends: [{ did: friend, state: "friend" }] });
    expect(bodies[1]).toMatchObject({ friends: [{ did: friend, state: "removed" }] });
    expect(bodies[2]).not.toHaveProperty("friends");
    expect((bodies[1]!.iat as number) > (bodies[0]!.iat as number)).toBe(true);
  });

  test("not hosted (no gateway url): friendsChanged sends nothing", async () => {
    let calls = 0;
    const mirror = new GatewayMirror({
      gateway: new Gateway({
        identity: await generateIdentity(),
        url: () => undefined,
        generation: 1,
        fetch: (async () => {
          calls++;
          return new Response("{}");
        }) as unknown as typeof fetch,
      }),
      devices: { relayDids: () => [], relayNames: () => ({}), onChanged: () => () => {} },
      friends: () => [{ did: "f".repeat(43), state: "friend" }],
    });
    mirror.start();
    mirror.friendsChanged();
    await mirror.settled();
    mirror.stop();
    expect(calls).toBe(0);
  });
});
