// A reply's tool rows when it ends (turns/turn-runner.ts ReplyStream): a call whose result never came (the stop landed
// as it started) doesn't look finished; one whose result came keeps it; a card waiting on the user stays waiting.
import { afterAll, expect, test } from "bun:test";
import { closeSync, mkdtempSync, openSync, readSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import type { ToolPart } from "../../src/protocol/models.ts";
import { CUT_OFF, ENGINE_REJECTED } from "../../src/turns/tool-display.ts";
import { buildSeed } from "../../src/turns/seed.ts";
import { ReplyStream } from "../../src/turns/turn-runner.ts";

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

  // Its result coming after all puts it right, a card it queued included.
  stream.toolFinished("open", true, "removed");
  expect([parts()[2]!.status, parts()[2]!.output]).toEqual(["done", "removed"]);
});

test("a cut-off call's late card is waited on; one denied since stays denied; a new session reads it may not have run", () => {
  const events = new EventHub(db);
  const chats = new ChatStore(db, events);
  const chat = chats.mainChatId();
  const reply = chats.addMessage(chat, "agent", [], "streaming");
  const stream = new ReplyStream(reply, chats, events, { title: () => undefined, changes: () => false });
  stream.toolStarted("card", "krewbot_send", { to: "a" });
  stream.toolStarted("denied", "Bash", { command: "rm x" });
  stream.finish("complete");
  stream.toolStatus("denied", "Bash", "denied");
  stream.toolFinished("card", true, "This needs the user's approval and is queued as #9.");
  stream.toolFinished("denied", false, "failed");
  const [card, denied] = chats.getMessage(reply.id)!.parts.filter((p): p is ToolPart => p.type === "tool");
  expect([card!.status, card!.approvalId]).toEqual(["awaiting_approval", 9]);
  expect(denied!.status).toBe("denied");
});

test("the engine's word that the stop interrupted a call says stopped, before the reply ends or after; a refusal and real results stay theirs", () => {
  const events = new EventHub(db);
  const chats = new ChatStore(db, events);
  const reply = chats.addMessage(chats.mainChatId(), "agent", [], "streaming");
  const stream = new ReplyStream(reply, chats, events, { title: () => undefined, changes: () => false });
  stream.toolStarted("interrupted", "Bash", { command: "rm a" });
  stream.toolFinished("interrupted", false, ENGINE_REJECTED); // the stop's interrupt while it ran, before the reply ends
  stream.toolStarted("stopped", "Bash", { command: "rm b" });
  stream.toolStarted("said", "Bash", { command: "rm c" });
  stream.toolStarted("ran", "Bash", { command: "rm d" });
  stream.finish("complete");
  stream.toolFinished("stopped", false, ENGINE_REJECTED);
  const words = ENGINE_REJECTED.replace(/STOP what.*$/, "To tell you how to proceed, the user said:\nnot that one");
  stream.toolFinished("said", false, words);
  stream.toolFinished("ran", false, "rm: d: No such file");
  const rows = chats.getMessage(reply.id)!.parts.filter((p): p is ToolPart => p.type === "tool");
  expect(rows.map((p) => [p.status, p.output])).toEqual([
    ["error", CUT_OFF],
    ["error", CUT_OFF],
    ["error", words],
    ["error", "rm: d: No such file"],
  ]);
});

test("a new session's catch-up says a cut-off call may not have run", () => {
  const events = new EventHub(db);
  const chats = new ChatStore(db, events);
  const { id } = chats.create("Seed");
  chats.addMessage(id, "user", [{ type: "text", text: "clean up" }]);
  const reply = chats.addMessage(id, "agent", [], "streaming");
  const stream = new ReplyStream(reply, chats, events, { title: () => undefined, changes: () => false });
  stream.toolStarted("open", "Bash", { command: "rm -rf build" });
  stream.finish("complete");
  chats.addMessage(id, "user", [{ type: "text", text: "and now?" }]);
  expect(buildSeed(chats, id, "opencode", chats.lastMessageId(id)!, "UTC") ?? "").toContain("(stopped, may not have run)");
});

test("the installed engine still sends that rejection word for word (a new wording fails here, not in the chat)", () => {
  // The engine for this platform, as the SDK runs it: its native build carries the text.
  const pkg = `@anthropic-ai/claude-agent-sdk-${process.platform}-${process.arch}/package.json`;
  const file = join(dirname(createRequire(import.meta.url).resolve(pkg)), "claude");
  const needle = Buffer.from(ENGINE_REJECTED);
  const chunk = Buffer.alloc(8 << 20);
  const fd = openSync(file, "r");
  let found = false;
  try {
    // In pieces (the file is hundreds of MB), each overlapping the last by the text's length.
    for (let at = 0, n = 0; !found; at += n - needle.length) {
      n = readSync(fd, chunk, 0, chunk.length, at);
      found = chunk.subarray(0, n).includes(needle);
      if (n < chunk.length) break;
    }
  } finally {
    closeSync(fd);
  }
  expect(found).toBe(true);
});
