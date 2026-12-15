// The assistant's own lm-attest (the relay's protocol, design §4 and §21),
// against a stand-in relay that checks what the real one checks: a published Mac's server joins the relay by
// itself at first start with the Mac app's DeviceCheck token (account and lm-attest in one step), waits out
// failures quietly, sends its lm-attest on the link's hello and with telemetry, renews it quietly, and is refused
// for good once the assistant is banned.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEVICECHECK_TOOL } from "../../src/mac/mac-bridge.ts";
import { ATTEST_SECRET, BANNED_KEY, RETRY_KEY, attestClaims } from "../../src/relay/attest.ts";
import { generateIdentity, verify } from "../../src/relay/signed.ts";
import { kvGet } from "../../src/db/database.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { standInRelay } from "../support/stand-in-relay.ts";
import { stays, until } from "../support/wait.ts";

const DAY = 86_400;
const nowS = () => Math.floor(Date.now() / 1000);
const relay = await standInRelay();
relay.requireAttest = true;

/** Telemetry's uploads, with the LM-Attest header each carried. */
const uploads: Array<{ attest?: string }> = [];
const telemetry = {
  immediate: true,
  fetch: (async (_url: string | URL, init?: RequestInit) => {
    uploads.push({ attest: (init!.headers as Record<string, string>)["lm-attest"] });
    return new Response(null, { status: 202 });
  }) as typeof fetch,
};

/** The published Mac app running the server: it lists the DeviceCheck tool and answers each call with a token. */
function publishedMac(t: TestServer, isHost = true) {
  const tokens: string[] = [];
  const bridge = t.app.services.mac;
  bridge.register(
    "mac-app",
    [DEVICECHECK_TOOL],
    (e) => {
      if (e.type !== "mac.call" || e.tool !== DEVICECHECK_TOOL) return;
      const token = `dc-${tokens.length + 1}`;
      tokens.push(token);
      bridge.result("mac-app", e.callId, { text: token });
    },
    isHost,
  );
  return tokens;
}

const forgetWaits = (t: TestServer) => t.app.services.db.query("DELETE FROM kv WHERE key = 'relay.attestRetry'").run();
/** The wait is over (its reason kept), as if the time had passed. */
const waitOver = (t: TestServer) =>
  t.app.services.db.query("UPDATE kv SET value = json_set(value, '$.at', 0) WHERE key = 'relay.attestRetry'").run();
const status = (t: TestServer) => t.host.call("relay.status", {});

test("usage authorization sends the issuer only a signed digest and relay credentials, never a client profile", async () => {
  const digest = "a".repeat(64),
    pass = "1800000000." + "b".repeat(64);
  let seen: Request | undefined;
  const issuer = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      seen = new Request(req.url, { headers: req.headers, method: req.method, body: req.body });
      return Response.json({ pass });
    },
  });
  const t = await startTestServer({ relayUrl: relay.url, telemetryUrl: issuer.url.origin });
  try {
    await expect(t.host.call("relay.usagePass", { digest })).rejects.toThrow();
    expect(seen).toBeUndefined();
    publishedMac(t);
    await t.app.services.attestation.ensure();
    await until("registered", () => !!t.app.services.attestation.current());
    await expect(t.host.call("relay.usagePass", { digest: "invalid" })).rejects.toThrow();
    expect(await t.host.call("relay.usagePass", { digest })).toEqual({ pass });
    const request = seen as unknown as Request;
    expect(new URL(request.url).pathname).toBe("/v1/usage-pass");
    expect(request.body).toBeNull();
    const aid = (await status(t)).aid;
    expect(request.headers.get("LM-Aid")).toBe(aid);
    expect(request.headers.get("LM-Attest")).toBe(t.app.services.attestation.current()!);
    const { claims } = await verify("lm-usage", request.headers.get("LM-Usage")!, { id: aid, now: nowS(), maxAgeSeconds: 60 });
    expect(Object.keys(claims).sort()).toEqual(["aid", "digest", "iat"]);
    expect(claims.digest).toBe(digest);
  } finally {
    issuer.stop(true);
    await t.stop();
  }
}, 30000);

