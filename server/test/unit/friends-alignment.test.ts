// Friends after the alignment of 2026-11-25 (friends.md): answers run beside the owner's turns under their own
// caps; the free models refusing a friend session pauses friends silently and the question is tried again
// (within 3 days); a friend's row carries a quiet activity line; usage counts friend sessions on their own line.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase, type Db } from "../../src/db/database.ts";
import { EventHub } from "../../src/core/events.ts";
import { FREE_LIMIT_PAUSE_MS, FreeLimitError, Friends, GIVE_UP_MS, type FriendsDeps } from "../../src/friends/friends.ts";
import { DialError, type dial } from "../../src/relay/dialer.ts";
import { generateIdentity } from "../../src/relay/signed.ts";
import { Usage } from "../../src/telemetry/usage.ts";

let dirs: string[] = [];
const stops: Array<() => void> = [];
afterEach(() => {
  for (const s of stops.splice(0)) s();
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

const unreachable = (async () => {
  throw new DialError("unreachable", "timeout");
}) as unknown as typeof dial;

async function setup(extra: Partial<FriendsDeps> = {}, clock = { t: Date.now() }) {
  const dir = mkdtempSync(join(tmpdir(), "friends-align-"));
  dirs.push(dir);
  const db: Db = openDatabase(join(dir, "db.sqlite"));
  const now = clock.t;
  db.query(
    "INSERT INTO friends (id, aid, jwk, relay_url, label, their_name, status, pass, created_at, updated_at) VALUES ('f1', 'aidM', '{}', 'ws://relay', 'Marco', 'Marco', 'friends', 'p', ?, ?)",
  ).run(now, now);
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
    answer: async () => ({ kind: "reply", text: "ok" }),
    side: async () => {},
    relay: () => {},
    notify: () => {},
    expireCards: () => {},
    dial: unreachable,
    now: () => clock.t,
    ...extra,
  });
  stops.push(() => friends.stop());
  return { db, friends, clock };
}

/** A question from Marco's assistant, made `at`. */
function ask(db: Db, id: string, at: number) {
  db.query(
    "INSERT INTO friend_conversations (id, friend_id, direction, origin_chat_id, turns, state, created_at, updated_at) VALUES (?, 'f1', 'in', NULL, 0, 'open', ?, ?)",
  ).run(`c-${id}`, at, at);
  db.query(
    "INSERT INTO friend_messages (id, friend_id, conversation_id, direction, kind, text, created_at, delivered_at) VALUES (?, 'f1', ?, 'in', 'ask', 'Thursday?', ?, ?)",
  ).run(id, `c-${id}`, at, at);
}

const row = (db: Db, id: string) =>
  db.query("SELECT answered_at, answer_started_at FROM friend_messages WHERE id = ?").get(id) as {
    answered_at: number | null;
    answer_started_at: number | null;
  };
const outbox = (db: Db) =>
  db.query("SELECT kind, text FROM friend_messages WHERE direction = 'out' ORDER BY created_at, rowid").all() as Array<{
    kind: string;
    text: string;
  }>;

