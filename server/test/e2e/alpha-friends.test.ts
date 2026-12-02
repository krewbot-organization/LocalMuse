// Friends is an alpha feature (docs/localmuse/alpha-features.md): off by default, and while it's off it's dormant.
// Two real servers on the real relay (from the sibling checkout): nothing of Friends is served or offered while
// it's off; one that's off is "unavailable" to its friend, who keeps it as a friend and tries again later (never
// reads it as removed); turned back on, what waited gets through. Skipped when the relay checkout isn't there.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { startTestServer, type TestServer } from "../support/harness.ts";

const RELAY_DIR = process.env.RELAY_DIR ?? resolve(import.meta.dir, "../../../../localmuse-relay");
const haveRelay = existsSync(join(RELAY_DIR, "src/bun.ts"));
const T = (name: string) => `mcp__krewbot__${name}`;

let relay: { url: string; stop(): void };
let alice: TestServer;
let bob: TestServer;

async function until<T>(what: string, f: () => Promise<T | undefined | false> | T | undefined | false, ms = 30_000): Promise<T> {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) {
    const v = await f();
    if (v !== undefined && v !== false) return v;
  }
  throw new Error(`timed out waiting for ${what}`);
}

async function linked(t: TestServer, assistantName: string, userName: string) {
  const file = join(t.dirs.dataDir, "settings.json");
  const s = JSON.parse(readFileSync(file, "utf8"));
  s.relay = { url: relay.url };
  writeFileSync(file, JSON.stringify(s, null, 2));
  await until("the link", async () => (await t.host.call("relay.status", {})).link === "ready");
  await t.host.call("settings.setAssistantName", { name: assistantName });
  await t.host.call("settings.setUserName", { name: userName });
}

const friendTools = (t: TestServer) => t.app.services.mcp.offeredNames().filter((n) => n.startsWith("friend_"));

describe.skipIf(!haveRelay)("Friends as an alpha feature", () => {
  beforeAll(async () => {
    const { startRelay } = await import(join(RELAY_DIR, "src/bun.ts"));
    const { FakeTurn } = await import(join(RELAY_DIR, "src/turn.ts"));
    relay = startRelay({ port: 0, turn: new FakeTurn(), idleTimeoutMs: 1000 });
    [alice, bob] = await Promise.all([startTestServer(), startTestServer()]);
    await Promise.all([linked(alice, "Ada", "Alice"), linked(bob, "Ben", "Bob")]);
  }, 60_000);
  afterAll(async () => {
    await Promise.all([alice?.stop(), bob?.stop()]);
    relay?.stop();
  });

  test("off by default: listed as alpha and off, nothing served, no tools offered", async () => {
    const info = await alice.host.call("server.info", {});
    expect(info.alpha).toEqual([
      expect.objectContaining({ id: "friends", title: "Friends", enabled: false }),
      expect.objectContaining({ id: "voiceCalls", title: "Voice calls", enabled: false }),
    ]);
    expect((await alice.host.call("friends.list", {})).friends).toEqual([]);
    expect((await alice.host.call("friends.invites", {})).invites).toEqual([]);
    await expect(alice.host.call("friends.createInvite", { label: "Bob" })).rejects.toThrow(/Friends is an alpha feature/);
    expect(friendTools(alice)).toEqual([]);
  });

  test("turned on in Settings: served, its tools offered; settings.json says so", async () => {
    for (const t of [alice, bob]) {
      const { info } = await t.host.call("settings.setAlpha", { id: "friends", enabled: true });
      expect(info.alpha?.[0]?.enabled).toBe(true);
    }
    expect(JSON.parse(readFileSync(join(alice.dirs.dataDir, "settings.json"), "utf8")).alpha).toEqual({ friends: true });
    expect(friendTools(alice)).toContain("friend_ask");
    await expect(alice.host.call("settings.setAlpha", { id: "nope", enabled: true })).rejects.toThrow(/not found/i);
  });

  test("off again is dormant: the friend is kept, finds it unavailable and tries later; back on, the ask gets through", async () => {
    const { link } = await alice.host.call("friends.createInvite", { label: "Bobby" });
    const { friend: aliceAtBob } = await bob.host.call("friends.useInvite", { link });
    const bobAtAlice = await until("Bob at Alice's", async () =>
      (await alice.host.call("friends.list", {})).friends.find((f) => f.status === "friends"),
    );

    await alice.host.call("settings.setAlpha", { id: "friends", enabled: false });
    // Nothing of it in the apps, the prompt or the tools; its data is kept.
    expect((await alice.host.call("friends.list", {})).friends).toEqual([]);
    expect(friendTools(alice)).toEqual([]);
    await expect(alice.host.call("friends.ask", { friendId: bobAtAlice.id, message: "hi" })).rejects.toThrow(/alpha feature/);
    expect(alice.app.services.friends.get(bobAtAlice.id).status).toBe("friends");

    // Bob's side chat asks Alice's assistant: refused as unavailable, so it waits (never "they removed us").
    let asked = 0;
    bob.fake.route = (req) => {
      const sys = JSON.stringify(req.body.system ?? "");
      if (!sys.includes("you are in a side chat with")) return undefined;
      return asked++ === 0 ? { tools: [{ name: T("friend_send"), input: { message: "Free Friday?" } }] } : { text: "Sent." };
    };
    alice.fake.route = (req) =>
      JSON.stringify(req.body.system ?? "").includes("Right now you are talking with") ? { text: "Friday works." } : undefined;
    await bob.host.call("friends.ask", { friendId: aliceAtBob.id, message: "Is Alice free Friday?" });
    const db = bob.app.services.db;
    const waiting = () =>
      db.query("SELECT next_try_at FROM friends WHERE id = ? AND next_try_at IS NOT NULL").get(aliceAtBob.id) as {
        next_try_at: number;
      } | null;
    await until("Bob's retry scheduled", () => waiting() ?? false);
    expect(bob.app.services.friends.get(aliceAtBob.id).status).toBe("friends");
    const undelivered = db
      .query("SELECT COUNT(*) AS n FROM friend_messages WHERE friend_id = ? AND direction = 'out' AND delivered_at IS NULL")
      .get(aliceAtBob.id) as { n: number };
    expect(undelivered.n).toBe(1);
    const inAtAlice = () =>
      (
        alice.app.services.db
          .query("SELECT COUNT(*) AS n FROM friend_messages WHERE friend_id = ? AND direction = 'in'")
          .get(bobAtAlice.id) as {
          n: number;
        }
      ).n;
    expect(inAtAlice()).toBe(0);

    // Back on: Bob's next try is let in.
    await alice.host.call("settings.setAlpha", { id: "friends", enabled: true });
    // (Not awaited: a delivery that got through keeps its channel open a while for the reply.)
    const delivering = bob.app.services.friends.flush(aliceAtBob.id);
    await until("the ask at Alice's", () => inAtAlice() > 0 || false);
    // Done here: Alice's answer finishes and the channel closes before the servers stop.
    await alice.app.services.friends.idle();
    bob.app.services.friends.stop();
    await delivering;
    await bob.app.services.friends.idle();
  }, 120_000);
});
