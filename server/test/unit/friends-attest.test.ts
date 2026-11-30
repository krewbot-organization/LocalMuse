// A friend connect carries our assistant's own lm-attest (localmuse-relay PROTOCOL.md, friend connects): never a
// device's. attest_required renews it and tries again; assistant_banned is about us, so the friend isn't read as
// having removed us; unknown_device still means they did.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, type Db } from "../../src/db/database.ts";
import { EventHub } from "../../src/core/events.ts";
import { Friends, type FriendsDeps } from "../../src/friends/friends.ts";
import { DialError, type dial } from "../../src/relay/dialer.ts";
import { generateIdentity } from "../../src/relay/signed.ts";

let dirs: string[] = [];
afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

async function setup(dialer: typeof dial, extra: Partial<FriendsDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "friends-attest-"));
  dirs.push(dir);
  const db: Db = openDatabase(join(dir, "db.sqlite"));
  const now = Date.now();
  db.query(
    "INSERT INTO friends (id, aid, jwk, relay_url, label, their_name, status, pass, created_at, updated_at) VALUES ('f1', 'aidM', '{}', 'ws://relay', 'Marco', 'Marco', 'friends', 'p', ?, ?)",
  ).run(now, now);
  db.query(
    "INSERT INTO friend_messages (id, friend_id, conversation_id, direction, kind, text, created_at) VALUES ('m1', 'f1', 'c1', 'out', 'ask', 'hi', ?)",
  ).run(now);
  const friends = new Friends({
    db,
    events: new EventHub(db),
    identity: await generateIdentity(),
    gate: { issueTicket: async () => ({ ticket: "t", secret: "s", jti: "j" }), issuePass: async () => "pass" },
    relayUrl: () => "ws://relay",
    ownName: () => "Alice",
    ownerName: () => "Alice",
    sharing: () => ({}),
    setSharingLabel: () => {},
    forgetSharing: () => {},
    limits: () => ({ maxTurns: 20, maxInboundPerHour: 30, maxConcurrentAnswers: 2, maxAnswersPerHour: 60, maxOutboundPerHour: 20 }),
    answer: async () => ({ kind: "reply", text: "" }),
    side: async () => {},
    relay: () => {},
    notify: () => {},
    expireCards: () => {},
    dial: dialer,
    ...extra,
  });
  return { db, friends };
}

describe("friend connects and our own lm-attest", () => {
  test("carry our assistant's lm-attest as an assistant; attest_required renews it and dials again", async () => {
    const seen: Array<{ attest?: string; peer?: string }> = [];
    let held = "old-attest";
    const dialer = (async (o: Parameters<typeof dial>[0]) => {
      seen.push({ attest: o.attest, peer: o.peer });
      throw new DialError(
        o.attest === "new-attest" ? "unreachable" : "attest_required",
        o.attest === "new-attest" ? "timeout" : "attest_required",
      );
    }) as typeof dial;
    let renewed = 0;
    const { db, friends } = await setup(dialer, {
      attest: () => held,
      renewAttest: async () => {
        renewed++;
        held = "new-attest";
        return true;
      },
    });
    await friends.flush("f1");
    friends.stop();
    expect(renewed).toBe(1);
    expect(seen[0]).toEqual({ attest: "old-attest", peer: "assistant" });
    expect(seen.slice(1).every((s) => s.attest === "new-attest" && s.peer === "assistant")).toBe(true);
    // Still a friend, retried later.
    expect(
      (db.query("SELECT status, next_try_at FROM friends WHERE id = 'f1'").get() as { status: string; next_try_at: number | null }).status,
    ).toBe("friends");
  });

  test("assistant_banned is about us: the friend stays, and no more dials until the ban is lifted", async () => {
    let banned = false;
    let dials = 0;
    const dialer = (async () => {
      dials++;
      throw new DialError("assistant_banned", "assistant_banned");
    }) as typeof dial;
    const { db, friends } = await setup(dialer, { attest: () => "a", banned: () => banned, onBanned: () => (banned = true) });
    await friends.flush("f1");
    expect(banned).toBe(true);
    await friends.flush("f1");
    friends.stop();
    expect(dials).toBe(1);
    expect((db.query("SELECT status FROM friends WHERE id = 'f1'").get() as { status: string }).status).toBe("friends");
  });

  test("unknown_device still means they removed us", async () => {
    const dialer = (async () => {
      throw new DialError("unknown_device", "unknown_device");
    }) as typeof dial;
    const { db, friends } = await setup(dialer, { attest: () => "a" });
    await friends.flush("f1");
    friends.stop();
    expect((db.query("SELECT status FROM friends WHERE id = 'f1'").get() as { status: string }).status).toBe("removed");
  });

  // A friend whose Friends is off (alpha, docs/localmuse/alpha-features.md): its gateway answers "refused" (the relay
  // says asleep) and its own server "unavailable". Both are "try later", never "they removed us".
  for (const code of ["asleep", "refused", "unavailable"])
    test(`${code} from a paused friend is retried later, never read as removed`, async () => {
      const dialer = (async () => {
        throw new DialError(code, code);
      }) as typeof dial;
      const { db, friends } = await setup(dialer);
      await friends.flush("f1");
      friends.stop();
      const row = db.query("SELECT status, next_try_at FROM friends WHERE id = 'f1'").get() as {
        status: string;
        next_try_at: number | null;
      };
      expect(row.status).toBe("friends");
      expect(row.next_try_at).not.toBeNull();
    });

  test("dormant (Friends off here): nothing dialed, nothing due; back on, the outbox is delivered", async () => {
    let dials = 0;
    let on = false;
    const dialer = (async () => {
      dials++;
      throw new DialError("unreachable", "timeout");
    }) as typeof dial;
    const { friends } = await setup(dialer, { enabled: () => on });
    await friends.flush("f1");
    friends.flushAll(0);
    expect(friends.nextDueAt()).toBeUndefined();
    await Bun.sleep(20);
    expect(dials).toBe(0);
    on = true;
    friends.setEnabled(true, false);
    expect(friends.nextDueAt()).toBeDefined();
    await friends.flush("f1");
    friends.stop();
    expect(dials).toBeGreaterThan(0);
  });
});
