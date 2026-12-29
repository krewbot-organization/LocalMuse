// The Android app at a hosted assistant (the cloud's protocol): a phone signed in with Google joins its owner's
// assistant, and a guest's redeems an invite, each over a real WebRTC session (RelayDevice) with Google's client IDs
// and keys set by the machine's policy. Google, Apple, the cloud and the relay are stand-ins: the relay's here only
// passes the connect and signals to the assistant's own gate and sessions.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { accountHash, assistantNonce } from "../../src/account/identity-tokens.ts";
import type { RelayLink } from "../../src/relay/link.ts";
import { sign } from "../../src/relay/signed.ts";
import { fakeAppleId } from "../support/fake-apple-id.ts";
import { fakeGoogleId, GOOGLE_ANDROID_CLIENT, GOOGLE_WEB_CLIENT } from "../support/fake-google-id.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { RelayDevice, type Connected } from "../support/relay-device.ts";

const LEE = "108234567890123456789";
const SAM = "109999999999999999999";
let t: TestServer;
let dir: string;
let google: Awaited<ReturnType<typeof fakeGoogleId>>;
let apple: Awaited<ReturnType<typeof fakeAppleId>>;
let cloud: ReturnType<typeof Bun.serve>;
let relay: ReturnType<typeof Bun.serve>;
let leeOh: string;
let samOh: string;
let aid: string;
const guestAdds: Array<{ identityToken: string }> = [];
const open: Connected[] = [];

/** The relay's part in a device connect: the challenge, the assistant's say, then the signals both ways. */
function passThroughRelay() {
  const sockets = new Map<string, Bun.ServerWebSocket<{ session: string }>>();
  const { relayGate, relaySessions, relayLink } = t.app.services;
  relayLink.send = ((m: { t: string; session: string }) => sockets.get(m.session)?.send(JSON.stringify(m))) as RelayLink["send"];
  return Bun.serve<{ session: string }>({
    port: 0,
    fetch: (req, server) => (server.upgrade(req, { data: { session: crypto.randomUUID() } }) ? undefined : new Response("no")),
    websocket: {
      open: (ws) => {
        sockets.set(ws.data.session, ws);
        ws.send(JSON.stringify({ t: "challenge", nonce: "n" }));
      },
      message: async (ws, text) => {
        const { session } = ws.data;
        const m = JSON.parse(String(text)) as { t: string; proof: string; join?: string; ticket?: string; data?: unknown };
        if (m.t !== "connect") return relaySessions.message({ ...m, session });
        const { jwk } = JSON.parse(Buffer.from(m.proof.split(".")[0]!, "base64url").toString()) as { jwk: { x: string } };
        const { did } = JSON.parse(Buffer.from(m.proof.split(".")[1]!, "base64url").toString()) as { did: string };
        const r = await relayGate.admit(did, m.join ? { join: m.join } : { ticket: m.ticket! }, Math.floor(Date.now() / 1000));
        if (!r.ok) return void ws.send(JSON.stringify({ t: "error", code: r.code }));
        relaySessions.accepted(session, did, r.join ? { join: r.join, key: jwk } : { ticket: r.ticket!, key: jwk });
        relaySessions.message({ t: "ice", session, iceServers: [] });
        ws.send(JSON.stringify({ t: "ice", iceServers: [] }));
      },
    },
  });
}

const relayUrl = () => `ws://127.0.0.1:${relay.port}`;
const googleToken = async (d: RelayDevice, sub: string) => google.token({ sub, nonce: await assistantNonce(d.identity.publicJwk, aid) });
const joinWith = async (d: RelayDevice, proof: { idToken?: string; apple?: string }) => {
  const lmJoin = await sign(
    "lm-join",
    { aid, did: d.did, oh: leeOh, iat: Math.floor(Date.now() / 1000), jti: crypto.randomUUID() },
    d.identity,
  );
  const c = await d.connect(relayUrl(), aid, { join: lmJoin, ...proof }, { name: "Lee's Pixel", platform: "iphone" });
  open.push(c);
  return c;
};

