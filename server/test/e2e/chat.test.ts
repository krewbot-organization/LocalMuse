import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ToolPart } from "../../src/protocol/models.ts";
import { REAL_TOKEN, startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

describe("chatting", () => {
  test("replies stream live to every connected device, and the engine never holds the real token", async () => {
    const second = await t.connect(t.baseUrl, readFileSync(t.app.hostTokenPath, "utf8"));
    t.fake.enqueue({ text: "Streaming works across devices, chunk by chunk." });
    const reply = await t.ask(t.mainChatId, "Hi");

    expect(textOf(reply)).toBe("Streaming works across devices, chunk by chunk.");
    const deltas = second.events.filter((e) => e.type === "part.delta" && e.messageId === reply.id);
    expect(deltas.length).toBeGreaterThan(3);
    expect(deltas.map((d) => (d.type === "part.delta" ? d.text : "")).join("")).toBe(textOf(reply));
    expect(t.fake.authHeaders.length).toBeGreaterThan(0);
    expect(t.fake.authHeaders.every((h) => h === `Bearer ${REAL_TOKEN}`)).toBe(true);
    second.close();
  }, 60_000);

  test("a device that opens a chat mid-reply gets the text so far, and the deltas after it continue it exactly", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Mid-reply" });
    const second = await t.connect(t.baseUrl, readFileSync(t.app.hostTokenPath, "utf8"));
    t.fake.enqueue({ text: "A reply long enough to be opened while it is still streaming in, piece by piece.", chunkDelayMs: 40 });
    await t.host.call("messages.send", { chatId: chat.id, text: "go" });
    await second.waitFor((e) => e.type === "part.delta" && e.chatId === chat.id && e.offset > 16);
    const { messages } = await second.call("messages.list", { chatId: chat.id });
    const seen = second.events.length; // the events that came before the list's answer
    const listed = messages.at(-1)!;
    expect(listed.status).toBe("streaming");
    await t.app.services.turns.idle(chat.id);

    let text = textOf(listed);
    for (const e of second.events.slice(seen)) {
      if (e.type !== "part.delta" || e.messageId !== listed.id) continue;
      expect(e.offset).toBe(text.length);
      text += e.text;
    }
    expect(text).toBe("A reply long enough to be opened while it is still streaming in, piece by piece.");
    second.close();
  }, 60_000);

  test("text after thinking shows once, even though Claude Code repeats each block as its own message", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Thinking" });
    t.fake.enqueue({ thinking: "Let me look first.", tools: [{ name: "Glob", input: { pattern: "*.md" } }] });
    t.fake.enqueue({ thinking: "Now I can answer.", text: "Here is what I found." });
    const reply = await t.ask(chat.id, "Look around");
    expect(reply.parts.filter((p) => p.type === "text").map((p) => (p.type === "text" ? p.text : ""))).toEqual(["Here is what I found."]);
  }, 60_000);

  test("a chat carries its last message as a one-line preview for chat lists", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Preview" });
    expect(chat.preview).toBeUndefined();
    t.fake.enqueue({ text: "**Done.** Your dentist\nmoved to Thursday." });
    await t.ask(chat.id, "Move the dentist");
    const { chats } = await t.host.call("chats.list", {});
    expect(chats.find((c) => c.id === chat.id)?.preview).toBe("Done. Your dentist moved to Thursday.");
  }, 60_000);

  test("the preview of a reply with text around its tool calls is where the reply ended up", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Preview parts" });
    t.fake.enqueue({ text: "Let me check your calendar.", tools: [{ name: "Glob", input: { pattern: "*.md" } }] });
    t.fake.enqueue({ text: "Moved it to Thursday at 10." });
    const reply = await t.ask(chat.id, "Move the dentist");
    expect(reply.parts.filter((p) => p.type === "text")).toHaveLength(2);
    const { chats } = await t.host.call("chats.list", {});
    expect(chats.find((c) => c.id === chat.id)?.preview).toBe("Moved it to Thursday at 10.");
  }, 60_000);

  test("a reply that is only a tool call's arguments written out is dropped; other text stays (seen with gpt-oss 20B)", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Echoed call" });
    const input = { pattern: "*.md" };
    t.fake.enqueue({ text: JSON.stringify(input), tools: [{ name: "Glob", input }] });
    t.fake.enqueue({ text: '{"pattern":"*.txt"}' });
    const reply = await t.ask(chat.id, "Find my notes");
    expect(reply.parts.filter((p) => p.type === "text").map((p) => (p as { text: string }).text)).toEqual(['{"pattern":"*.txt"}']);
  }, 60_000);

  test("the engine session is resumed: the second turn carries the first", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Resume" });
    t.fake.enqueue({ text: "First answer." }, { text: "Second answer." });
    await t.ask(chat.id, "Remember the word pineapple");
    await t.ask(chat.id, "What was the word?");
    const second = t.fake.mainRequests.at(-1)!;
    expect(JSON.stringify(second.body.messages)).toContain("pineapple");
    expect(JSON.stringify(second.body.messages)).toContain("First answer.");
  }, 60_000);

  test("the main chat's agent sees the side chats; the system prompt carries name and instructions", async () => {
    await t.host.call("chats.create", { title: "Trip to Lisbon" });
    await t.host.call("settings.setAssistantName", { name: "Ada" });
    await t.host.call("memory.set", { page: "soul", text: "# SOUL.md\n\nAlways answer in British English." });
    t.fake.enqueue({ text: "ok" });
    await t.ask(t.mainChatId, "What's going on?");
    const req = t.fake.mainRequests.at(-1)!;
    expect(req.lastUser).toContain('"Trip to Lisbon"');
    expect(req.lastUser).toContain("Current time:");
    const system = JSON.stringify(req.body.system);
    expect(system).toContain("You are Ada");
    expect(system).toContain("Always answer in British English.");
  }, 60_000);

  test("The user's time zone is the one the apps last sent, unless settings.json sets one", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Zones" });
    t.fake.enqueue({ text: "ok" });
    await t.ask(chat.id, "hi", { timeZone: "Asia/Tokyo" });
    expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("(Asia/Tokyo)");
    // A turn no message started (a schedule's, an approval's) uses the zone the apps last sent.
    const systemTurn = async () => {
      t.fake.enqueue({ text: "ok" });
      t.app.services.turns.sendSystem(chat.id, "a scheduled task", { hidden: true });
      await t.app.services.turns.idle(chat.id);
      return t.fake.mainRequests.at(-1)!.lastUser;
    };
    expect(await systemTurn()).toContain("(Asia/Tokyo)");
    t.app.services.settings.file.update((d) => void (d.timeZone = "Europe/Rome"));
    expect(await systemTurn()).toContain("(Europe/Rome)");
    t.app.services.settings.file.update((d) => void delete d.timeZone);
    // Not a time zone: settings.json is refused.
    const { checkSettings } = await import("../../src/settings/settings-file.ts");
    expect(checkSettings(JSON.stringify({ timeZone: "Mars/Olympus" }))).toEqual([expect.stringContaining("isn't a time zone")]);
  }, 60_000);

  test("messages sent while a turn runs are queued and answered together afterwards", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Queue" });
    t.fake.enqueue({ text: "A slow first answer that takes a while to stream out.", chunkDelayMs: 60 }, { text: "Second." });
    const first = await t.host.call("messages.send", { chatId: chat.id, text: "one" });
    await t.host.waitFor((e) => e.type === "chat.upserted" && e.chat.id === chat.id && e.chat.busy);
    await t.host.call("messages.send", { chatId: chat.id, text: "two" });
    await t.host.call("messages.send", { chatId: chat.id, text: "three" });
    await t.app.services.turns.idle(chat.id);
    const { messages } = await t.host.call("messages.list", { chatId: chat.id });
    expect(messages.map((m) => m.author)).toEqual(["user", "agent", "user", "user", "agent"]);
    expect(t.fake.mainRequests.at(-1)!.lastUser).toMatch(/two[\s\S]*three/);
    expect(first.message.id < messages[1]!.id).toBe(true);
  }, 60_000);

  test("a send retried with the same client ID returns the first message and runs no second turn", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Retry" });
    t.fake.enqueue({ text: "Once." });
    const first = await t.host.call("messages.send", { chatId: chat.id, text: "hello", clientMsgId: "app-1" });
    const again = await t.host.call("messages.send", { chatId: chat.id, text: "hello", clientMsgId: "app-1" });
    expect(again.message.id).toBe(first.message.id);
    await t.app.services.turns.idle(chat.id);
    const { messages } = await t.host.call("messages.list", { chatId: chat.id });
    // The app's own id comes back, so its outbox knows the message is in (it showed twice, 2026-12-01).
    expect(first.message.clientMsgId).toBe("app-1");
    expect(messages[0]!.clientMsgId).toBe("app-1");
    expect(messages.map((m) => m.author)).toEqual(["user", "agent"]);
    expect(t.fake.mainRequests.length).toBe(1);
    // The same ID in another chat is a different message.
    const other = await t.host.call("messages.send", { chatId: t.mainChatId, text: "hi", clientMsgId: "app-1" });
    expect(other.message.id).not.toBe(first.message.id);
    await t.app.services.turns.idle(t.mainChatId);
  }, 60_000);

  test("a running turn can be stopped", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Stop" });
    t.fake.enqueue({ text: "x".repeat(400), chunkDelayMs: 100 });
    await t.host.call("messages.send", { chatId: chat.id, text: "go" });
    await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chat.id);
    expect((await t.host.call("turn.cancel", { chatId: chat.id })).cancelled).toBe(true);
    await t.app.services.turns.idle(chat.id);
    const { messages } = await t.host.call("messages.list", { chatId: chat.id });
    expect(messages.at(-1)!.status).toBe("complete");
    expect(messages.at(-1)!.error).toBe("Stopped");
    expect(textOf(messages.at(-1)!).length).toBeLessThan(400);
    // The next turn tells the agent it was a stop, so a tool call it cut short isn't taken for a decline; once.
    t.fake.enqueue({ text: "ok" }, { text: "ok" });
    for (const text of ["again", "and again"]) {
      await t.host.call("messages.send", { chatId: chat.id, text });
      await t.app.services.turns.idle(chat.id);
    }
    const said = t.fake.mainRequests.slice(-2).map((r) => r.lastUser);
    expect(said[0]).toContain("Your previous reply was stopped (the user pressed Stop)");
    expect(said[1]).not.toContain("previous reply was stopped");
  }, 60_000);

  test("a call still open when the reply is stopped doesn't look finished; one whose result came does (Claude)", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Cut off" });
    t.fake.enqueue(
      { tools: [{ name: "Bash", input: { command: "echo ran" } }] },
      { tools: [{ name: "Bash", input: { command: 'python3 -c "import time; time.sleep(30)"' } }] },
    );
    await t.host.call("messages.send", { chatId: chat.id, text: "go" });
    const parts = async () => {
      const { messages } = await t.host.call("messages.list", { chatId: chat.id });
      return messages.at(-1)!.parts.filter((p): p is ToolPart => p.type === "tool");
    };
    await until(
      "the second call running",
      async () => {
        const p = await parts();
        return p.length === 2 && p[1]!.status === "running";
      },
      30_000,
    );
    expect((await t.host.call("turn.cancel", { chatId: chat.id })).cancelled).toBe(true);
    await t.app.services.turns.idle(chat.id);
    const [ran, open] = await parts();
    expect(ran!.status).toBe("done");
    expect(String(ran!.output)).toContain("ran");
    // Not finished: the engine's own word that it was stopped (no result at all: ReplyStream's, unit-tested).
    expect(open!.status).toBe("error");
    expect(String(open!.output ?? "")).not.toBe("");
  }, 60_000);

  test("an attachment that can't be read ends the reply with an error, not typing dots", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Lost attachment" });
    const a = await t.app.services.attachments.save(new Blob(["jpeg bytes"]), "photo.jpeg", "image/jpeg");
    rmSync(t.app.services.attachments.filePath(a.id));
    await t.host.call("messages.send", { chatId: chat.id, text: "look", attachmentIds: [a.id] });
    await t.app.services.turns.idle(chat.id);
    const reply = (await t.host.call("messages.list", { chatId: chat.id })).messages.at(-1)!;
    expect(reply.author).toBe("agent");
    expect(reply.status).toBe("error");
    expect(reply.error).toContain("an attachment couldn't be read");
  }, 60_000);

  test("deleting a chat withdraws its cards and its workers' cards: no reminders, nothing left to approve", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Delete with cards" });
    const worker = t.app.services.chats.createWorker(chat.id, "Push");
    const approvals = t.app.services.approvals;
    const own = approvals.queue(chat.id, "Bash", JSON.stringify({ command: "rm -rf build" }), "Delete the build folder");
    const workers = approvals.queue(worker.id, "Bash", JSON.stringify({ command: "git push" }), "Push the code");
    await t.host.call("chats.delete", { chatId: chat.id });
    const cards = (await t.host.call("approvals.list", {})).approvals.filter((a) => a.id === own.id || a.id === workers.id);
    expect(cards.map((a) => [a.status, a.expiredReason])).toEqual([
      ["expired", "its chat was deleted"],
      ["expired", "its chat was deleted"],
    ]);
    await expect(t.host.call("approvals.decide", { id: own.id, decision: "approve" })).rejects.toThrow("already expired");
  }, 60_000);

  test("a bot check that closed unsolved is told in the chat the user sees; a deleted chat's, nowhere", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Bot check" });
    const worker = t.app.services.chats.createWorker(chat.id, "Tickets");
    const expired = (chatId: string) =>
      (t.app.services.browsers as unknown as { o: { onChallengeExpired(b: object): void } }).o.onChallengeExpired({
        id: "b9",
        chatId,
        url: "https://tickets.example/",
      });
    t.fake.enqueue({ text: "The check wasn't solved." });
    expired(worker.id);
    await t.app.services.turns.idle(chat.id);
    expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("Nobody solved the bot check in browser b9");
    await t.host.call("chats.delete", { chatId: chat.id });
    expect(() => expired(chat.id)).not.toThrow();
    expect(() => expired(worker.id)).not.toThrow();
  }, 60_000);

  test("an approval's minutes start when the agent's turn picks up its go-ahead, not at the tap", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Go-ahead" });
    const a = t.app.services.approvals.queue(chat.id, "Bash", JSON.stringify({ command: "make deploy" }), "Deploy");
    const grantFrom = () =>
      (t.app.services.db.query("SELECT grant_from FROM approvals WHERE id = ?").get(a.id) as { grant_from: number | null }).grant_from;
    t.fake.enqueue({ text: "x".repeat(300), chunkDelayMs: 50 }, { text: "Deploying." });
    await t.host.call("messages.send", { chatId: chat.id, text: "a long answer first" });
    await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chat.id);
    await t.host.call("approvals.decide", { id: a.id, decision: "approve" });
    expect(grantFrom()).toBeNull(); // the go-ahead waits behind the running reply
    const tapped = Date.now();
    await t.app.services.turns.idle(chat.id);
    expect(grantFrom()).toBeGreaterThanOrEqual(tapped);
  }, 60_000);

  test("Stop ends only the running reply: a message sent while it ran still gets its answer", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Stop keeps the queue" });
    t.fake.enqueue({ text: "x".repeat(400), chunkDelayMs: 100 }, { text: "Answering the follow-up." });
    await t.host.call("messages.send", { chatId: chat.id, text: "go" });
    await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chat.id);
    await t.host.call("messages.send", { chatId: chat.id, text: "and also this" });
    expect((await t.host.call("turn.cancel", { chatId: chat.id })).cancelled).toBe(true);
    await t.app.services.turns.idle(chat.id);
    const replies = (await t.host.call("messages.list", { chatId: chat.id })).messages.filter((m) => m.author === "agent");
    expect(replies.map((m) => m.error ?? textOf(m))).toEqual(["Stopped", "Answering the follow-up."]);
    expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("and also this");
  }, 60_000);

  test("turning full access off stops running turns and what the engine started (decisions of 2026-11-15)", async () => {
    await t.host.call("settings.setFullAccess", { enabled: true });
    const { chat } = await t.host.call("chats.create", { title: "Full access" });
    // A command that leaves a job in the background and keeps the turn busy meanwhile.
    t.fake.enqueue(
      {
        tools: [
          { name: "Bash", input: { command: 'python3 -c "import time; time.sleep(4123)" & python3 -c "import time; time.sleep(60)"' } },
        ],
      },
      { text: "done" },
    );
    await t.host.call("messages.send", { chatId: chat.id, text: "go" });
    const job = async () =>
      Bun.spawnSync(["ps", "-axo", "pid=,command="], { stdout: "pipe" })
        .stdout.toString()
        .split("\n")
        .filter((l) => /^\s*\d+\s+\S*ython3? -c import time; time\.sleep\(4123\)/.test(l));
    for (let i = 0; i < 300 && !(await job()).length; i++) await Bun.sleep(100);
    expect((await job()).length).toBe(1);
    await t.host.call("settings.setFullAccess", { enabled: false });
    await t.app.services.turns.idle(chat.id);
    const { messages } = await t.host.call("messages.list", { chatId: chat.id });
    expect(messages.at(-1)!.error).toBe("Stopped: full access was turned off");
    for (let i = 0; i < 50 && (await job()).length; i++) await Bun.sleep(100);
    expect(await job()).toEqual([]);
  }, 90_000);

  test("a command the browser-harness gate held (it fails, saying so) waits for its approval, with the card", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Held click" });
    const held = "KrewBot: This needs the user's approval and is queued as #7. Don't wait and don't retry.";
    t.fake.enqueue({ tools: [{ name: "Bash", input: { command: `echo "${held}" >&2; exit 1` } }] }, { text: "Waiting on #7." });
    const reply = await t.ask(chat.id, "send it");
    const row = reply.parts.find((p) => p.type === "tool");
    expect(row).toMatchObject({ status: "awaiting_approval", approvalId: 7 });
  }, 60_000);

  test("a tool call that changes something outside the chat is marked so the chat keeps it in view; a read isn't", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Changes" });
    t.fake.enqueue(
      {
        tools: [
          { name: "mcp__krewbot__attachments_list", input: {} },
          { name: "mcp__krewbot__track", input: { title: "Call the dentist" } },
          { name: "mcp__krewbot__browser_close", input: { browser: "none" } },
          { name: "Bash", input: { command: "true" } },
        ],
      },
      { text: "Added." },
    );
    const reply = await t.ask(chat.id, "remind me to call the dentist");
    const rows = reply.parts.filter((p) => p.type === "tool");
    expect(rows.map((p) => [p.rawName, p.changes])).toEqual([
      ["mcp__krewbot__attachments_list", undefined],
      ["mcp__krewbot__track", true],
      ["mcp__krewbot__browser_close", undefined],
      ["Bash", undefined],
    ]);
    // What it changed is in its line: the title it added, in words while it ran and once done.
    expect(rows[1]!.summary).toBe("Call the dentist");
    expect([rows[1]!.doing, rows[1]!.did]).toEqual(["Adding to To-do: Call the dentist", "Added to To-do: Call the dentist"]);
    // When each step started and ended: how long the reply's steps took.
    for (const r of rows) expect(r.endedAt! >= r.startedAt!).toBe(true);
  }, 60_000);

  test("a rejected token is reported as needing replacement", async () => {
    t.fake.rejectAuth = true;
    const { chat } = await t.host.call("chats.create", { title: "Bad token" });
    const reply = await t.ask(chat.id, "hello");
    expect(reply.status).toBe("error");
    expect((await t.host.call("server.info", {})).model.status).toBe("needs_replacing");
    await t.host.waitFor((e) => e.type === "server.updated" && e.info.model.status === "needs_replacing");
    t.fake.rejectAuth = false;
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    t.fake.enqueue({ text: "Back." });
    expect(textOf(await t.ask(chat.id, "again"))).toBe("Back.");
    expect((await t.host.call("server.info", {})).model.status).toBe("ok");
  }, 60_000);
});

