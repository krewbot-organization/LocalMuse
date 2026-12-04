// A move to the cloud's pieces (localmuse-cloud PROTOCOL.md "Moving a Mac's assistant to the cloud"): the channel's
// cryptography against the cloud's vectors (protocol/fixtures/cloud/move.json, its vectors/move.json byte for byte),
// the channel over a splice with a body bigger than its window, the ticket's check, the pre-checks, the handoff.
import { describe, expect, test } from "bun:test";
import type { JWK } from "jose";
import { Value } from "@sinclair/typebox/value";
import { Channel, spliceUrl } from "../../src/move/channel.ts";
import { checkTicket, limitsOf, preChecks, sizeCheck } from "../../src/move/cloud.ts";
import {
  channelKeys,
  decryptResult,
  ecdh,
  fromBase64url,
  importEcdhPrivate,
  open,
  publicOf,
  seal,
  WINDOW,
  RECORD_MAX,
} from "../../src/move/crypto.ts";
import { handOff, type MoveFile } from "../../src/move/target.ts";
import { base64url, generateIdentity, keyId, sign } from "../../src/relay/signed.ts";
import { IDENTITY_SECRET } from "../../src/relay/identity.ts";
import { DEFAULT_MOVE_KEY_IDS, moveKeyIdsOf, SettingsSchema, type SettingsData } from "../../src/settings/settings-file.ts";
import { ATTEST_SECRET } from "../../src/relay/attest.ts";
import type { Device, Schedule, Skill } from "../../src/protocol/models.ts";
import v from "../../../protocol/fixtures/cloud/move.json";

