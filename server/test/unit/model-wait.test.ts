// What a chat shows while the local model works for it (chat-store.ts shownWait): during a summary of the chat
// (OpenCode's compaction), "summarizing" from the start of its reading to the end of its answer.
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";

test("a summary's reading and writing show as summarizing; a queue or a restart still says so", () => {
  expect(ChatStore.shownWait("prefill", true)).toBe("summarizing");
  // The reading is done and the summary is being written: the gate clears its stage, the chat still summarizes.
  expect(ChatStore.shownWait(undefined, true)).toBe("summarizing");
  expect(ChatStore.shownWait("queued", true)).toBe("queued");
  expect(ChatStore.shownWait("recovering", true)).toBe("recovering");
  // An ordinary reply: as the gate says.
  expect(ChatStore.shownWait("prefill", false)).toBe("prefill");
  expect(ChatStore.shownWait(undefined, false)).toBeUndefined();
});

test("a busy chat publishes summarizing, and its end clears it", () => {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-model-wait-"));
  const db = openDatabase(join(dir, "test.sqlite"));
  try {
    const events = new EventHub(db);
    const chats = new ChatStore(db, events);
    const id = chats.mainChatId();
    const seen: (string | undefined)[] = [];
    events.subscribe((e) => {
      if (e.type === "chat.upserted" && e.chat.id === id) seen.push(e.chat.modelWait);
    });
    chats.setBusy(id, true);
    chats.setModelWait(id, ChatStore.shownWait("prefill", true));
    chats.setModelWait(id, ChatStore.shownWait(undefined, true)); // unchanged: not published again
    chats.setBusy(id, false);
    expect(seen).toEqual([undefined, "summarizing", undefined]);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
