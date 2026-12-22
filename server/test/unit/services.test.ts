// Service-level tests on a real (in-memory) SQLite database: no mocks.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { APPROVAL_TTL_MS, Approvals, GRANT_LAPSED, GRANT_TTL_MS } from "../../src/approvals/approvals.ts";
import { ChatStore, toFtsQuery } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import type { EventEnvelope } from "../../src/protocol/events.ts";
import { lowestFreeName, nameToMoveTo } from "../../src/tailscale/tailscale.ts";

function setup() {
  const db = openDatabase(":memory:");
  const events = new EventHub(db);
  const seen: EventEnvelope[] = [];
  events.subscribe((e) => seen.push(e));
  return { db, events, seen, chats: new ChatStore(db, events) };
}

describe("approvals over time", () => {
  test("reminds at 4 hours and on the expiry day, then expires after 3 days and tells the agent once", () => {
    const { db, events, seen, chats } = setup();
    let now = new Date(2026, 10, 7, 9, 0).getTime();
    const approvals = new Approvals(db, events, () => now);
    const chat = chats.create("x");
    const a = approvals.queue(chat.id, "Bash", "k1", "git push");
    expect(approvals.queue(chat.id, "Bash", "k1", "git push").id).toBe(a.id); // not queued twice

    const reminders = () => seen.filter((e) => e.type === "approval.reminder").map((e) => (e.type === "approval.reminder" ? e.reason : ""));
    now += 3 * 3600_000;
    expect(approvals.tick()).toBe(false); // nothing done: no scheduled run to report
    expect(reminders()).toEqual([]);
    now += 3600_000;
    expect(approvals.tick()).toBe(true);
    expect(approvals.tick()).toBe(false);
    expect(reminders()).toEqual(["four_hours"]);

    now = new Date(2026, 10, 10, 0, 30).getTime(); // the expiry day (expires 09:00)
    approvals.tick();
    expect(reminders()).toEqual(["four_hours", "expiry_day"]);
    expect(approvals.get(a.id).status).toBe("pending");

    now = new Date(2026, 10, 10, 9, 0).getTime();
    expect(approvals.tick()).toBe(true);
    expect(approvals.get(a.id).status).toBe("expired");
    expect(approvals.takeAgentNotes(chat.id)).toEqual([
      `#${a.id} (git push) expired without approval, which counts as a rejection. Don't retry it.`,
    ]);
    expect(approvals.takeAgentNotes(chat.id)).toEqual([]);
  });

  test("a checkout survives the initial run for one exact action by the original task", async () => {
    const { db, events, chats } = setup();
    const approvals = new Approvals(db, events);
    const main = chats.create("Shop");
    const worker = chats.createWorker(main.id, "Lamp");
    const key = (url: string) => JSON.stringify({ kind: "krewbot", tool: "browser_click", args: { browser: "b1", url } });
    const pay = approvals.queue(worker.id, "browser_click", key("https://www.shop.example/checkout"), "Click “Place order”", {
      kind: "purchase",
    });

    // Answered while it waits: it wakes at once; unanswered, it gets the card as it is after the slice.
    const waiting = approvals.waitFor(pay.id, 60_000);
    approvals.decide(pay.id, "approve");
    expect((await waiting).status).toBe("approved");
    const other = approvals.queue(worker.id, "browser_click", key("https://shop.example/x"), "Click “Buy”", { kind: "purchase" });
    expect((await approvals.waitFor(other.id, 10)).status).toBe("pending");

    chats.endWorker(worker.id);
    const exact = key("https://www.shop.example/checkout");
    expect(approvals.consumeApproved(main.id, exact)).toBeUndefined();
    expect(approvals.consumeApproved(worker.id, key("https://www.shop.example/cart"))).toBeUndefined();
    expect(approvals.consumeApproved(worker.id, exact)?.id).toBe(pay.id);
    expect(approvals.get(pay.id).status).toBe("used");
    expect(approvals.consumeApproved(worker.id, exact)).toBeUndefined();
  });

  test("an approved call is let through exactly once", () => {
    const { db, events, chats } = setup();
    const approvals = new Approvals(db, events);
    const chat = chats.create("x");
    const a = approvals.queue(chat.id, "Bash", "k", "x");
    expect(approvals.consumeApproved(chat.id, "k")).toBeUndefined();
    approvals.decide(a.id, "approve");
    expect(approvals.consumeApproved(chat.id, "other")).toBeUndefined();
    expect(approvals.consumeApproved(chat.id, "k")?.status).toBe("used");
    expect(approvals.consumeApproved(chat.id, "k")).toBeUndefined();
  });

  test("an approval's 10 minutes start when the agent's turn picks it up; one held for a macOS permission waits", () => {
    const { db, events, chats } = setup();
    let now = 1_000_000;
    const approvals = new Approvals(db, events, () => now);
    const chat = chats.create("x");
    const a = approvals.queue(chat.id, "Bash", "k", "x");
    approvals.decide(a.id, "approve");
    // The go-ahead waits behind a long turn: its minutes haven't started.
    now += 3 * GRANT_TTL_MS;
    approvals.tick();
    expect(approvals.hasApproved(chat.id, "k")).toBe(true);
    approvals.pickedUp(chat.id);
    now += GRANT_TTL_MS - 1;
    expect(approvals.hasApproved(chat.id, "k")).toBe(true);
    // Stopped for a macOS permission: held until the turn told it's on picks it up again.
    approvals.hold(chat.id, "k");
    now += 3 * GRANT_TTL_MS;
    approvals.tick();
    expect(approvals.hasApproved(chat.id, "k")).toBe(true);
    approvals.pickedUp(chat.id);
    now += GRANT_TTL_MS;
    expect(approvals.hasApproved(chat.id, "k")).toBe(false);
    expect(approvals.consumeApproved(chat.id, "k")).toBeUndefined();
    // Lapsed: the card says Expired, ask again (not Approved), at the next tick: no machine is woken for it. The turn
    // that had it didn't use it (done another way, or no longer needed): the agent isn't told to do it again.
    expect(approvals.nextDueAt()).toBeUndefined();
    expect(approvals.tick()).toBe(true);
    expect(approvals.get(a.id)).toMatchObject({ status: "expired", expiredReason: GRANT_LAPSED });
    expect(approvals.takeAgentNotes(chat.id)).toEqual([]);
  });

  test("an approval is its person's: another person's turn in the chat can't use it, nor start its minutes", () => {
    const { db, events, chats } = setup();
    let now = 1_000_000;
    const approvals = new Approvals(db, events, () => now);
    const chat = chats.create("x");
    chats.setAsker(chat.id, "guest-account");
    const a = approvals.queue(chat.id, "mac_window_screenshot", "k", "Screenshot");
    approvals.decide(a.id, "approve");
    // The owner's turn: not theirs to use (it would run on the owner's Mac), and their turn doesn't start its clock.
    chats.setAsker(chat.id, "");
    approvals.pickedUp(chat.id);
    now += GRANT_TTL_MS;
    expect(approvals.hasApproved(chat.id, "k")).toBe(false);
    expect(approvals.consumeApproved(chat.id, "k")).toBeUndefined();
    // The guest's turn: theirs.
    chats.setAsker(chat.id, "guest-account");
    approvals.pickedUp(chat.id);
    expect(approvals.hasApproved(chat.id, "k")).toBe(true);
    expect(approvals.consumeApproved(chat.id, "k")?.status).toBe("used");
    // A guest's worker's approved checkout isn't paid from the owner's turn.
    const worker = chats.createWorker(chat.id, "Shop");
    const pay = approvals.queue(worker.id, "browser_click", JSON.stringify({ args: { url: "https://shop.example/cart" } }), "Pay", {
      kind: "purchase",
    });
    approvals.decide(pay.id, "approve");
    chats.endWorker(worker.id);
    chats.setAsker(chat.id, "");
    const payment = JSON.stringify({ args: { url: "https://shop.example/cart" } });
    expect(approvals.consumeApproved(chat.id, payment)).toBeUndefined();
    chats.setAsker(worker.id, "");
    expect(approvals.consumeApproved(worker.id, payment)).toBeUndefined();
    chats.setAsker(chat.id, "guest-account");
    chats.setAsker(worker.id, "guest-account");
    expect(approvals.consumeApproved(worker.id, payment)?.id).toBe(pay.id);
  });

  test("a go-ahead never picked up lapses as a card would, 3 days after the tap, and the agent is told; friends' cards never do", () => {
    const { db, events, chats } = setup();
    let now = 1_000_000;
    const approvals = new Approvals(db, events, () => now);
    const chat = chats.create("x");
    const a = approvals.queue(chat.id, "Bash", "k", "x");
    const friend = approvals.queue(chat.id, "friend_answer", "f", "Send Sam the answer");
    approvals.decide(a.id, "approve");
    approvals.decide(friend.id, "approve");
    now += APPROVAL_TTL_MS + 1;
    approvals.tick();
    expect(approvals.get(a.id).status).toBe("expired");
    expect(approvals.get(friend.id).status).toBe("approved");
    // No turn ever had it: the agent is told it wasn't done.
    const [note] = approvals.takeAgentNotes(chat.id);
    expect(note).toContain(`#${a.id} (x) was approved, but it lapsed before your turn got to it`);
  });
});

