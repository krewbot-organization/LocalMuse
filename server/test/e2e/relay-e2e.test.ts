// The whole path through the relay, end to end: the real relay (localmuse-relay's Bun build, from the
// sibling checkout or RELAY_DIR), a real server linked to it, and a simulated iPhone that pairs with a QR
// ticket, chats over the WebRTC data channel, comes back with its pass, and is shut out once removed.
// Skipped when the relay checkout isn't there (CI without it).
import { afterAll, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { pairDevice } from "../../src/client/client.ts";
import { kvSet } from "../../src/db/database.ts";
import type { PublicJwk } from "../../src/protocol/http.ts";
import { ErrorCodes } from "../../src/protocol/methods.ts";
import { loadIdentity } from "../../src/relay/identity.ts";
import { keyId, sign, verify } from "../../src/relay/signed.ts";
import { keyProof, pairNonce, RelayDevice } from "../support/relay-device.ts";

const RELAY_DIR = process.env.RELAY_DIR ?? resolve(import.meta.dir, "../../../../localmuse-relay");
// RELAY_URL points at a relay already running (e.g. the Cloudflare build under `wrangler dev`) instead.
const RELAY_URL = process.env.RELAY_URL;
const haveRelay = !!RELAY_URL || existsSync(join(RELAY_DIR, "src/bun.ts"));

let relay: { url: string; stop(): void };
const RELAY_IDLE_MS = 1000;
let t: TestServer;

async function until<T>(what: string, f: () => Promise<T | undefined> | T | undefined, ms = 15_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) {
    const v = await f();
    if (v !== undefined && v !== false) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}

describe.skipIf(!haveRelay)("through the relay, end to end", () => {
  beforeAll(async () => {
    if (RELAY_URL) relay = { url: RELAY_URL, stop() {} };
    else {
      const { startRelay } = await import(join(RELAY_DIR, "src/bun.ts"));
      const { FakeTurn } = await import(join(RELAY_DIR, "src/turn.ts"));
      // No accounts: nothing gets TURN, so the peers connect directly (host candidates), as on one network.
      // A short idle time: a connected channel must outlive it (the relay lets go once it's connected).
      relay = startRelay({ port: 0, turn: new FakeTurn(), idleTimeoutMs: RELAY_IDLE_MS });
    }
    t = await startTestServer();
    const file = join(t.dirs.dataDir, "settings.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), relay: { url: relay.url } }, null, 2));
    await until("the link", async () => (await t.host.call("relay.status", {})).link === "ready");
  }, 30_000);
  afterAll(async () => {
    await t?.stop();
    relay?.stop();
  });

  test("a phone pairs with a QR ticket, chats over the data channel, and comes back with its pass", async () => {
    const { aid } = await t.host.call("relay.status", {});
    const phone = await RelayDevice.create();
    const ticket = await t.app.services.relayGate.issueTicket();

    const first = await phone.connect(relay.url, aid, ticket, { name: "Lee's iPhone", platform: "iphone" });
    // Paired: the host sees it, connected, under the name it gave.
    const { devices } = await t.host.call("devices.list", {});
    expect(devices.find((d) => d.id === first.deviceId)).toMatchObject({ name: "Lee's iPhone", platform: "iphone", connected: true });

    // The app's own RPC and events, over WebRTC.
    t.fake.enqueue({ text: "Hello through the relay." });
    const { chat } = await first.client.call("chats.create", { title: "Away" });
    await first.client.call("messages.send", { chatId: chat.id, text: "hi" });
    const done = await first.client.waitFor(
      (e) =>
        e.type === "message.upserted" && e.message.chatId === chat.id && e.message.author === "agent" && e.message.status === "complete",
      60_000,
    );
    if (done.type === "message.upserted") expect(textOf(done.message)).toBe("Hello through the relay.");
    expect(first.client.contractViolations).toEqual([]);
    first.close();
    await until(
      "the device to show as disconnected",
      async () => !(await t.host.call("devices.list", {})).devices.find((d) => d.id === first.deviceId)?.connected,
    );

    // The ticket was single use; the pass brings the same device back.
    const stranger = await RelayDevice.create();
    await expect(stranger.connect(relay.url, aid, ticket)).rejects.toThrow("rejected");
    const again = await phone.connect(relay.url, aid, { pass: first.pass });
    expect(again.deviceId).toBe(first.deviceId);
    expect((await again.client.call("chats.list", {})).chats.some((c) => c.id === chat.id)).toBe(true);
    again.close();
  }, 120_000);

  test("a removed device's pass no longer gets it in; a pass for one device doesn't work for another", async () => {
    const { aid } = await t.host.call("relay.status", {});
    const mac = await RelayDevice.create();
    const c = await mac.connect(relay.url, aid, await t.app.services.relayGate.issueTicket(), { name: "Work Mac", platform: "mac" });
    c.close();
    const thief = await RelayDevice.create();
    await expect(thief.connect(relay.url, aid, { pass: c.pass })).rejects.toThrow();
    await t.host.call("devices.remove", { deviceId: c.deviceId });
    // Said as such (the relay passes the code on): the device stops trying and asks to pair again.
    await expect(mac.connect(relay.url, aid, { pass: c.pass })).rejects.toThrow("unknown_device");
  }, 60_000);

  test("an answer whose DTLS fingerprint isn't signed by the device's own key is cut off (R5)", async () => {
    const { aid } = await t.host.call("relay.status", {});
    const phone = await RelayDevice.create();
    const mitm = await RelayDevice.create();
    const ticket = await t.app.services.relayGate.issueTicket();
    await expect(phone.connect(relay.url, aid, ticket, undefined, mitm.identity)).rejects.toThrow();
    expect((await t.host.call("devices.list", {})).devices.some((d) => d.name === "Test iPhone" && d.connected)).toBe(false);
    expect(t.app.services.relaySessions.count).toBe(0);
  }, 60_000);

  test("a ticket without the QR's secret pairs nothing: whoever relays it can't use it, and the real phone still can", async () => {
    const { aid } = await t.host.call("relay.status", {});
    const before = (await t.host.call("devices.list", {})).devices.length;
    const qr = await t.app.services.relayGate.issueTicket();
    // The relay (or anyone copying the connect) sees only the ticket: it tries with its own key, no secret,
    // then with a guessed one.
    const relayKey = await RelayDevice.create();
    await expect(relayKey.connect(relay.url, aid, { ticket: qr.ticket })).rejects.toThrow();
    await expect(relayKey.connect(relay.url, aid, { ticket: qr.ticket, secret: "guess" })).rejects.toThrow();
    expect((await t.host.call("devices.list", {})).devices.length).toBe(before);
    // The phone that scanned the QR pairs on the ticket's last try, which spends it.
    const phone = await RelayDevice.create();
    const c = await phone.connect(relay.url, aid, qr, { name: "Scanned iPhone", platform: "iphone" });
    expect((await t.host.call("devices.list", {})).devices.find((d) => d.id === c.deviceId)?.name).toBe("Scanned iPhone");
    c.close();
    // A spent ticket: the relay refuses a 4th try itself (bad_pass, S8); the assistant would say rejected.
    await expect((await RelayDevice.create()).connect(relay.url, aid, qr)).rejects.toThrow(/bad_pass|rejected/);
  }, 90_000);

  test("a ticket gets at most three tries", async () => {
    const { aid } = await t.host.call("relay.status", {});
    const qr = await t.app.services.relayGate.issueTicket();
    for (let i = 0; i < 3; i++) await expect((await RelayDevice.create()).connect(relay.url, aid, { ticket: qr.ticket })).rejects.toThrow();
    // A spent ticket: the relay refuses a 4th try itself (bad_pass, S8); the assistant would say rejected.
    await expect((await RelayDevice.create()).connect(relay.url, aid, qr)).rejects.toThrow(/bad_pass|rejected/);
  }, 90_000);

  // `krewbot pair --valid` (PR #9): the QR left with App Review still pairs through the relay hours later, when a
  // 5-minute code and a 10-minute ticket are long gone. Its own relay and server: the clock moves for both (both
  // run here), and that relay doesn't take the jump for a silent link (linkSilenceMs). Not against a RELAY_URL.
  test.skipIf(!!RELAY_URL)(
    "a --valid 48h code pairs through the relay two hours later, once",
    async () => {
      const { startRelay } = await import(join(RELAY_DIR, "src/bun.ts"));
      const { FakeTurn } = await import(join(RELAY_DIR, "src/turn.ts"));
      const own = startRelay({ port: 0, turn: new FakeTurn(), idleTimeoutMs: RELAY_IDLE_MS, linkSilenceMs: Number.MAX_SAFE_INTEGER });
      const s = await startTestServer();
      try {
        const file = join(s.dirs.dataDir, "settings.json");
        writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), relay: { url: own.url } }, null, 2));
        await until("the link", async () => (await s.host.call("relay.status", {})).link === "ready");
        kvSet(s.app.services.db, "relay.registeredBy", "device"); // joined: its QR carries the relay route
        const { aid } = await s.host.call("relay.status", {});
        const qr = new URL((await s.host.call("pairing.create", { validMs: 48 * 3_600_000 })).link);
        const short = new URL((await s.host.call("pairing.create", {})).link);
        expect(qr.searchParams.get("r")).toBe(own.url);
        const cred = (u: URL) => ({ ticket: u.searchParams.get("t")!, secret: u.searchParams.get("s")! });
        setSystemTime(new Date(Date.now() + 2 * 3_600_000));
        // The ordinary code's ticket ran out at the relay.
        await expect((await RelayDevice.create()).connect(own.url, aid, cred(short))).rejects.toThrow(/expired|bad_pass/);
        const c = await (await RelayDevice.create()).connect(own.url, aid, cred(qr), { name: "Review iPhone", platform: "iphone" });
        expect((await s.host.call("devices.list", {})).devices.find((d) => d.id === c.deviceId)?.name).toBe("Review iPhone");
        c.close();
        // Still once.
        await expect((await RelayDevice.create()).connect(own.url, aid, cred(qr))).rejects.toThrow(/bad_pass|rejected/);
      } finally {
        setSystemTime();
        await s.stop();
        own.stop();
      }
    },
    90_000,
  );

  test.skipIf(!!RELAY_URL)(
    "a connected channel outlives the relay's idle time: the relay let it go",
    async () => {
      const { aid } = await t.host.call("relay.status", {});
      const phone = await RelayDevice.create();
      const c = await phone.connect(relay.url, aid, await t.app.services.relayGate.issueTicket(), {
        name: "Quiet iPhone",
        platform: "iphone",
      });
      await Bun.sleep(RELAY_IDLE_MS * 2.5); // nothing on the channel, past the relay's idle time
      expect((await c.client.call("chats.list", {})).chats).toBeDefined();
      expect(t.app.services.relaySessions.count).toBe(1);
      c.close();
      await until("the session to end with the channel", () => t.app.services.relaySessions.count === 0 || undefined);
    },
    60_000,
  );

  test("a dropped channel: the phone comes back with its pass and catches up on what it missed (sync.since)", async () => {
    const { aid } = await t.host.call("relay.status", {});
    const phone = await RelayDevice.create();
    const first = await phone.connect(relay.url, aid, await t.app.services.relayGate.issueTicket());
    const { seq } = await first.client.call("sync.since", { seq: 0 });
    first.close(); // the link drops (a network change, the app suspended)
    await first.closed;
    // Meanwhile on the server: a chat is created (from the Mac, say).
    const { chat } = await t.host.call("chats.create", { title: "While you were away" });
    const again = await phone.connect(relay.url, aid, { pass: first.pass });
    expect(again.deviceId).toBe(first.deviceId);
    const missed = await again.client.call("sync.since", { seq });
    expect(missed.resync).toBe(false);
    expect(missed.events.some((e) => e.type === "chat.upserted" && e.chat.id === chat.id)).toBe(true);
    again.close();
  }, 60_000);
  test("both routes in one QR: a phone at home pairs directly and gets its pass; a QR used through the relay can't pair directly", async () => {
    const { aid } = await t.host.call("relay.status", {});
    // Not registered yet: the QR has only the direct route.
    expect(new URL((await t.host.call("pairing.create", {})).link).searchParams.has("a")).toBe(false);
    kvSet(t.app.services.db, "relay.registeredBy", "device");

    const qr = new URL((await t.host.call("pairing.create", {})).link);
    const q = (n: string) => qr.searchParams.get(n)!;
    const code = JSON.parse(Buffer.from(q("d"), "base64url").toString()).code as string;
    const linkKey = JSON.parse(Buffer.from(q("k"), "base64url").toString()) as PublicJwk;
    expect(q("a")).toBe(aid);
    expect(await keyId(linkKey)).toBe(aid);
    expect(q("r")).toBe(relay.url);

    // A key that isn't one is refused before the code is spent, and so is a key without its holder's proof (C1).
    await expect(pairDevice(t.baseUrl, code, "Home iPhone", "iphone", { deviceKey: { ...linkKey, x: "bad" } })).rejects.toThrow("P-256");
    const phone = await RelayDevice.create();
    const deviceKey = phone.identity.publicJwk as PublicJwk;
    const stranger = await RelayDevice.create();
    for (const proof of [
      undefined,
      await keyProof(stranger.identity, aid, await pairNonce(code)),
      await keyProof(phone.identity, aid, "pair:other"),
    ])
      await expect(pairDevice(t.baseUrl, code, "Home iPhone", "iphone", { deviceKey, ...(proof ? { proof } : {}) })).rejects.toThrow(
        "proof",
      );
    const paired = await pairDevice(t.baseUrl, code, "Home iPhone", "iphone", {
      deviceKey,
      proof: await keyProof(phone.identity, aid, await pairNonce(code)),
    });
    expect(paired.token).toBeTruthy();
    expect(paired.relay).toMatchObject({ url: relay.url, aid, key: linkKey });
    // Away from home: the pass from the direct pairing gets the same device in through the relay.
    const away = await phone.connect(relay.url, aid, { pass: paired.relay!.pass });
    expect(away.deviceId).toBe(paired.device.id);
    away.close();
    // The QR's ticket went with its code.
    await expect((await RelayDevice.create()).connect(relay.url, aid, { ticket: q("t"), secret: q("s") })).rejects.toThrow("rejected");

    // A second QR used through the relay first: its code is spent too.
    const qr2 = new URL((await t.host.call("pairing.create", {})).link);
    const c = await (
      await RelayDevice.create()
    ).connect(relay.url, aid, { ticket: qr2.searchParams.get("t")!, secret: qr2.searchParams.get("s")! });
    c.close();
    const code2 = JSON.parse(Buffer.from(qr2.searchParams.get("d")!, "base64url").toString()).code as string;
    await expect(pairDevice(t.baseUrl, code2, "Copier", "iphone")).rejects.toThrow("expired or was already used");
  }, 90_000);

  test("a pass expired within its grace gets in only to renew it (relay.enroll); then the connection goes on (D1)", async () => {
    kvSet(t.app.services.db, "relay.registeredBy", "device"); // relay.enroll needs the relay joined
    const { aid } = await t.host.call("relay.status", {});
    const phone = await RelayDevice.create();
    const first = await phone.connect(relay.url, aid, await t.app.services.relayGate.issueTicket());
    first.close();
    await first.closed;
    const now = Math.floor(Date.now() / 1000);
    const identity = await loadIdentity(t.app.services.secrets, "/nonexistent"); // the assistant's own key
    const passFor = (exp: number) => sign("lm-pass", { aid, did: phone.did, iat: exp - 30 * 86_400, exp }, identity);
    const expired = await passFor(now - 40 * 86_400);

    const c = await phone.connect(relay.url, aid, { pass: expired });
    expect(c.deviceId).toBe(first.deviceId);
    expect(c.pass).toBe(expired); // the hello renews nothing: only relay.enroll does
    // Anything else is refused, and the device isn't served (not even shown as connected) until it renews.
    await expect(c.client.call("chats.list", {})).rejects.toMatchObject({ code: ErrorCodes.PassExpired });
    expect((await t.host.call("devices.list", {})).devices.find((d) => d.id === c.deviceId)?.connected).toBe(false);
    // A bad proof doesn't renew it either.
    const params = { publicJwk: phone.identity.publicJwk as PublicJwk, proof: await keyProof(phone.identity, aid, `enroll:${c.deviceId}`) };
    await expect(
      c.client.call("relay.enroll", { ...params, proof: await keyProof(phone.identity, aid, "enroll:other") }),
    ).rejects.toMatchObject({ code: ErrorCodes.BadProof });
    await expect(c.client.call("chats.list", {})).rejects.toMatchObject({ code: ErrorCodes.PassExpired });
    // Nor does enrolling another key, even with a proof for it: the pass is renewed for the key that connected.
    const other = (await RelayDevice.create()).identity;
    await expect(
      c.client.call("relay.enroll", {
        publicJwk: other.publicJwk as PublicJwk,
        proof: await keyProof(other, aid, `enroll:${c.deviceId}`),
      }),
    ).rejects.toMatchObject({ code: ErrorCodes.PassExpired });

    const route = await c.client.call("relay.enroll", params);
    const fresh = await verify("lm-pass", route.pass, { now, id: aid });
    expect(fresh.claims).toMatchObject({ did: phone.did });
    expect(fresh.claims.exp).toBeGreaterThan(now + 29 * 86_400);
    // Renewed: the same connection is served as usual from now on.
    expect(Array.isArray((await c.client.call("chats.list", {})).chats)).toBe(true);
    await until(
      "the device to show as connected",
      async () => (await t.host.call("devices.list", {})).devices.find((d) => d.id === c.deviceId)?.connected,
    );
    c.close();
    await c.closed;

    // Past the grace (180 days) the relay refuses it as expired: the app pairs again.
    await expect(phone.connect(relay.url, aid, { pass: await passFor(now - 181 * 86_400) })).rejects.toThrow("expired");
    // Removed: refused outright, even within the grace.
    await t.host.call("devices.remove", { deviceId: c.deviceId });
    await expect(phone.connect(relay.url, aid, { pass: expired })).rejects.toThrow("unknown_device");
  }, 60_000);

  test("a device new through the relay is said in the main chat, with Remove", async () => {
    const { aid } = await t.host.call("relay.status", {});
    t.app.services.settings.finishSetup();
    const notices = async () =>
      (await t.host.call("messages.list", { chatId: t.mainChatId, limit: 200 })).messages
        .flatMap((m) => m.parts)
        .filter((p) => p.type === "card" && p.card === "notice")
        .map((p) => (p.type === "card" ? p.notice : undefined));
    const before = (await notices()).length;
    const phone = await RelayDevice.create();
    const c = await phone.connect(relay.url, aid, await t.app.services.relayGate.issueTicket(), {
      name: "Sam's iPhone",
      platform: "iphone",
    });
    // With no passcode yet, main's reminder comes first (anyone holding the phone could approve things).
    expect((await notices()).slice(before)).toEqual([
      expect.objectContaining({ level: "warning", text: expect.stringContaining("Set a passcode?") }),
      { text: "New device added: Sam's iPhone (iPhone).", level: "info", action: { kind: "removeDevice", deviceId: c.deviceId } },
    ]);
    c.close();
  });

  test("with the assistant stopped, the relay says it's asleep", async () => {
    const { aid } = await t.host.call("relay.status", {});
    t.app.services.relayLink.stop();
    const phone = await RelayDevice.create();
    const ticket = await t.app.services.relayGate.issueTicket();
    await expect(phone.connect(relay.url, aid, ticket)).rejects.toThrow("asleep");
  });
});
