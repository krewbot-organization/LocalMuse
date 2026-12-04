// The Friends UX pass of 2026-11-27 (friends.md): what the owner reads when asking a friend ends, how the agent
// knows its friends by name, and the logs behind a card that came without a draft. Each test fails on the code
// before the pass.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recentProblems } from "../../src/core/log.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase, type Db } from "../../src/db/database.ts";
import { FriendAnswerer, sideChatNote } from "../../src/friends/answer.ts";
import { Friends, MAX_STORED_PER_FRIEND, type FriendsDeps, type SideOutcome } from "../../src/friends/friends.ts";
import { friendsSection } from "../../src/memory/instructions.ts";
import { friendTools } from "../../src/mcp/tools/friends.ts";
import { DialError, type dial } from "../../src/relay/dialer.ts";
import { generateIdentity } from "../../src/relay/signed.ts";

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

async function setup(extra: Partial<FriendsDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "friends-ux-"));
  dirs.push(dir);
  const db: Db = openDatabase(join(dir, "db.sqlite"));
  const now = Date.now();
  db.query(
    "INSERT INTO friends (id, aid, jwk, relay_url, label, their_name, status, pass, created_at, updated_at) VALUES ('f1', 'aidM', '{}', 'ws://relay', 'Marco', 'Marco', 'friends', 'p', ?, ?)",
  ).run(now, now);
  const friends = new Friends({
    db,
    events: new EventHub(db),
    identity: await generateIdentity(),
    gate: { issueTicket: async () => ({ ticket: "t", secret: "s", jti: "j" }), issuePass: async () => "pass" },
    relayUrl: () => "ws://relay",
    ownName: () => "",
    ownerName: () => "Ada's owner",
    sharing: () => ({}),
    setSharingLabel: () => {},
    forgetSharing: () => {},
    limits: () => ({ maxTurns: 20, maxInboundPerHour: 30, maxConcurrentAnswers: 2, maxAnswersPerHour: 0, maxOutboundPerHour: 20 }),
    answer: async () => ({ kind: "reply", text: "ok" }),
    side: async () => {},
    relay: () => {},
    notify: () => {},
    expireCards: () => {},
    dial: unreachable,
    ...extra,
  });
  stops.push(() => friends.stop());
  return { db, friends };
}