describe("chats, unread and search", () => {
  test("side chats can be created, renamed, archived and deleted; the main chat is permanent", async () => {
    const { chat } = await t.host.call("chats.create", {});
    expect(chat.title).toBe("New chat");
    expect((await t.host.call("chats.rename", { chatId: chat.id, title: "Renamed" })).chat.title).toBe("Renamed");
    await t.host.call("chats.archive", { chatId: chat.id, archived: true });
    expect((await t.host.call("chats.list", {})).chats.some((c) => c.id === chat.id)).toBe(false);
    expect((await t.host.call("chats.list", { includeArchived: true })).chats.some((c) => c.id === chat.id)).toBe(true);
    await t.host.call("chats.delete", { chatId: chat.id });
    expect((await t.host.call("chats.list", { includeArchived: true })).chats.some((c) => c.id === chat.id)).toBe(false);
    await expect(t.host.call("chats.delete", { chatId: t.mainChatId })).rejects.toThrow("can't be deleted");
    await expect(t.host.call("chats.archive", { chatId: t.mainChatId, archived: true })).rejects.toThrow();
  });

  test("unread counts are shared: reading on one device clears it everywhere", async () => {
    const other = await t.connect(t.baseUrl, readFileSync(t.app.hostTokenPath, "utf8"));
    const { chat } = await t.host.call("chats.create", { title: "Unread" });
    t.fake.enqueue({ text: "One." });
    await t.ask(chat.id, "hi");
    expect((await other.call("chats.list", {})).chats.find((c) => c.id === chat.id)!.unreadCount).toBe(1);
    await t.host.call("chats.markRead", { chatId: chat.id });
    await other.waitFor((e) => e.type === "chat.upserted" && e.chat.id === chat.id && e.chat.unreadCount === 0);
    other.close();
  }, 60_000);

  test("read receipts stop at the displayed reply and cannot move backwards or cross chats", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Boundary" });
    const chats = t.app.services.chats;
    const add = (id: string) => chats.addMessage(id, "agent", [{ type: "text", text: "reply" }]).id;
    const first = add(chat.id),
      second = add(chat.id);
    const read = async (through: string) => (await t.host.call("chats.markRead", { chatId: chat.id, through })).chat.unreadCount;
    expect(await read(add(t.mainChatId))).toBe(2);
    expect(await read(first)).toBe(1);
    expect(await read(second)).toBe(0);
    expect(await read(first)).toBe(0);
    const stream = chats.addMessage(chat.id, "agent", [], "streaming");
    expect(await read(stream.id)).toBe(0);
    expect(await read(add(chat.id))).toBe(1);
  });

  test("full-text search finds messages across chats", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Quarterly planning" });
    t.fake.enqueue({ text: "Noted the budget for the zeppelin project." });
    await t.ask(chat.id, "Budget for the zeppelin project is 40k");
    const { hits } = await t.host.call("search.query", { q: "zeppel" });
    const chatHits = hits.filter((h) => h.kind === "chat");
    expect(chatHits.length).toBe(2);
    expect(chatHits.every((h) => h.chatTitle === "Quarterly planning")).toBe(true);
    expect(chatHits[0]!.snippet).toContain("[zeppelin]");
  }, 60_000);

  test("invalid params are rejected by schema validation", async () => {
    await expect(t.host.call("chats.rename", { chatId: t.mainChatId, title: "" })).rejects.toThrow("Invalid params");
    await expect(t.host.call("messages.list", { chatId: "nope" })).rejects.toThrow("Chat not found");
  });
});

