// Moving a Mac's assistant to the cloud (localmuse-cloud DESIGN.md §7), end to end with a stand-in cloud
// (test/support/fake-move-cloud.ts) and a real target server (the harness's cloudMove: receiver, splice, handoff):
// the request waits for an admin, the iPhone follows and can't start it, the approval starts it, the copy goes over
// the end-to-end channel, the target checks it and hands off with the Mac's own identity, the Mac joins it through
// its KrewBot account (the target placed with the account's owner hash and root, D165) and is left with a
// read-only local copy that goes after 7 days.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kvSet } from "../../src/db/database.ts";
import { pairDevice, type LocalMuseClient } from "../../src/client/client.ts";
import { decodePairingLink, type PublicJwk } from "../../src/protocol/http.ts";
import { keyProof, RelayDevice } from "../support/relay-device.ts";
import { CLOUD_FAILED, CLOUD_TARGET, LOCAL_COPY_TEXT, Migration, cloudFailText } from "../../src/migration/migration.ts";
import { IDENTITY_SECRET, fromPrivateJwk } from "../../src/relay/identity.ts";
import { ATTEST_SECRET } from "../../src/relay/attest.ts";
import type { MigrationStatus } from "../../src/protocol/models.ts";
import type { MoveFile } from "../../src/move/target.ts";
import { fakeMoveCloud, viaApp, type FakeMoveCloud } from "../support/fake-move-cloud.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { accountHash, assistantNonce } from "../../src/account/apple.ts";
import { generateIdentity, type Identity } from "../../src/relay/signed.ts";
import { fakeAppleId } from "../support/fake-apple-id.ts";
import { standInRelay } from "../support/stand-in-relay.ts";

async function until<T>(what: string, f: () => T | undefined | Promise<T | undefined>, timeoutMs = 60_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
}