describe("the free models refusing a friend session", () => {
  test("pauses answering silently: the question isn't answered or counted, and runs again after the pause", async () => {
    let calls = 0;
    const notes: string[] = [];
    const { db, friends, clock } = await setup({
      answer: async () => {
        calls++;
        if (calls === 1) throw new FreeLimitError();
        return { kind: "reply", text: "Thursday works." };
      },
      notify: (t) => notes.push(t),
    });
    ask(db, "q1", clock.t);
    (friends as unknown as { pump(): void }).pump();
    await friends.idle();
    expect(calls).toBe(1);
    expect(row(db, "q1")).toEqual({ answered_at: null, answer_started_at: null });
    // Nothing for the owner, and no apology to the friend: only "busy" while it waits.
    expect(notes).toEqual([]);
    expect(outbox(db).some((m) => m.text.includes("couldn't"))).toBe(false);
    const due = friends.nextAnswerAt()!;
    expect(due).toBeGreaterThanOrEqual(clock.t + FREE_LIMIT_PAUSE_MS - 1000);
    // Still paused a minute later.
    clock.t += 60_000;
    (friends as unknown as { pump(): void }).pump();
    await friends.idle();
    expect(calls).toBe(1);
    expect(outbox(db).some((m) => m.kind === "waiting" && m.text.includes("busy"))).toBe(true);
    // After the pause it's answered.
    clock.t += FREE_LIMIT_PAUSE_MS;
    (friends as unknown as { pump(): void }).pump();
    await friends.idle();
    expect(calls).toBe(2);
    expect(row(db, "q1").answered_at).not.toBeNull();
    expect(outbox(db).at(-1)).toEqual({ kind: "reply", text: "Thursday works." });
  });

  test("a question still waiting after 3 days gets 'couldn't get an answer'", async () => {
    let calls = 0;
    const { db, friends, clock } = await setup({
      answer: async () => {
        calls++;
        throw new FreeLimitError();
      },
    });
    ask(db, "q1", clock.t - GIVE_UP_MS - 1);
    (friends as unknown as { pump(): void }).pump();
    await friends.idle();
    expect(calls).toBe(0);
    expect(row(db, "q1").answered_at).not.toBeNull();
    expect(outbox(db).at(-1)).toEqual({ kind: "reply", text: "Sorry, I couldn't get an answer." });
  });

  test("answers don't wait for the owner: two run at once, the third waits for room", async () => {
    const release: Array<() => void> = [];
    let running = 0;
    let most = 0;
    const { db, friends, clock } = await setup({
      answer: () =>
        new Promise((resolve) => {
          running++;
          most = Math.max(most, running);
          release.push(() => {
            running--;
            resolve({ kind: "reply", text: "ok" });
          });
        }),
    });
    for (const id of ["q1", "q2", "q3"]) ask(db, id, clock.t++);
    (friends as unknown as { pump(): void }).pump();
    await Bun.sleep(10);
    expect(running).toBe(2);
    for (const r of release.splice(0)) r();
    await Bun.sleep(10);
    for (const r of release.splice(0)) r();
    await friends.idle();
    expect(most).toBe(2);
    expect(["q1", "q2", "q3"].every((id) => row(db, id).answered_at !== null)).toBe(true);
  });
});

describe("a friend's activity line", () => {
  test("the last message either way and the last week's questions each way; none before anything was said", async () => {
    const { db, friends, clock } = await setup();
    expect(friends.list()[0]!.activity).toBeUndefined();
    ask(db, "q1", clock.t - 8 * 24 * 3600_000); // older than a week: not counted
    ask(db, "q2", clock.t - 3600_000);
    db.query(
      "INSERT INTO friend_conversations (id, friend_id, direction, origin_chat_id, request, turns, state, created_at, updated_at) VALUES ('o1', 'f1', 'out', NULL, 'x', 0, 'open', ?, ?)",
    ).run(clock.t - 60_000, clock.t - 60_000);
    expect(friends.list()[0]!.activity).toEqual({ lastAt: clock.t - 3600_000, askedYou: 1, youAsked: 1 });
  });
});

describe("usage from friend sessions", () => {
  test("is part of the totals and on its own line, with runs", () => {
    const dir = mkdtempSync(join(tmpdir(), "friends-usage-"));
    dirs.push(dir);
    const db = openDatabase(join(dir, "db.sqlite"));
    const usage = new Usage(db, () => "UTC");
    const seen: Array<string | undefined> = [];
    usage.listen({ generation: (_e, _m, _t, source) => seen.push(source), compacted: () => {}, turn: () => {} });
    const g = { model: "claude-opus-5-5", usage: { input: 100, output: 20 } } as never;
    usage.generation("claude", g);
    usage.generation("claude", g, undefined, "friends");
    usage.turn("claude", "complete", 1, "friends");
    expect(seen).toEqual([undefined, "friends"]);
    expect(usage.totals().today[0]).toMatchObject({ input: 200, output: 40 });
    expect(usage.friendsTotals().today).toEqual({ input: 100, output: 20, cacheRead: 0, cacheWrite: 0, runs: 1 });
    expect(usage.friendsTotals().month.runs).toBe(1);
  });
});
