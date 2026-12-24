// A reply's tool rows when it ends (turns/turn-runner.ts ReplyStream): a call whose result never came (the stop landed
// as it started) doesn't look finished; one whose result came keeps it; a card waiting on the user stays waiting.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import type { ToolPart } from "../../src/protocol/models.ts";
import { CUT_OFF, ReplyStream } from "../../src/turns/turn-runner.ts";

const dir = mkdtempSync(join(tmpdir(), "krewbot-reply-stream-"));
const db = openDatabase(join(dir, "test.sqlite"));
afterAll(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

test("a call still open when the reply ends is shown as not finished, not done; results and cards keep theirs", () => {
  const events = new EventHub(db);
  const chats = new ChatStore(db, events);
  const chat = chats.mainChatId();
  const reply = chats.addMessage(chat, "agent", [], "streaming");
  const stream = new ReplyStream(reply, chats, events, { title: () => undefined, changes: () => false });
  stream.toolStarted("ran", "Bash", { command: "echo hi" });
  stream.toolFinished("ran", true, "hi");
  stream.toolStarted("card", "Bash", { command: "git push" });
  stream.toolFinished("card", true, "This needs the user's approval and is queued as #7.");
  stream.toolStarted("open", "Bash", { command: "rm -rf build" });
  stream.finish("complete");

  const parts = () => chats.getMessage(reply.id)!.parts.filter((p): p is ToolPart => p.type === "tool");
  const [ran, card, open] = parts();
  expect([ran!.status, ran!.output]).toEqual(["done", "hi"]);
  expect([card!.status, card!.approvalId]).toEqual(["awaiting_approval", 7]);
  expect([open!.status, open!.output]).toEqual(["error", CUT_OFF]);

  // Its result coming after all puts it right.
  stream.toolFinished("open", true, "removed");
  expect([parts()[2]!.status, parts()[2]!.output]).toEqual(["done", "removed"]);
});