describe("event log", () => {
  test("durable events get sequence numbers and can be replayed; deltas can't", () => {
    const { events, chats } = setup();
    const chat = chats.create("a");
    events.publish({ type: "part.delta", chatId: chat.id, messageId: "m", partIndex: 0, offset: 0, text: "x" });
    const all = events.since(0);
    expect(all.resync).toBe(false);
    expect(all.events.every((e) => e.type !== "part.delta" && "seq" in e)).toBe(true);
    const first = all.events[0]!;
    const mid = "seq" in first ? first.seq : 0;
    expect(events.since(mid).events.length).toBe(all.events.length - 1);
    expect(events.since(all.seq + 5).resync).toBe(true);
  });

  test("a client too far behind is told to resync", () => {
    const db = openDatabase(":memory:");
    const events = new EventHub(db, 10);
    const chats = new ChatStore(db, events);
    for (let i = 0; i < 1100; i++) chats.create(`c${i}`);
    expect(events.since(1).resync).toBe(true);
    expect(events.since(events.currentSeq() - 3).events.length).toBe(3);
  });
});

describe("database", () => {
  test("a database from a newer server is refused, not misread", () => {
    const dir = mkdtempSync(join(tmpdir(), "krewbot-db-"));
    try {
      const path = join(dir, "db.sqlite");
      const db = openDatabase(path);
      const version = (db.query("PRAGMA user_version").get() as { user_version: number }).user_version;
      db.run(`PRAGMA user_version = ${version + 1}`);
      db.close();
      expect(() => openDatabase(path)).toThrow(/newer KrewBot/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("chat store", () => {
  test("checkpoints are stored per chat and the latest is returned", () => {
    const { chats } = setup();
    const chat = chats.create("c");
    chats.addMessage(chat.id, "user", [{ type: "text", text: "hi" }]);
    chats.addCheckpoint(chat.id, "claude", "summary one");
    chats.addCheckpoint(chat.id, "claude", "summary two");
    expect(chats.latestCheckpoint(chat.id)?.summary).toBe("summary two");
  });

  test("checkpoint stops at the last submitted message even when another arrives", () => {
    const { chats } = setup();
    const { id } = chats.create("c");
    const submitted = chats.addMessage(id, "user", [{ type: "text", text: "first" }]);
    chats.addMessage(id, "user", [{ type: "text", text: "queued" }]);
    chats.addCheckpoint(id, "opencode", "summary", submitted.id);
    expect(chats.latestCheckpoint(id)?.upToMessageId).toBe(submitted.id);
  });

  test("messages left streaming by a crash are closed as errors on start", () => {
    const { chats } = setup();
    const chat = chats.create("c");
    const m = chats.addMessage(
      chat.id,
      "agent",
      [{ type: "tool", toolCallId: "t", name: "x", rawName: "x", status: "running", summary: "" }],
      "streaming",
    );
    chats.failInterruptedMessages();
    const after = chats.getMessage(m.id);
    expect(after.status).toBe("error");
    expect(after.parts[0]).toMatchObject({ status: "error" });
  });

  test("search queries are made safe for FTS", () => {
    // OR between two words is the only operator that passes: "a OR b" finds either (search-words.ts).
    expect(toFtsQuery(`budget "AND" OR (x*`)).toBe(`"budget"* AND ("AND"* OR "x"*)`);
    expect(toFtsQuery(`OR NEAR(a b) AND`)).toBe(`"OR"* AND "NEAR"* AND "a"* AND "b"* AND "AND"*`);
    expect(toFtsQuery("!!!")).toBe("");
  });

  test("chat search: every word must appear, a OR b finds either", () => {
    const { chats } = setup();
    const { id } = chats.create("c");
    chats.addMessage(id, "user", [{ type: "text", text: "The Thornbury hive has two frames left" }]);
    chats.addMessage(id, "user", [{ type: "text", text: "Winterfold answered too" }]);
    const found = (q: string) => chats.search(q).map((h) => h.snippet.replace(/[[\]]/g, ""));
    expect(found("hive frames")).toHaveLength(1);
    expect(found("hive Winterfold")).toHaveLength(0);
    expect(found("Thornbury OR Winterfold")).toHaveLength(2);
    expect(found("hive OR answered frames")).toHaveLength(1);
  });
});

describe("tailscale names", () => {
  test("a new server takes the lowest free krewbotN", () => {
    expect(lowestFreeName([])).toBe("krewbot1");
    expect(lowestFreeName(["krewbot1", "krewbot3", "iphone"])).toBe("krewbot2");
    expect(lowestFreeName(Array.from({ length: 10 }, (_, i) => `krewbot${i + 1}`))).toBeUndefined();
  });

  test("a suffixed name moves the server to the next free number", () => {
    expect(nameToMoveTo("krewbot1", "krewbot1.tail0b.ts.net", ["krewbot2"])).toBeUndefined();
    expect(nameToMoveTo("krewbot1", "krewbot1-1.tail0b.ts.net", ["krewbot1"])).toBe("krewbot2");
    expect(nameToMoveTo("krewbot1", "krewbot1-1.tail0b.ts.net", ["krewbot1", "krewbot2"])).toBe("krewbot3");
  });
});