beforeAll(async () => {
  google = await fakeGoogleId();
  apple = await fakeAppleId();
  [leeOh, samOh] = await Promise.all([accountHash(LEE, "google"), accountHash(SAM, "google")]);
  cloud = Bun.serve({
    port: 0,
    fetch: async (req) => {
      const { pathname } = new URL(req.url);
      if (pathname === "/google") return google.fetch(req);
      if (pathname === "/apple") return apple.fetch(req);
      if (pathname === "/v1/account/log") return Response.json({ entries: [], cursor: "0" });
      if (pathname === "/v1/account/guests/add") {
        guestAdds.push((await req.json()) as { identityToken: string });
        return Response.json({ request: "r", result: {} });
      }
      return new Response("no", { status: 404 });
    },
  });
  const base = `http://127.0.0.1:${cloud.port}`;
  dir = mkdtempSync(join(tmpdir(), "krewbot-google-"));
  const policyFile = join(dir, "policy.json");
  const account = {
    ownerHash: leeOh,
    appleKeysUrl: `${base}/apple`,
    googleKeysUrl: `${base}/google`,
    googleAudiences: [GOOGLE_WEB_CLIENT],
    googleAndroidClients: [GOOGLE_ANDROID_CLIENT],
  };
  writeFileSync(policyFile, JSON.stringify({ enforced: { gateway: { url: "http://127.0.0.1:9/" }, cloud: { url: base }, account } }));
  t = await startTestServer({ onMac: false, policyFile });
  aid = t.app.services.relayGate.aid;
  relay = passThroughRelay();
}, 60_000);
afterAll(async () => {
  for (const c of open) c.close();
  await t?.stop();
  relay?.stop(true);
  cloud?.stop(true);
  if (dir) rmSync(dir, { recursive: true, force: true });
}, 30_000);

describe("a phone signed in with Google", () => {
  test("joins its owner's assistant and uses it; the same person's Apple token, or another's Google one, doesn't", async () => {
    const stranger = await RelayDevice.create();
    await expect(joinWith(stranger, { idToken: await googleToken(stranger, SAM) })).rejects.toThrow("wrong_account");
    const nonce = await assistantNonce(stranger.identity.publicJwk, aid);
    await expect(joinWith(stranger, { apple: await apple.token({ sub: LEE, nonce }) })).rejects.toThrow("wrong_account");

    const pixel = await RelayDevice.create();
    const c = await joinWith(pixel, { idToken: await googleToken(pixel, LEE) });
    const me = (await c.client.call("devices.list", {})).devices.find((d) => d.id === c.deviceId);
    expect(me).toMatchObject({ name: "Lee's Pixel", role: "owner" });
    expect(t.app.services.account.owner()).toMatchObject({ oh: leeOh, root: pixel.did });
    expect(c.client.contractViolations).toEqual([]);
  }, 60_000);

  test("a guest redeems an invite: asked to sign in first, then the same code pairs, shown with its email", async () => {
    const sam = await RelayDevice.create();
    const { ticket, secret } = await t.app.services.relayGate.issueTicket();
    const redeem = (grant?: { idToken: string }) =>
      sam.connect(relayUrl(), aid, { ticket, secret }, { name: "Sam's Pixel", platform: "iphone", ...(grant ? { grant } : {}) });
    await expect(redeem()).rejects.toThrow("sign_in_needed");
    const idToken = await googleToken(sam, SAM);
    const c = await redeem({ idToken });
    open.push(c);
    expect(c.grant).toBe("ok");
    const listed = (await t.host.call("devices.list", {})).devices.find((d) => d.id === c.deviceId);
    expect(listed).toMatchObject({ role: "guest", email: "sam@example.com" });
    expect(t.app.services.account.status().guests).toEqual([expect.objectContaining({ oh: samOh })]);
    for (let i = 0; i < 100 && !guestAdds.length; i++) await Bun.sleep(20);
    expect(guestAdds.map((g) => g.identityToken)).toEqual([idToken]);
  }, 60_000);

  test("a key that isn't Google's signs no one in", async () => {
    const forger = await fakeGoogleId();
    const phone = await RelayDevice.create();
    const idToken = await forger.token({ sub: LEE, nonce: await assistantNonce(phone.identity.publicJwk, aid) });
    await expect(joinWith(phone, { idToken })).rejects.toThrow("bad_token");
  }, 60_000);
});
