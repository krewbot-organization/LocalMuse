// A server that handed off to another (live migration, design §17) never links to the relay again: the new
// server holds the assistant's aid there, and two links for one aid would keep replacing each other (4000).
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kvSet } from "../../src/db/database.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { standInRelay } from "../support/stand-in-relay.ts";

const relay = await standInRelay();
const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-moved-")));
let t: TestServer | undefined;
afterAll(async () => {
  await t?.stop();
  relay.stop();
  rmSync(home, { recursive: true, force: true });
});

async function until(what: string, f: () => boolean | Promise<boolean>, ms = 10_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await f()) return;
  throw new Error(`timed out waiting for ${what}`);
}

test("after a handoff, a restart doesn't link to the relay again", async () => {
  t = await startTestServer({ home });
  const file = join(t.dirs.dataDir, "settings.json");
  const own = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  writeFileSync(file, JSON.stringify({ ...own, relay: { url: relay.url } }, null, 2));
  const { aid } = t.app.services.relay.status();
  relay.registered.push({ aid });
  await until("the link", () => t!.app.services.relayLink.state().state === "ready");
  expect(relay.linked).toEqual([aid]);

  // What a finished handoff leaves (Migration.handoff).
  kvSet(t.app.services.db, "migration.moved", JSON.stringify({ addresses: [], fingerprint: "" }));
  await t.stop();
  t = await startTestServer({ home });
  await Bun.sleep(1500);
  expect(t.app.services.relayLink.state().state).toBe("off");
  expect(relay.linked).toEqual([aid]);
}, 30_000);