describe("when asking a friend ends", () => {
  test("the note says what was asked and quotes their answer; the notification names neither, nor 'side chat'", () => {
    const n = sideChatNote("Marco", "Is Marco free Thursday evening?", "He's free after 7.", "answer");
    expect(n.text).toBe("You asked Marco's assistant: “Is Marco free Thursday evening?”\nTheir answer:\n> He's free after 7.");
    expect(n.title).toBe("Marco's assistant answered");
    for (const s of [n.title, n.body]) {
      expect(s).not.toContain("free after 7");
      expect(s).not.toContain("Thursday");
    }
    for (const o of ["answer", "needs-you", "failed"] as SideOutcome[]) {
      const x = sideChatNote("Marco", "Thursday?", "text", o);
      expect(`${x.text} ${x.title} ${x.body}`.toLowerCase()).not.toContain("side chat");
    }
  });

  test("a side chat that couldn't ask never says their assistant answered", () => {
    const n = sideChatNote("Marco", "Thursday?", "Couldn't reach Marco's assistant (tried for 3 days).", "failed");
    expect(n.title).toBe("Couldn't ask Marco");
    expect(n.title).not.toContain("answered");
    // Our own line, not their words: not quoted.
    expect(n.text).toBe("You asked Marco's assistant: “Thursday?”\nCouldn't reach Marco's assistant (tried for 3 days).");
    expect(sideChatNote("Marco", "Thursday?", "To go on asking Marco, I need to know: which Thursday?", "needs-you").title).toBe(
      "Asking Marco: a question for you",
    );
  });

  test("a side session that fails says it was our side, and is relayed as a failure", async () => {
    const finished: Array<[string, string | undefined]> = [];
    const answerer = new FriendAnswerer({
      events: { subscribe: () => () => {} },
      limits: () => ({ maxTurns: 4 }),
      ownerName: () => "Sam",
      assistantName: () => "Dough",
      sharing: () => ({}),
      timeZone: () => "UTC",
      model: () => undefined,
      workDir: "/tmp",
      stateDir: "/tmp",
      sandboxProfile: () => undefined,
      runHidden: async () => ({ ok: false, text: "", error: "boom", toolCalls: [], engine: "opencode" }),
    } as never);
    answerer.friends = {
      conversation: () => ({ id: "c-ux-1", state: "open", turns: 0 }),
      finish: (_id: string, result: string, outcome?: string) => finished.push([result, outcome]),
    } as never;
    await answerer.side({ id: "f1", label: "Bob" } as never, { id: "c-ux-1", turns: 0, request: "Hi?", state: "open" } as never, []);
    expect(finished).toEqual([["Something went wrong on my side, so I couldn't ask Bob's assistant. Try again.", "failed"]]);
  });

  test("their assistant refusing us is relayed as a failure", async () => {
    const relayed: Array<[string, SideOutcome]> = [];
    const { friends, db } = await setup({
      relay: (_f, _c, text, outcome) => relayed.push([text, outcome]),
      dial: (async () => {
        throw new DialError("gone", "unknown_device");
      }) as unknown as typeof dial,
    });
    const c = friends.ask(friends.get("f1"), "Thursday?", null);
    db.query(
      "INSERT INTO friend_messages (id, friend_id, conversation_id, direction, kind, text, created_at) VALUES ('m1', 'f1', ?, 'out', 'ask', 'Thursday?', ?)",
    ).run(c.id, Date.now());
    await friends.flush("f1");
    expect(relayed).toEqual([
      [
        "Marco's assistant isn't taking messages, so Marco is no longer in your Friends. A new invite can make you friends again.",
        "failed",
      ],
    ]);
  });
});

describe("answering past the caps", () => {
  test("an owner with no name known: 'busy' never says 'My owner'", async () => {
    const { db, friends } = await setup();
    const at = Date.now();
    db.query(
      "INSERT INTO friend_conversations (id, friend_id, direction, origin_chat_id, turns, state, created_at, updated_at) VALUES ('c-q1', 'f1', 'in', NULL, 0, 'open', ?, ?)",
    ).run(at, at);
    db.query(
      "INSERT INTO friend_messages (id, friend_id, conversation_id, direction, kind, text, created_at, delivered_at) VALUES ('q1', 'f1', 'c-q1', 'in', 'ask', 'Thursday?', ?, ?)",
    ).run(at, at);
    (friends as unknown as { pump(): void }).pump();
    const busy = db.query("SELECT text FROM friend_messages WHERE direction = 'out' AND kind = 'waiting'").get() as { text: string };
    expect(busy.text).toBe("I'm busy right now; I'll answer shortly.");
    expect(busy.text).not.toContain("My owner");
  });
});

describe("the agent knows its friends by name", () => {
  test("its instructions name them, and say not to ask who they mean", () => {
    expect(friendsSection([])).toBe("");
    const s = friendsSection(["Marco", "Ana"]);
    expect(s).toContain("friend_ask: Marco, Ana");
    expect(s).toContain("don't ask who they mean");
  });

  test("friend_ask with a name that isn't a friend lists the friends there are", async () => {
    const { friends } = await setup();
    const ask = friendTools(friends, {} as never).find((t) => t.name === "friend_ask")!;
    const out = (await ask.handler({ ownerTurn: true, chatId: "c" } as never, { friend: "Marc", request: "Thursday?" } as never)) as {
      text: string;
    };
    expect(out.text).toContain('no friend called "Marc"');
    expect(out.text).toContain("The user's friends: Marco.");
  });
});

