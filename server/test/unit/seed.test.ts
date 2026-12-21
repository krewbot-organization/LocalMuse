// What a chat's engine session is told it missed (turns/seed.ts): a reminder that fired during a reply, across a compaction.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { buildSeed } from "../../src/turns/seed.ts";

const dir = mkdtempSync(join(tmpdir(), "krewbot-seed-"));
const db = openDatabase(join(dir, "test.sqlite"));
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a reminder that fired during a reply is told after a compaction, in the same session or a new one, and then no more", () => {
  const chats = new ChatStore(db, new EventHub(db));
  const chat = chats.mainChatId();
  const say = (author: "user" | "agent", text: string) => chats.addMessage(chat, author, [{ type: "text", text }]).id;
  const seed = (before: string) => buildSeed(chats, chat, "opencode", before, "UTC") ?? "";

  chats.setEngineSession(chat, "opencode", "s1");
  say("user", "hello");
  // The reply's row is there before its turn is told what it missed.
  const told = say("agent", "a long reply");
  chats.addMessage(chat, "system", [{ type: "card", card: "notice", notice: { text: "Reminder: Bins", level: "info" } }]);
  chats.setEngineSeenUpTo(chat, "opencode", chats.lastMessageId(chat)!, told);

  // A reply to a worker's result, which tells the session of no notice: the summary has it, so it isn't repeated.
  say("agent", "the worker is done");
  chats.setEngineSeenUpTo(chat, "opencode", chats.lastMessageId(chat)!);
  const last = chats.lastMessageId(chat)!;
  chats.addCheckpoint(chat, "opencode", "They said hello.");
  // The whole chat is summarized: idle compaction has nothing left to do.
  expect(chats.latestCheckpoint(chat)!.upToMessageId).toBe(last);
  const next = say("user", "snooze that");
  expect(seed(next)).toContain("Reminder: Bins");
  chats.clearEngineSession(chat, "opencode");
  const fresh = seed(next);
  expect(fresh).toContain("They said hello.");
  expect(fresh).toContain("Reminder: Bins");
  expect(fresh).not.toContain("a long reply");
  expect(fresh).not.toContain("the worker is done");

  // Compacted during the turn that was told of it: a session after that isn't told again.
  chats.addCheckpoint(chat, "opencode", "They snoozed the bins.", next, chats.lastMessageId(chat)!);
  expect(seed(say("user", "and now?"))).not.toContain("Reminder: Bins");

  chats.setEngineSession(chat, "opencode", "s2");
  chats.setEngineSeenUpTo(chat, "opencode", chats.lastMessageId(chat)!, chats.lastMessageId(chat)!);
  expect(seed(say("user", "thanks"))).toBe("");
});