describe("a published Mac's server: joins the relay by itself", () => {
  let t: TestServer;
  let aid: string;
  beforeAll(async () => {
    t = await startTestServer({ relayUrl: relay.url, telemetryUrl: "http://127.0.0.1:9", telemetry });
    // Sharing is off by default: these tests check what telemetry carries, as a user who turned it on.
    await t.host.call("settings.setShareConversations", { enabled: true });
    aid = (await status(t)).aid;
  }, 30_000);
  afterAll(async () => {
    await t?.stop();
  }, 30_000);

  test("without the Mac app nothing is asked, and telemetry goes unverified", async () => {
    // A Mac paired to it isn't the Mac running it: it can't vouch for this server.
    publishedMac(t, false);
    await stays("a join", () => relay.deviceRegistered.some((a) => a.aid === aid), 300);
    expect(relay.attested.some((a) => a.aid === aid)).toBe(false);
    expect(await status(t)).not.toHaveProperty("byDevice");
    t.fake.enqueue({ text: "Hi." });
    await t.ask(t.mainChatId, "hello");
    await until("an upload", () => uploads.length > 0);
    expect(uploads.every((u) => u.attest === undefined)).toBe(true);
  });

  test("failures are invisible and wait (with jitter), each reason in relay.status; a banned Mac waits a week", async () => {
    const a = t.app.services.attestation;
    const messages = async () => (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.length;
    const shown = await messages();
    const retry = () => JSON.parse(kvGet(t.app.services.db, RETRY_KEY)!) as { at: number; error: string };
    // The Mac app connects: it joins at once, refused here.
    relay.refuseNextDevice = "apple_unavailable";
    publishedMac(t);
    await until("the wait", () => kvGet(t.app.services.db, RETRY_KEY));
    expect(await status(t)).toMatchObject({ byDevice: true, retry: { error: "apple_unavailable" } });
    for (const [code, least] of [
      ["apple_unavailable", 3600],
      ["identity_pool_full", 7200],
      ["device_banned", 7 * DAY],
    ] as const) {
      forgetWaits(t);
      relay.refuseNextDevice = code;
      await a.ensure();
      expect(retry().error).toBe(code);
      expect(retry().at - nowS()).toBeGreaterThanOrEqual(least - 5);
      expect(retry().at - nowS()).toBeLessThanOrEqual(least * 1.1 + 5);
      // Waiting: not asked again meanwhile.
      const n = relay.deviceRegistered.length;
      await a.ensure();
      expect(relay.deviceRegistered.length).toBe(n);
    }
    // Banned; relay.status says so (the apps show its device code).
    expect(await status(t)).toMatchObject({ retry: { error: "device_banned" } });
    forgetWaits(t);
    relay.refuseNextDevice = "device_limit";
    await a.ensure();
    // About daily, so an operator's waiver reaches it within a day.
    expect(retry().at - nowS()).toBeGreaterThanOrEqual(DAY - 5);
    expect(retry().at - nowS()).toBeLessThanOrEqual(DAY * 1.1 + 5);
    expect(await status(t)).toMatchObject({ byDevice: true, retry: { error: "device_limit" } });
    expect(a.current()).toBeUndefined();
    expect(await messages()).toBe(shown);
    forgetWaits(t);
  });

  test("joined: account and lm-attest in one step (no account-less admission), telemetry and the link's hello carry it", async () => {
    const a = t.app.services.attestation;
    a.kick();
    await until("the join", () => relay.deviceRegistered.find((r) => r.aid === aid));
    expect(relay.deviceRegistered.filter((r) => r.aid === aid)).toHaveLength(1);
    expect(relay.attested.some((r) => r.aid === aid)).toBe(false);
    const attest = a.current()!;
    expect(attestClaims(attest, aid)).toMatchObject({ kind: "devicecheck" });
    // Kept with the identity, in the secrets (a live migration takes both).
    expect(await t.app.services.secrets.get(ATTEST_SECRET)).toBe(attest);
    const s = await status(t);
    expect(s).toMatchObject({ registeredBy: "device", attest: { kind: "devicecheck" } });
    expect(s).not.toHaveProperty("byDevice");
    expect(s).not.toHaveProperty("retry");

    uploads.length = 0;
    t.fake.enqueue({ text: "Hi again." });
    await t.ask(t.mainChatId, "hello again");
    await until("an upload", () => uploads.length > 0);
    expect(uploads.every((u) => u.attest === attest)).toBe(true);
    await until("the link", async () => (await status(t)).link === "ready");
    expect(relay.hellos.filter((h) => h.aid === aid).at(-1)).toEqual({ aid, attest });
  });

  test("the relay asks for it on the link (expired): renewed with previous and a fresh token, then linked", async () => {
    const a = t.app.services.attestation;
    await a.registered(await relay.issue(aid, "devicecheck", { iat: nowS() - 91 * DAY, exp: nowS() - 60 }));
    expect(a.current()).toBeUndefined();
    t.app.services.relayLink.start();
    await until("the renewal", () => relay.attested.at(-1)?.previous === true);
    expect(relay.attested.at(-1)).toMatchObject({ kind: "devicecheck", aid, previous: true });
    expect(relay.attested.at(-1)!.deviceCheck).toMatch(/^dc-/);
    await until("the link", async () => (await status(t)).link === "ready");
    expect(relay.hellos.at(-1)).toEqual({ aid, attest: a.current()! });
  });

  test("due for renewal (under 30 days left): renewed in the background, the same identity", async () => {
    const a = t.app.services.attestation;
    await a.registered(await relay.issue(aid, "devicecheck", { exp: nowS() + 10 * DAY }));
    const n = relay.attested.length;
    a.kick();
    await until("the renewal", () => relay.attested.length > n);
    expect(relay.attested.at(-1)).toMatchObject({ kind: "devicecheck", previous: true });
    // The relay saw the request first; the renewed attest is kept once its answer is back (a slow machine: later).
    await until("the renewed attest", () => (attestClaims(a.current(), aid)?.exp ?? 0) > nowS() + 80 * DAY);
    // Not due: nothing asked.
    a.kick();
    await stays("another renewal", () => relay.attested.length > n + 1, 300);
  });

  test("banned: the link stops for good, says so, and a DeviceCheck join says banned", async () => {
    relay.banned.add(aid);
    t.app.services.relayLink.start();
    await until("the ban", async () => (await status(t)).linkError === "assistant_banned");
    expect(kvGet(t.app.services.db, BANNED_KEY)).toBe("1");
    const hellos = relay.hellos.length;
    await stays("another try", () => relay.hellos.length > hellos, 500);
    // No attestation either.
    const n = relay.attested.length;
    await t.app.services.attestation.ensure(true);
    expect(relay.attested.length).toBe(n);
    expect(await t.host.call("relay.registerDevice", { deviceCheck: "dc" }).catch((e: unknown) => e)).toMatchObject({
      code: 1304,
      data: { error: "assistant_banned" },
    });
    // One try about weekly: still banned, another week.
    const week = JSON.parse(kvGet(t.app.services.db, RETRY_KEY)!) as { at: number; error: string };
    expect(week.error).toBe("assistant_banned");
    expect(week.at - nowS()).toBeGreaterThanOrEqual(7 * DAY - 5);
    expect(week.at - nowS()).toBeLessThanOrEqual(7 * DAY * 1.1 + 5);
    waitOver(t);
    await t.app.services.attestation.ensure();
    expect(kvGet(t.app.services.db, BANNED_KEY)).toBe("1");
    expect((JSON.parse(kvGet(t.app.services.db, RETRY_KEY)!) as { error: string }).error).toBe("assistant_banned");
    // The operator lifts the ban: the next weekly try renews, and the assistant links again by itself.
    relay.banned.delete(aid);
    waitOver(t);
    await t.app.services.attestation.ensure();
    expect(kvGet(t.app.services.db, BANNED_KEY)).toBeUndefined();
    await until("the link", async () => (await status(t)).link === "ready");
  });
});

describe("admitted silently by an older server, or moved off its Mac", () => {
  test("an account-less devicecheck lm-attest (no longer renewed) joins by DeviceCheck at the next start", async () => {
    const t = await startTestServer({ relayUrl: relay.url });
    try {
      const aid = (await status(t)).aid;
      await t.app.services.attestation.registered(await relay.issue(aid, "devicecheck"));
      publishedMac(t);
      await until("the join", () => relay.deviceRegistered.some((r) => r.aid === aid));
      expect(relay.attested.some((r) => r.aid === aid)).toBe(false);
      expect(await status(t)).toMatchObject({ registeredBy: "device" });
    } finally {
      await t.stop();
    }
  }, 30_000);
});

describe("hosted: the gateway's lm-attest", () => {
  test("read from its file; a renewal kept on the volume wins over the file a boot rewrites", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-attest-")));
    const home = join(dir, "home");
    try {
      const identity = await generateIdentity();
      const identityFile = join(dir, "identity.json");
      writeFileSync(identityFile, JSON.stringify(await crypto.subtle.exportKey("jwk", identity.privateKey)));
      const attestFile = join(dir, "attest");
      const given = await relay.issue(identity.id, "gateway", { iat: nowS() - 10 * DAY, exp: nowS() + 80 * DAY });
      writeFileSync(attestFile, given);
      const { mkdirSync } = await import("node:fs");
      mkdirSync(home);
      let t = await startTestServer({ home, identityFile, attestFile });
      try {
        expect(t.app.services.attestation.current()).toBe(given);
        await t.app.services.attestation.registered(await relay.issue(identity.id, "gateway"));
      } finally {
        await t.stop();
      }
      const renewed = readFileSync(attestFile, "utf8") === given;
      expect(renewed).toBe(true); // the file isn't touched
      t = await startTestServer({ home, identityFile, attestFile });
      try {
        expect(attestClaims(t.app.services.attestation.current(), identity.id)!.iat).toBeGreaterThan(nowS() - 60);
      } finally {
        await t.stop();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

afterAll(() => relay.stop());