describe("moving a Mac's assistant to the cloud", () => {
  let t: TestServer;
  let cloud: FakeMoveCloud;
  let relay: Awaited<ReturnType<typeof standInRelay>>;
  let migration: Migration;
  let phone: LocalMuseClient;
  let target: Promise<TestServer> | undefined;
  let targetServer: TestServer | undefined;
  let targetHome: string;
  /** The move's own temp folder in the streaming test (D232). */
  let ownTmp: string | undefined;
  const seen: MigrationStatus[] = [];
  const maxDevices = { mac: 1, mobile: 2 };
  let apple: Awaited<ReturnType<typeof fakeAppleId>>;
  let appleKeys: ReturnType<typeof Bun.serve>;
  /** The Mac app's own key: its KrewBot account's first device (the root). */
  let macKey: Identity;
  const SUB = "001234.lee";
  let leeOh: string;

  beforeAll(async () => {
    t = await startTestServer();
    relay = await standInRelay();
    apple = await fakeAppleId();
    appleKeys = Bun.serve({ port: 0, fetch: (req) => apple.fetch(req) });
    macKey = await generateIdentity();
    leeOh = await accountHash(SUB);
    targetHome = mkdtempSync(join(tmpdir(), "krewbot-move-target-"));
    cloud = await fakeMoveCloud({
      place: (move: MoveFile, gateway: string) => {
        // As `place` writes them: the policy (with the gateway, and the moving account's owner hash and root, D165), the
        // generation, a fresh data key, the move's file.
        // The cloud knows the account from the move request's token (D193: the Mac isn't bound to it).
        writeFileSync(
          join(targetHome, "policy.json"),
          JSON.stringify({ enforced: { gateway: { url: gateway }, account: { ownerHash: leeOh, root: macKey.id } } }),
        );
        writeFileSync(join(targetHome, "generation"), "1");
        writeFileSync(join(targetHome, "data-key"), "a-fresh-data-key-from-the-cloud");
        target = startTestServer({
          onMac: false,
          configureModel: false,
          policyFile: join(targetHome, "policy.json"),
          generationFile: join(targetHome, "generation"),
          dataKeyFile: join(targetHome, "data-key"),
          cloudMove: { move, gateway },
        });
        void target.then((s) => (targetServer = s));
      },
    });
    const file = join(t.dirs.dataDir, "settings.json");
    writeFileSync(
      file,
      JSON.stringify(
        {
          ...JSON.parse(readFileSync(file, "utf8")),
          relay: { url: relay.url },
          cloud: { url: cloud.url, moveKeyIds: [cloud.moveKey.id] },
          account: { appleKeysUrl: `http://127.0.0.1:${appleKeys.port}/keys` },
        },
        null,
        2,
      ),
    );
    // Joined the relay (its devices follow through it).
    const { aid } = await until("the relay url", async () => {
      const st = await t.host.call("relay.status", {});
      return st.url ? st : undefined;
    });
    relay.registered.push({ aid });
    kvSet(t.app.services.db, "relay.registeredBy", "device");
    t.app.services.relayLink.relink();
    await until("the link", async () => (await t.host.call("relay.status", {})).link === "ready");
    await until("the settings", () => t.app.services.settings.file.value.account?.appleKeysUrl !== undefined);
    migration = new Migration({
      services: t.app.services,
      secrets: t.app.services.secrets,
      identity: await fromPrivateJwk(JSON.parse((await t.app.services.secrets.get(IDENTITY_SECRET))!)),
      cloud: () => cloud.url,
      moveKeyIds: () => [cloud.moveKey.id],
      // A relay that enforces the device cap tells it on the link (D59; paused, the cloud's D132, it tells none).
      relayCap: () => ({ mac: 1, mobile: 1 }),
      pollMs: 100,
      // The streaming test watches the copy's temp folder: one of the test's own (all of /tmp isn't readable on Linux).
      tmpDir: (ownTmp = mkdtempSync(join(tmpdir(), "move-tmp-"))),
      checked: () => {},
    });
    t.app.services.migration = migration;
    const { link } = await t.host.call("pairing.create", {});
    const paired = await pairDevice(t.baseUrl, decodePairingLink(link).code, "Test iPhone", "iphone");
    phone = await t.connect(t.baseUrl, paired.token);
    // It has the relay route (a device reaching this Mac only directly couldn't follow, D46).
    const key = await RelayDevice.create();
    await phone.call("relay.enroll", {
      publicJwk: key.identity.publicJwk as PublicJwk,
      proof: await keyProof(key.identity, aid, `enroll:${paired.device.id}`),
    });
    phone.onEvent((e) => {
      if (e.type === "migration.updated") seen.push(e.status);
    });
  }, 60_000);

  afterAll(async () => {
    await (targetServer ?? (await target?.catch(() => undefined)))?.stop().catch(() => undefined);
    await t?.stop().catch(() => undefined);
    cloud?.stop();
    relay?.stop();
    appleKeys?.stop(true);
    if (targetHome) rmSync(targetHome, { recursive: true, force: true });
    if (ownTmp) rmSync(ownTmp, { recursive: true, force: true });
  }, 30_000);

  test("pre-checks: off a KrewBot account it can't move (the Mac couldn't join it in the cloud); signed in, it can", async () => {
    const off = await t.host.call("migration.cloud.start", { maxDevices });
    expect(off.send).toBeUndefined();
    expect(off.status.checks.find((c) => c.name === "Account")).toMatchObject({
      ok: false,
      detail: expect.stringContaining("Sign in with Apple"),
    });
    // The Mac app signs in with Apple and says which account the move is for (D193: no owner binding any more).
    const on = await t.host.call("migration.cloud.start", { maxDevices: { mac: 0, mobile: 2 }, oh: await accountHash(SUB) });
    expect(on.status.checks.find((c) => c.name === "Account")).toMatchObject({ ok: true });
    expect(cloud.requests).toHaveLength(0);
  });

  test("pre-checks: a device past the cap stops it (the moving Mac counts as the one Mac)", async () => {
    const step = await t.host.call("migration.cloud.start", { maxDevices: { mac: 0, mobile: 2 }, oh: leeOh });
    expect(step.send).toBeUndefined(); // nothing to send: no request is signed
    const st = step.status;
    expect(st.phase).toBe("failed");
    expect(st.checks.find((c) => c.name === "Devices")).toMatchObject({ ok: false });
    expect(cloud.requests).toHaveLength(0);
  });

  test("pre-checks (D232): a storage folder past the plan's storage stops it before anything is asked, saying so", async () => {
    const big = join(t.dirs.userDir, "storage", "huge.bin");
    writeFileSync(big, "");
    truncateSync(big, 2 * 1024 ** 3); // sparse: 2 GB as the move counts it, nothing on disk
    try {
      const step = await t.host.call("migration.cloud.start", { maxDevices, oh: leeOh, storageQuotaBytes: 1024 ** 3 });
      expect(step.send).toBeUndefined();
      expect(step.status.phase).toBe("failed");
      expect(step.status.checks.find((c) => c.name === "Size")).toMatchObject({
        ok: false,
        detail: expect.stringContaining("your storage folder holds 2 GB and your plan's storage holds 1 GB"),
      });
      expect(cloud.requests).toHaveLength(0);
    } finally {
      rmSync(big);
    }
  });

  test("without the move key's ID it doesn't ask the cloud at all: it couldn't check the ticket", async () => {
    const keyless = new Migration({
      services: t.app.services,
      secrets: t.app.services.secrets,
      identity: await fromPrivateJwk(JSON.parse((await t.app.services.secrets.get(IDENTITY_SECRET))!)),
      cloud: () => cloud.url,
      moveKeyIds: () => [],
      checked: () => {},
    });
    await expect(keyless.cloudStart(maxDevices)).rejects.toThrow(CLOUD_FAILED.update);
    expect(cloud.requests).toHaveLength(0);
  });

  test("a failed move to the cloud says one of a few sentences, never the raw reason (UX-05)", () => {
    expect(cloudFailText(new Error("tar: Cannot open: Permission denied"))).toBe(CLOUD_FAILED.generic);
    expect(cloudFailText(new Error("The new server didn't take the final copy: Records: 3 missing"))).toBe(CLOUD_FAILED.generic);
    expect(cloudFailText(new Error("The move's connection broke: expected a head"))).toBe(CLOUD_FAILED.network);
    expect(cloudFailText("ECONNRESET")).toBe(CLOUD_FAILED.generic);
    for (const text of Object.values(CLOUD_FAILED)) expect(text).not.toMatch(/relay|gateway|server|settings|tar|:/i);
  });

  test("the iPhone follows a move but can't start one", async () => {
    await expect(phone.call("migration.cloud.start", { maxDevices })).rejects.toThrow(/on the Mac/);
  });

  test("D136: the server signs the request and the app sends it; no token comes here, an answer nobody asked for is refused", async () => {
    await expect(t.host.call("migration.cloud.answer", { status: 200, body: {} })).rejects.toThrow(/No move request/);
    const fresh = new Migration({
      services: t.app.services,
      secrets: t.app.services.secrets,
      identity: await fromPrivateJwk(JSON.parse((await t.app.services.secrets.get(IDENTITY_SECRET))!)),
      cloud: () => cloud.url,
      moveKeyIds: () => [cloud.moveKey.id],
      relayCap: () => ({ mac: 1, mobile: 1 }),
      checked: () => {},
    });
    const step = await fresh.cloudStart(maxDevices, leeOh);
    const send = step.send!;
    const claims = JSON.parse(Buffer.from(send.move.split(".")[1]!, "base64url").toString()) as Record<string, unknown>;
    const { aid } = await t.host.call("relay.status", {});
    expect(claims.aid).toBe(aid);
    expect(claims).not.toHaveProperty("token");
    expect(send.key).not.toHaveProperty("d"); // the one-time key's public half only
    expect(cloud.requests).toHaveLength(0); // nothing went to the cloud from here
  });

  test("request, approval, start: the copy goes over the splice, the target hands off as this Mac's assistant", async () => {
    const asked = await viaApp(cloud.url, await t.host.call("migration.cloud.start", { maxDevices, oh: leeOh }), (a) =>
      t.host.call("migration.cloud.answer", a),
    );
    expect(asked).toMatchObject({ phase: "requested", target: CLOUD_TARGET });
    // The status line already says "Waiting for approval": the detail doesn't repeat it (UX-20).
    expect(asked.detail).toBe("You'll get an email, and it shows here.");
    await until("the iPhone sees it waiting", () => seen.some((s) => s.phase === "requested"));
    cloud.approve();
    await until("approved", () => migration.status().phase === "approved");
    expect(migration.status().detail).toBe("Start the move when you're ready.");
    expect(seen.at(-1)?.phase).toBe("approved");

    // The data the move takes along.
    const reply = await t.ask(t.mainChatId, "remember the milk");
    writeFileSync(join(t.dirs.userDir, "workspace", "plan.md"), "v1");
    // D232: the Mac's storage folder goes into the cloud's storage folder (here a plain one: no bucket in tests).
    writeFileSync(join(t.dirs.userDir, "storage", "trip.mov"), "MOVIE");

    // D232: the copy is streamed: no archive of it (storage included) is written to the temp folder first. The move's
    // temp folder is one of the test's own (`tmpDir`), and only that is watched; nothing process-wide changes (other
    // test files run alongside in this process).
    const moveTmp = ownTmp!;
    const tars: string[] = [];
    const watcher = watch(moveTmp, { recursive: true }, (_e, name) => {
      if (name && /\.tar$/.test(String(name))) tars.push(String(name));
    });
    const tmpEntries = new Set<string>();
    const sampler = setInterval(() => {
      // Also seen by listing (a watcher can miss a file made and removed between its events on some systems).
      try {
        for (const d of readdirSync(moveTmp).filter((n) => n.startsWith("krewbot-migration-")))
          for (const f of readdirSync(join(moveTmp, d), { recursive: true }) as string[]) tmpEntries.add(`${d}/${f}`);
      } catch {
        // removed while listed: the next tick lists again
      }
    }, 20);
    await viaApp(cloud.url, await t.host.call("migration.cloud.start", { maxDevices, oh: leeOh }), (a) =>
      t.host.call("migration.cloud.answer", a),
    );
    const done = await until("moved", () => (migration.status().phase === "moved" ? migration.status() : undefined), 240_000).catch(
      (err) => {
        throw new Error(`${err.message}: ${JSON.stringify(migration.status())}; seen ${seen.map((s) => s.phase).join(",")}`);
      },
    );
    watcher.close();
    clearInterval(sampler);
    expect(tars).toEqual([]);
    expect([...tmpEntries].filter((f) => f.endsWith(".tar"))).toEqual([]);
    // The move did use the test's temp folder (its file lists): the watch was looking in the right place.
    expect([...tmpEntries].some((f) => f.startsWith("krewbot-migration-"))).toBe(true);
    expect(done.movedAt).toBeNumber();
    expect(seen.map((s) => s.phase)).toEqual(
      expect.arrayContaining(["setting_up", "copying", "checking", "ready", "handing_off", "moved"]),
    );
    expect(cloud.handoffs).toEqual([{ moveId: expect.any(String), identityOk: true }]);

    // The target runs for real, as this Mac's assistant (same key), with the relay's new lm-attest kept.
    const moved = await until("the target server", () => targetServer, 60_000);
    const mine = JSON.parse((await t.app.services.secrets.get(IDENTITY_SECRET))!);
    const theirs = JSON.parse((await moved.app.services.secrets.get(IDENTITY_SECRET))!);
    expect((await fromPrivateJwk(theirs)).id).toBe((await fromPrivateJwk(mine)).id);
    expect(await moved.app.services.secrets.get(ATTEST_SECRET)).toBeString();
    expect(readFileSync(join(moved.dirs.userDir, "workspace", "plan.md"), "utf8")).toBe("v1");
    expect(readFileSync(join(moved.dirs.userDir, "storage", "trip.mov"), "utf8")).toBe("MOVIE");
    const chat = moved.app.services.chats.listMessages(t.mainChatId).messages;
    expect(JSON.stringify(chat)).toContain(reply.id);

    // This Mac: off the relay; it joins the moved assistant through its KrewBot account (no invite, D165).
    expect(t.app.services.relayLink.state().state).toBe("off");
    const oh = await accountHash(SUB);
    const creds = await t.host.call("migration.connectCredentials", {});
    expect(creds.link).toBeUndefined();
    expect(creds.join).toMatchObject({ aid: moved.app.services.relayGate.aid, relayUrl: relay.url, oh });
    // The moved assistant has the same owner, from its policy, and lets the Mac (the account's root) in.
    expect(moved.app.services.account.owner()).toMatchObject({ oh, root: macKey.id });
    const token = await apple.token({ sub: SUB, nonce: await assistantNonce(macKey.publicJwk, moved.app.services.relayGate.aid) });
    const macJoin = {
      did: macKey.id,
      key: macKey.publicJwk,
      oh,
      join: { apple: token, chain: [] },
      name: "Lee's Mac",
      platform: "mac" as const,
    };
    expect(await moved.app.services.account.admitJoin(macJoin)).toMatchObject({ joinIat: expect.any(Number) });
  }, 300_000);

  test("after a restart this Mac holds a read-only local copy, erased once its 7 days are over", async () => {
    const home = t.home;
    // Restarted on the same data: moved, read-only, nothing scheduled.
    await t.app.stop();
    let now = Date.now();
    const again = await startTestServer({ home, configureModel: false, clock: () => now });
    try {
      expect(await again.host.call("migration.status", {})).toMatchObject({ phase: "moved", target: CLOUD_TARGET });
      await expect(again.host.call("messages.send", { chatId: again.mainChatId, text: "hello?" })).rejects.toThrow(LOCAL_COPY_TEXT);
      expect(again.app.services.turns.isFrozen).toBe(true);
    } finally {
      await again.app.stop();
    }
    now = Date.now() + 8 * 86_400_000;
    const late = await startTestServer({ home, configureModel: false, clock: () => now }).catch(() => undefined);
    await until("erased", () => !existsSync(join(home, "Library/Application Support/KrewBot/krewbot.sqlite")) || undefined, 30_000);
    await late?.app.stop().catch(() => undefined);
  }, 120_000);
});