describe("reconnect catch-up", () => {
  test("a device that was offline catches up with sync.since", async () => {
    const phone = await t.connect(t.baseUrl, readFileSync(t.app.hostTokenPath, "utf8"));
    await phone.sync();
    const seenSeq = phone.lastSeq;
    phone.close();

    const { chat } = await t.host.call("chats.create", { title: "While offline" });
    t.fake.enqueue({ text: "Missed this." });
    await t.ask(chat.id, "hello");

    const back = await t.connect(t.baseUrl, readFileSync(t.app.hostTokenPath, "utf8"));
    back.lastSeq = seenSeq;
    expect((await back.sync()).resync).toBe(false);
    const msgs = back.events.flatMap((e) => (e.type === "message.upserted" && e.message.chatId === chat.id ? [e.message] : []));
    expect(msgs.some((m) => m.author === "agent" && textOf(m) === "Missed this." && m.status === "complete")).toBe(true);
    // The reply streamed as several versions live; catching up gets only its final one.
    const reply = msgs.find((m) => m.author === "agent")!;
    const live = t.host.events.filter((e) => e.type === "message.upserted" && e.message.id === reply.id);
    expect(live.some((e) => e.type === "message.upserted" && e.message.status === "streaming")).toBe(true);
    expect(msgs.filter((m) => m.id === reply.id).map((m) => m.status)).toEqual(["complete"]);
    expect((await back.call("sync.since", { seq: back.lastSeq + 1000 })).resync).toBe(true);
    back.close();
  }, 60_000);
});

describe("an engine that can't start", () => {
  test("the reply is an error that says why, not an empty message", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bad-claude-"));
    const bin = join(dir, "claude");
    writeFileSync(bin, "#!/bin/sh\necho 'error while loading shared libraries: libfoo.so' >&2\nexit 127\n");
    chmodSync(bin, 0o755);
    const s = await startTestServer({ claudeExecutable: bin, sandbox: false });
    try {
      const reply = await s.ask(s.mainChatId, "hello");
      expect(reply.status).toBe("error");
      expect(reply.error).toContain("libfoo.so");
    } finally {
      await s.stop();
    }
  }, 60_000);
});
