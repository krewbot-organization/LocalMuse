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
  const seed = (before: string, notices?: string) => buildSeed(chats, chat, "opencode", before, notices) ?? "";

  chats.setEngineSession(chat, "opencode", "s1");
  say("user", "hello");
  const told = chats.lastMessageId(chat)!;
  say("agent", "a long reply");
  chats.addMessage(chat, "system", [{ type: "card", card: "notice", notice: { text: "Reminder: Bins", level: "info" } }]);
  chats.setEngineSeenUpTo(chat, "opencode", chats.lastMessageId(chat)!, told);
  const next = say("user", "snooze that");
  expect(seed(next)).toContain("Reminder: Bins");

  const seen = chats.engineSeen(chat, "opencode")!;
  chats.addCheckpoint(chat, "opencode", "They said hello.", seen.upTo);
  expect(seed(next)).toContain("Reminder: Bins");
  chats.clearEngineSession(chat, "opencode");
  const fresh = seed(next, seen.notices);
  expect(fresh).toContain("They said hello.");
  expect(fresh).toContain("Reminder: Bins");
  expect(fresh).not.toContain("a long reply");

  chats.setEngineSession(chat, "opencode", "s2");
  chats.setEngineSeenUpTo(chat, "opencode", next, next);
  expect(seed(say("user", "thanks"))).toBe("");
});