describe("the pinned move keys (the cloud's §12: the new key ID ships before the old one retires)", () => {
  test("two pinned key IDs: a ticket from each verifies; one from an unpinned key is refused", async () => {
    const t = v.ticket;
    const [next, other] = await Promise.all([generateIdentity(), generateIdentity()]);
    const fromNext = await sign("lm-move-ticket", t.claims, next);
    const fromOther = await sign("lm-move-ticket", t.claims, other);
    const pinned = { moveKeyIds: [t.moveKeyId, next.id], aid: t.claims.aid, now: t.now };
    expect(await checkTicket(t.jws, pinned)).toMatchObject({ moveId: t.claims.moveId });
    expect(await checkTicket(fromNext, pinned)).toMatchObject({ moveId: t.claims.moveId });
    await expect(checkTicket(fromOther, pinned)).rejects.toThrow(/isn't signed by a move key/);
    // The old one retired: only the new key's tickets.
    await expect(checkTicket(t.jws, { ...pinned, moveKeyIds: [next.id] })).rejects.toThrow(/isn't signed by a move key/);
  });

  test("settings.json's cloud.moveKeyIds: a list of key IDs, else the pinned default", () => {
    const id = v.ticket.moveKeyId;
    expect(moveKeyIdsOf({ cloud: { moveKeyIds: [id, "y".repeat(43)] } } as SettingsData)).toEqual([id, "y".repeat(43)]);
    expect(moveKeyIdsOf({} as SettingsData)).toEqual(DEFAULT_MOVE_KEY_IDS);
    expect(Value.Check(SettingsSchema, { cloud: { moveKeyIds: [id, "y".repeat(43)] } })).toBe(true);
    expect(Value.Check(SettingsSchema, { cloud: { moveKeyIds: [] } })).toBe(false);
    expect(Value.Check(SettingsSchema, { cloud: { moveKeyIds: [id, id] } })).toBe(false);
    expect(Value.Check(SettingsSchema, { cloud: { moveKeyIds: ["short"] } })).toBe(false);
    expect(Value.Check(SettingsSchema, { cloud: { moveKeyId: id } })).toBe(false); // the one-key shape never shipped
  });
});

describe("the move channel's cryptography, on the cloud's vectors", () => {
  test("both ends derive the vectors' keys and open each other's records, in order only", async () => {
    const c = v.channel;
    const shared = await ecdh(await importEcdhPrivate(c.macPrivateJwk as JWK), publicOf(c.transferPrivateJwk as JWK));
    const k = await channelKeys(shared, fromBase64url(c.salt), c.moveId);
    expect(base64url(k.raw)).toBe(c.keys);
    for (const r of c.mac) expect(base64url((await open(k.mac, fromBase64url(r.record))).payload)).toBe(r.payload);
    for (const r of c.machine) expect(base64url((await open(k.machine, fromBase64url(r.record))).payload)).toBe(r.payload);
    const again = await channelKeys(shared, fromBase64url(c.salt), c.moveId);
    expect(base64url(await seal(again.mac, c.mac[0]!.type, fromBase64url(c.mac[0]!.payload)))).toBe(c.mac[0]!.record);
    expect(open(again.mac, fromBase64url(c.mac[2]!.record))).rejects.toThrow(); // out of order
  });

  test("the ticket checks out against the pinned key only; the handoff box opens with the sealing key", async () => {
    const t = v.ticket;
    const now = t.now;
    expect(await checkTicket(t.jws, { moveKeyIds: [t.moveKeyId], aid: t.claims.aid, now })).toMatchObject({ moveId: t.claims.moveId });
    await expect(checkTicket(t.jws, { moveKeyIds: ["x".repeat(43)], aid: t.claims.aid, now })).rejects.toThrow(
      /isn't signed by a move key/,
    );
    await expect(checkTicket(t.jws, { moveKeyIds: [], aid: t.claims.aid, now })).rejects.toThrow(/isn't signed by a move key/);
    await expect(checkTicket(t.jws, { moveKeyIds: [t.moveKeyId], aid: "another-aid", now })).rejects.toThrow(/another assistant/);
    const key = await importEcdhPrivate(v.handoff.sealingPrivateJwk as JWK);
    expect(await decryptResult(v.handoff.box, key, v.handoff.moveId)).toBe(v.handoff.plain);
  });
});

/** A splice like the gateway's: two WebSocket ends joined by move ID, messages copied as they are. */
function splice() {
  type D = { id: string; side: string };
  const ends = new Map<string, Map<string, import("bun").ServerWebSocket<D>>>();
  const held = new Map<string, (string | Uint8Array)[]>();
  const server = Bun.serve<D, never>({
    port: 0,
    fetch(req, srv) {
      const u = new URL(req.url);
      const id = u.pathname.split("/")[3]!;
      return srv.upgrade(req, { data: { id, side: u.searchParams.get("side")! } }) ? undefined : new Response("no", { status: 400 });
    },
    websocket: {
      open(ws) {
        const m = ends.get(ws.data.id) ?? new Map();
        ends.set(ws.data.id, m);
        m.set(ws.data.side, ws);
        if (m.size === 2) for (const x of held.get(ws.data.id)?.splice(0) ?? []) ws.send(x);
      },
      message(ws, msg) {
        const other = ends.get(ws.data.id)?.get(ws.data.side === "mac" ? "machine" : "mac");
        const data = typeof msg === "string" ? msg : new Uint8Array(msg);
        if (other) other.send(data);
        else held.set(ws.data.id, [...(held.get(ws.data.id) ?? []), data]);
      },
      close(ws) {
        ends
          .get(ws.data.id)
          ?.get(ws.data.side === "mac" ? "machine" : "mac")
          ?.close();
        ends.delete(ws.data.id);
      },
    },
  });
  return { url: `http://127.0.0.1:${server.port}`, stop: () => server.stop(true) };
}

describe("the move channel over a splice", () => {
  test("a request with a body past the window and its answer; the Mac refuses an end that isn't the ticket's", async () => {
    const s = splice();
    try {
      const moveId = crypto.randomUUID();
      const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
      const transferKey = (await crypto.subtle.exportKey("jwk", pair.privateKey)) as JWK;
      const fingerprint = await keyId(publicOf(transferKey));
      const machine = Channel.machine(spliceUrl(s.url, moveId, "machine"), { moveId, transferKey });
      const mac = await Channel.mac(spliceUrl(s.url, moveId, "mac"), { moveId, fingerprint });
      const m = await machine;
      const big = crypto.getRandomValues(new Uint8Array(65536)); // a pattern repeated past the window
      const body = new Uint8Array(RECORD_MAX * (WINDOW + 8) + 123);
      for (let i = 0; i < body.length; i += big.length) body.set(big.subarray(0, Math.min(big.length, body.length - i)), i);
      const served = (async () => {
        const { head, body: b } = await m.next();
        const got = new Uint8Array(await new Response(b).arrayBuffer());
        await m.send(
          { status: 200 },
          new TextEncoder().encode(JSON.stringify({ path: head.path, length: got.length, same: Buffer.compare(got, body) === 0 })),
        );
      })();
      await mac.send({ method: "PUT", path: "/transfer/db", headers: {} }, new Blob([body]));
      const answer = await mac.nextWhole();
      await served;
      expect(answer.head.status).toBe(200);
      expect(JSON.parse(new TextDecoder().decode(answer.body))).toEqual({ path: "/transfer/db", length: body.length, same: true });
      mac.close();

      // Another key at the Machine's end than the ticket names: the Mac closes before anything is sent.
      const other = crypto.randomUUID();
      const wrong = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
      void Channel.machine(spliceUrl(s.url, other, "machine"), {
        moveId: other,
        transferKey: (await crypto.subtle.exportKey("jwk", wrong.privateKey)) as JWK,
      }).catch(() => undefined);
      expect(Channel.mac(spliceUrl(s.url, other, "mac"), { moveId: other, fingerprint })).rejects.toThrow(/isn't the one the ticket names/);
    } finally {
      s.stop();
    }
  }, 60_000);
});

describe("the pre-checks (§7.2)", () => {
  const device = (name: string, platform: Device["platform"], o: Partial<Device> = {}): Device => ({
    id: name,
    name,
    platform,
    isHost: false,
    pairedAt: 0,
    connected: false,
    relay: true,
    ...o,
  });
  const host = device("This Mac", "mac", { isHost: true, relay: undefined });

  test("devices past the cap stop it, the moving Mac counted as the one Mac; direct-only devices stop it", () => {
    const ok = preChecks({ devices: [host, device("Phone", "iphone")], maxDevices: { mac: 1, mobile: 2 }, schedules: [], skills: [] });
    expect(ok.every((c) => c.ok)).toBe(true);
    const over = preChecks({ devices: [host, device("Other Mac", "mac")], maxDevices: { mac: 1, mobile: 2 }, schedules: [], skills: [] });
    expect(over.find((c) => c.name === "Devices")).toMatchObject({ ok: false, detail: expect.stringContaining("2 Macs") });
    const direct = preChecks({
      devices: [host, device("Old iPad", "iphone", { relay: undefined })],
      maxDevices: { mac: 1, mobile: 2 },
      schedules: [],
      skills: [],
    });
    expect(direct.find((c) => c.name === "Devices on the relay")).toMatchObject({ ok: false, detail: expect.stringContaining("Old iPad") });
  });

  test('the texts the person reads say no internals, end with a period, and say "your Mac" (UX-06, UX-21, UX-32)', () => {
    const checks = preChecks({
      devices: [host, device("Other Mac", "mac"), device("Old iPad", "iphone", { relay: undefined })],
      maxDevices: { mac: 1, mobile: 2 },
      schedules: [{ kind: "task", title: "Morning texts", prompt: "Read my Messages", paused: false } as Schedule],
      skills: [],
    });
    expect(checks.find((c) => c.name === "Devices on the relay")!.detail).toBe(
      "These devices can't follow it yet: Old iPad. Open KrewBot on each one first, or remove it in Devices.",
    );
    expect(checks.find((c) => c.name === "Devices")!.detail).toBe(
      "Too many devices for the cloud: 2 Macs (your plan allows 1, your Mac included). Remove some in Devices first.",
    );
    expect(checks.find((c) => c.name === "Mac tools")!.detail).toBe(
      "These use your Mac's own apps and will run only while your Mac is awake: Morning texts.",
    );
    for (const c of checks) {
      expect(c.detail).not.toMatch(/relay|gateway|this Mac/i);
      expect(c.detail!.endsWith(".")).toBe(true);
    }
  });

  test("with the relay's device cap paused (cloud D132), devices past the account's cap don't stop it", () => {
    const devices = [host, device("Other Mac", "mac"), device("Phone", "iphone"), device("iPad", "iphone"), device("Phone 2", "iphone")];
    const checks = preChecks({ devices, maxDevices: { mac: 1, mobile: 2 }, schedules: [], skills: [], capEnforced: false });
    expect(checks.find((c) => c.name === "Devices")).toEqual({ name: "Devices", ok: true, detail: "5 devices." });
  });

  test("D232: a storage folder past the plan's storage, or the rest past the volume, stops it, saying which", () => {
    const GB = 1024 ** 3;
    const check = (size: { storage: number; rest: number; quota?: number }) =>
      preChecks({ devices: [host], maxDevices: { mac: 1, mobile: 2 }, schedules: [], skills: [], size }).find((c) => c.name === "Size")!;
    expect(check({ storage: 4 * GB, rest: 0.5 * GB, quota: 10 * GB })).toEqual({
      name: "Size",
      ok: true,
      detail: "4.5 GB to move, within your plan.",
    });
    expect(check({ storage: 140 * GB, rest: 2 * GB, quota: 100 * GB })).toEqual({
      name: "Size",
      ok: false,
      detail:
        "Too big for the cloud: your storage folder holds 140 GB and your plan's storage holds 100 GB. Delete some files first, or choose a bigger plan.",
    });
    expect(check({ storage: 0, rest: 12 * GB, quota: 10 * GB })).toEqual({
      name: "Size",
      ok: false,
      detail:
        "Too big for the cloud: everything outside the storage folder comes to 12 GB and the cloud holds 8.4 GB of it. Delete some files first.",
    });
    expect(check({ storage: 11 * GB, rest: 12 * GB, quota: 10 * GB }).detail).toContain(
      "your plan's storage holds 10 GB, and everything outside",
    );
    // An app that doesn't send the plan's storage: only the volume is checked.
    expect(check({ storage: 400 * GB, rest: 1 * GB }).ok).toBe(true);
    // An older cloud (no limits): the volume holds 9e9 bytes; just under fits, just over doesn't.
    expect(sizeCheck({ storage: 0, rest: 9e9 }).ok).toBe(true);
    expect(sizeCheck({ storage: 0, rest: 9e9 + 1 }).ok).toBe(false);
    // The cloud's volume limit, when it sends one, replaces the fallback, larger or smaller.
    expect(sizeCheck({ storage: 0, rest: 9.5e9, volume: 20e9 }).ok).toBe(true);
    expect(sizeCheck({ storage: 0, rest: 6 * GB, volume: 5 * GB }).detail).toContain("comes to 6 GB and the cloud holds 5 GB of it");
  });

  test("D232: the cloud's limits are read from its answer only when both are whole byte counts", () => {
    expect(limitsOf({ storageBytes: 10, volumeBytes: 20 })).toEqual({ storageBytes: 10, volumeBytes: 20 });
    for (const bad of [
      undefined,
      null,
      {},
      { storageBytes: 10 },
      { storageBytes: -1, volumeBytes: 1 },
      { storageBytes: "1", volumeBytes: 1 },
      { storageBytes: 1.5, volumeBytes: 1 },
    ])
      expect(limitsOf(bad)).toBeUndefined();
  });

  test("tasks and skills that use the Mac's own apps are listed, without stopping it", () => {
    const task = { kind: "task", title: "Morning texts", prompt: "Read my Messages", paused: false } as Schedule;
    const plain = { kind: "task", title: "News", prompt: "Summarize the news", paused: false } as Schedule;
    const skill = { name: "agenda", description: "Adds events to Calendar", enabled: true } as Skill;
    const checks = preChecks({ devices: [host], maxDevices: { mac: 1, mobile: 2 }, schedules: [task, plain], skills: [skill] });
    const mac = checks.find((c) => c.name === "Mac tools")!;
    expect(mac.ok).toBe(true);
    expect(mac.detail).toContain("Morning texts");
    expect(mac.detail).toContain("agenda");
    expect(mac.detail).not.toContain("News");
  });
});

describe("the handoff (§7.5)", () => {
  async function setUp() {
    const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign"])) as CryptoKeyPair;
    const identity = JSON.stringify(await crypto.subtle.exportKey("jwk", pair.privateKey));
    const sealing = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, ["deriveBits"])) as CryptoKeyPair;
    const sealTo = publicOf((await crypto.subtle.exportKey("jwk", sealing.publicKey)) as JWK);
    const store = new Map<string, string>([[IDENTITY_SECRET, identity]]);
    const secrets = {
      get: async (n: string) => store.get(n),
      set: async (n: string, val: string) => void store.set(n, val),
      delete: async (n: string) => void store.delete(n),
      list: async () => [...store.keys()],
    };
    const move: MoveFile = { moveId: crypto.randomUUID(), code: "c", key: {} as JWK, sealTo };
    return { identity, sealing, store, secrets, move };
  }

  test("the moved identity and data key go encrypted to the sealing key; asked again while the cloud is busy; the lm-attest is kept", async () => {
    const { identity, sealing, store, secrets, move } = await setUp();
    const bodies: { jws: string }[] = [];
    const answers = [
      new Response(JSON.stringify({ error: "try_later" }), { status: 503 }),
      new Response(JSON.stringify({ attest: "a.b.c" }), { status: 200 }),
    ];
    const fetch = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return answers.shift()!;
    }) as unknown as typeof globalThis.fetch;
    await handOff({ gateway: "http://gw", move, secrets: secrets as never, dataKey: "dk", generation: 3, fetch, everyMs: 1 });
    expect(bodies).toHaveLength(2);
    const claims = JSON.parse(Buffer.from(bodies[1]!.jws.split(".")[1]!, "base64url").toString());
    expect(claims).toMatchObject({ moveId: move.moveId, generation: 3 });
    expect(claims.nonce).not.toBe(JSON.parse(Buffer.from(bodies[0]!.jws.split(".")[1]!, "base64url").toString()).nonce);
    expect(JSON.parse(await decryptResult(claims.keys, sealing.privateKey, move.moveId))).toEqual({ identity, dataKey: "dk" });
    expect(store.get(ATTEST_SECRET)).toBe("a.b.c");
  });

  test("the gateway failing (500 internal, a proxy's 502) is asked again, not taken as a refusal: a repeat after it was taken answers 200", async () => {
    const { store, secrets, move } = await setUp();
    const answers = [
      new Response(JSON.stringify({ error: "internal" }), { status: 500 }),
      new Response("bad gateway", { status: 502 }),
      new Response(JSON.stringify({ attest: "a.b.c" }), { status: 200 }),
    ];
    let calls = 0;
    const fetch = (async () => (calls++, answers.shift()!)) as unknown as typeof globalThis.fetch;
    await handOff({ gateway: "http://gw", move, secrets: secrets as never, dataKey: "dk", generation: 1, fetch, everyMs: 1 });
    expect(calls).toBe(3);
    expect(store.get(ATTEST_SECRET)).toBe("a.b.c");
  });

  test("a refusal throws (the final copy isn't taken: the Mac stays in charge)", async () => {
    const { secrets, move } = await setUp();
    const fetch = (async () =>
      new Response(JSON.stringify({ error: "wrong_identity" }), { status: 409 })) as unknown as typeof globalThis.fetch;
    expect(handOff({ gateway: "http://gw", move, secrets: secrets as never, dataKey: "dk", generation: 1, fetch })).rejects.toThrow(
      /wrong_identity/,
    );
  });
});