describe("drafting the owner's answer", () => {
  test("a drafting run that fails is logged (no content), so an empty draft on a card can be explained", async () => {
    const queued: unknown[] = [];
    const answerer = new FriendAnswerer({
      events: { subscribe: () => () => {} },
      approvals: { queue: (...a: unknown[]) => queued.push(a) },
      mainChatId: () => "main",
      ownerName: () => "Sam",
      assistantName: () => "Dough",
      sharing: () => ({}),
      timeZone: () => "UTC",
      model: () => undefined,
      workDir: "/tmp",
      stateDir: "/tmp",
      sandboxProfile: () => undefined,
      runHidden: async () => ({ ok: false, text: "", error: "drafting engine fell over", toolCalls: [], engine: "opencode" }),
    } as never);
    await (answerer as unknown as { draft(f: unknown, c: unknown, q: string): Promise<void> }).draft(
      { id: "f1", label: "Bob" },
      { id: "c-draft-1", turns: 1 },
      "Where does Sam work?",
    );
    const line = recentProblems().find((l) => l.includes("c-draft-1"));
    expect(line).toContain("drafting engine fell over");
    expect(line).not.toContain("Where does Sam work");
    expect(queued.length).toBe(1);
  });
});

describe("a friend's flood (#45)", () => {
  const msg = (n: number, conversation = `conv-${String(n).padStart(4, "0")}`) =>
    ({ t: "msg", id: `msg-${String(n).padStart(4, "0")}`, conversation, kind: "ask", text: "x".repeat(16_000), at: 0 }) as const;
  const count = (db: Db, sql: string) => (db.query(sql).get() as { n: number }).n;

  test("past the hourly limit one question is told 'too many'; the rest are refused before anything is stored", async () => {
    const { db, friends } = await setup();
    const taken = Array.from({ length: 40 }, (_, i) => friends.receive("f1", msg(i)));
    expect(taken.filter(Boolean).length).toBe(31);
    expect(taken.slice(31).every((x) => !x)).toBe(true);
    expect(count(db, "SELECT COUNT(*) AS n FROM friend_messages WHERE direction = 'in'")).toBe(31);
    expect(count(db, "SELECT COUNT(*) AS n FROM friend_conversations")).toBe(31);
    expect(count(db, "SELECT COUNT(*) AS n FROM friend_messages WHERE direction = 'out' AND kind = 'end'")).toBe(1);
  });

  test("a friend's stored conversations are capped", async () => {
    const { db, friends } = await setup();
    const old = Date.now() - 2 * 3600_000;
    const insert = db.query(
      "INSERT INTO friend_conversations (id, friend_id, direction, origin_chat_id, turns, state, created_at, updated_at) VALUES (?, 'f1', 'in', NULL, 0, 'done', ?, ?)",
    );
    for (let i = 0; i < MAX_STORED_PER_FRIEND.conversations; i++) insert.run(`old-${i}`, old, old);
    expect(friends.receive("f1", msg(1))).toBe(false);
    expect(count(db, "SELECT COUNT(*) AS n FROM friend_messages")).toBe(0);
  });
});

describe("open invites", () => {
  test("invites made in the same millisecond still list newest first (F-5)", async () => {
    let n = 0;
    const { db, friends } = await setup({
      ownName: () => "Ada",
      now: () => 1_000_000,
      gate: {
        issueTicket: async (expiresAt: number) => {
          const jti = `j${n++}`;
          db.query("INSERT INTO relay_tickets (jti, expires_at, secret_hash) VALUES (?, ?, 'h')").run(jti, Math.floor(expiresAt / 1000));
          return { ticket: "t", secret: "s", jti };
        },
        issuePass: async () => "pass",
      },
    });
    for (const label of ["Zed", "Spare", "Bobby"]) await friends.createInvite(label);
    expect(friends.openInvites().map((i) => i.label)).toEqual(["Bobby", "Spare", "Zed"]);
  });
});
