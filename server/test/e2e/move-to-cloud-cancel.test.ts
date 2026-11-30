// Stopping a move to the cloud while its target boots (localmuse-cloud DESIGN.md §7.6): the attempt ends, the
// approval stays, and the attempt that was stopped doesn't come back to fail the move afterwards, nor a new one.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { kvSet } from "../../src/db/database.ts";
import { Migration } from "../../src/migration/migration.ts";
import { fromPrivateJwk, IDENTITY_SECRET } from "../../src/relay/identity.ts";
import type { MigrationStatus } from "../../src/protocol/models.ts";
import { fakeMoveCloud, viaApp, type FakeMoveCloud } from "../support/fake-move-cloud.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { standInRelay } from "../support/stand-in-relay.ts";

async function until<T>(what: string, f: () => T | undefined | Promise<T | undefined>, timeoutMs = 30_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await f();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(100);
  }
}

describe("stopping a move to the cloud while its target boots", () => {
  let t: TestServer;
  let cloud: FakeMoveCloud;
  let relay: Awaited<ReturnType<typeof standInRelay>>;
  let migration: Migration;
  const placed: string[] = [];
  const seen: MigrationStatus[] = [];
  const maxDevices = { mac: 1, mobile: 2 };

  beforeAll(async () => {
    t = await startTestServer();
    relay = await standInRelay();
    cloud = await fakeMoveCloud({
      // The target never comes up: the Mac's end keeps dialing a splice that isn't ready.
      place: (move) => {
        placed.push(move.moveId);
        cloud.moves.get(move.moveId)!.status = "placing";
      },
    });
    const file = join(t.dirs.dataDir, "settings.json");
    writeFileSync(
      file,
      JSON.stringify({
        ...JSON.parse(readFileSync(file, "utf8")),
        relay: { url: relay.url },
        cloud: { url: cloud.url, moveKeyIds: [cloud.moveKey.id] },
      }),
    );
    const { aid } = await until("the relay url", async () => {
      const st = await t.host.call("relay.status", {});
      return st.url ? st : undefined;
    });
    relay.registered.push({ aid });
    kvSet(t.app.services.db, "relay.registeredBy", "device");
    // On its owner's KrewBot account (the move's "Account" check), as after Sign in with Apple on the Mac.
    t.app.services.db
      .query("INSERT INTO account_trust (oh, role, root, set_at) VALUES (?, 'owner', ?, ?)")
      .run("O".repeat(43), "R".repeat(43), Math.floor(Date.now() / 1000));
    migration = new Migration({
      services: t.app.services,
      secrets: t.app.services.secrets,
      identity: await fromPrivateJwk(JSON.parse((await t.app.services.secrets.get(IDENTITY_SECRET))!)),
      cloud: () => cloud.url,
      moveKeyIds: () => [cloud.moveKey.id],
      relayCap: () => ({ mac: 1, mobile: 1 }),
      pollMs: 100,
      checked: () => {},
    });
    t.app.services.migration = migration;
    t.app.services.events.subscribe((e) => {
      if (e.type === "migration.updated") seen.push(e.status);
    });
  }, 60_000);

  afterAll(async () => {
    await t?.stop().catch(() => undefined);
    cloud?.stop();
    relay?.stop();
  }, 30_000);

  test("stopped, it stays approved: the stopped attempt's dialing doesn't fail it, nor end the next attempt", async () => {
    await viaApp(cloud.url, await migration.cloudStart(maxDevices), (a) => migration.cloudAnswered(a));
    cloud.approve();
    await until("approved", () => migration.status().phase === "approved");

    await viaApp(cloud.url, await migration.cloudStart(maxDevices), (a) => migration.cloudAnswered(a));
    expect(migration.status().phase).toBe("setting_up");
    await Bun.sleep(500);
    expect((await viaApp(cloud.url, await migration.cloudCancel(), (a) => migration.cloudAnswered(a))).phase).toBe("approved");
    // The stopped attempt's dial loop notices (it retries every 2 s).
    await Bun.sleep(3000);
    expect(migration.status()).toMatchObject({ phase: "approved" });
    expect(seen.map((s) => s.phase)).not.toContain("failed");

    // Started again, stopped, and at once "Try again" (within the stopped attempt's 2 s between dials): the new
    // attempt; the one stopped never touches it.
    await viaApp(cloud.url, await migration.cloudStart(maxDevices), (a) => migration.cloudAnswered(a));
    await Bun.sleep(500);
    await viaApp(cloud.url, await migration.cloudCancel(), (a) => migration.cloudAnswered(a));
    placed.shift();
    await viaApp(cloud.url, await migration.cloudStart(maxDevices), (a) => migration.cloudAnswered(a));
    expect(placed).toHaveLength(2);
    await Bun.sleep(3000);
    expect(migration.status().phase).toBe("setting_up");
    // The stopped attempt's loop is gone: only the new attempt's splice is dialed (the old one's, once its 5 minutes
    // ran out, closed the new attempt's transport and failed it).
    const dialsOfFirst = cloud.macDials.filter((m) => m === placed[0]).length;
    await Bun.sleep(4500);
    expect(cloud.macDials.filter((m) => m === placed[0]).length).toBe(dialsOfFirst);
    expect(cloud.macDials.filter((m) => m === placed[1]).length).toBeGreaterThan(1);
    await viaApp(cloud.url, await migration.cloudCancel(), (a) => migration.cloudAnswered(a));
    await Bun.sleep(2500);
    expect(migration.status().phase).toBe("approved");
  }, 60_000);
});
