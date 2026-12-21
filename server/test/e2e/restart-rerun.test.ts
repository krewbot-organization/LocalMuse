import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSeed } from "../../src/turns/seed.ts";
import { kvSet } from "../../src/db/database.ts";
import { MOVED_KEY } from "../../src/migration/migration.ts";
import { RESTARTED_NOTE } from "../../src/chats/chat-store.ts";
import type { Message } from "../../src/protocol/models.ts";
import type { TurnRequest } from "../../src/runtime/types.ts";
import { RESTARTED_TOLD_MS, RESUME_WITHIN_MS } from "../../src/turns/turn-runner.ts";
import { REAL_TOKEN, startTestServer, textOf, wordsOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

test("restart retires interactive workers and their requests without replaying or deleting their history", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-rerun-")));
  try {
    let saved: { active: string; queued: string; question: string; approval: number; grant: number };
    const first = await startTestServer({ onMac: false, home });
    try {
      await first.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
      const { chats, approvals } = first.app.services;
      const active = chats.createWorker(first.mainChatId, "Count");
      const queued = chats.createWorker(first.mainChatId, "Later", { waiting: true });
      chats.addMessage(queued.id, "system", [{ type: "text", text: "Count later." }]);
      const question = chats.addMessage(active.id, "system", [{ type: "card", card: "site_login" }]);
      const approval = approvals.queue(active.id, "example", "example", "Continue counting");
      // Crash between recording an answer and starting its turn.
      const grant = approvals.queue(active.id, "example", "next", "Next step");
      first.app.services.db.run("UPDATE approvals SET status = 'approved', decided_at = ? WHERE id = ?", [Date.now(), grant.id]);
      expect(approvals.hasApproved(active.id, "next")).toBe(true);
      expect(approvals.hasApproved(first.mainChatId, "next")).toBe(false);
      saved = { grant: grant.id, active: active.id, queued: queued.id, question: question.id, approval: approval.id };
    } finally {
      await first.stop();
    }
    const file = join(first.dirs.dataDir, "settings.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), alpha: { friends: true } }, null, 2));
    const t = await startTestServer({ onMac: false, home });
    try {
      const { chats, approvals } = t.app.services;
      expect(chats.worker(saved.active).state).toBe("stopped");
      expect(chats.worker(saved.queued).state).toBe("stopped");
      expect(chats.briefOf(saved.queued)).toBe("Count later.");
      expect(chats.waitingWorkers()).toHaveLength(0);
      expect(chats.getMessage(saved.question).parts[0]).toMatchObject({ done: true });
      await expect(t.host.call("cards.decline", { messageId: saved.question })).rejects.toThrow();
      expect(approvals.get(saved.approval)).toMatchObject({ status: "expired", chatId: saved.active });
      expect(approvals.get(saved.grant)).toMatchObject({ status: "expired", chatId: saved.active });
      expect(approvals.hasApproved(saved.active, "next")).toBe(false);
      expect(approvals.takeAgentNotes(t.mainChatId)).toEqual([]);
      await t.app.services.turns.idle(t.mainChatId);
      expect(t.fake.mainRequests).toHaveLength(0);
      expect(t.fake.workerRequests).toHaveLength(0);
    } finally {
      await t.stop();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("what the chats' agents were still to answer runs after a restart, once; what was answered or dropped doesn't", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-resume-")));
  try {
    const first = await startTestServer({ onMac: false, home });
    let chatId: string;
    try {
      await first.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
      const chats = first.app.services.chats;
      // As the queue held them when the server stopped (a reply was running): answered ones, then two waiting.
      chatId = (await first.host.call("chats.create", { title: "Queued" })).chat.id;
      chats.addMessage(chatId, "user", [{ type: "text", text: "answered already" }]);
      chats.addMessage(chatId, "agent", [{ type: "text", text: "Done." }], "streaming"); // interrupted: an error they saw
      chats.addMessage(chatId, "user", [{ type: "text", text: "and then this follow-up" }]);
      chats.addMessage(chatId, "system", [{ type: "text", text: "Used shop.example cookies from Chrome." }]); // a note, not for the agent
      chats.addHiddenMessage(chatId, "system", [{ type: "text", text: "#7 approved, do it now" }]);
      // Started fresh after a message: that one was dropped.
      const fresh = (await first.host.call("chats.create", { title: "Fresh" })).chat.id;
      chats.addMessage(fresh, "user", [{ type: "text", text: "dropped by start fresh" }]);
      chats.startFresh(fresh);
    } finally {
      await first.stop();
    }
    const t = await startTestServer({ onMac: false, home });
    try {
      await until("the resumed turn", () => t.fake.mainRequests.some((r) => r.lastUser.includes("and then this follow-up")), 15_000);
      await t.app.services.turns.idle(chatId);
      // What each turn was asked (the earlier conversation it's seeded with comes before the context).
      const asked = t.fake.mainRequests.map((r) => wordsOf(r)).join("\n");
      expect(asked).toContain("#7 approved, do it now");
      expect(asked).not.toContain("answered already");
      expect(asked).not.toContain("dropped by start fresh");
      expect(asked).not.toContain("Used shop.example cookies");
      const replies = (await t.host.call("messages.list", { chatId })).messages.filter((m) => m.author === "agent");
      expect(replies.map((m) => m.status)).toEqual(["error", "complete"]);
    } finally {
      await t.stop();
    }
    // Answered now: another restart runs nothing again.
    const again = await startTestServer({ onMac: false, home });
    try {
      await Bun.sleep(1_000);
      expect(again.fake.mainRequests.some((r) => r.lastUser.includes("follow-up"))).toBe(false);
    } finally {
      await again.stop();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 90_000);

test("resuming: a stale message of the person's, or any with guests here, is answered by asking to send it again", async () => {
  const t = await startTestServer({ onMac: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { chats, db, turns } = t.app.services;
    const aged = (id: string) =>
      db.query("UPDATE messages SET created_at = ? WHERE id = ?").run(Date.now() - RESUME_WITHIN_MS - 60_000, id);
    // Old: the person's message gets a reply saying so; a hidden note as old just goes; a recent one still runs.
    const stale = (await t.host.call("chats.create", { title: "Stale" })).chat.id;
    aged(chats.addMessage(stale, "user", [{ type: "text", text: "an old question" }]).id);
    aged(chats.addHiddenMessage(stale, "system", [{ type: "text", text: "#3 approved weeks ago, do it now" }]).id);
    chats.addHiddenMessage(stale, "system", [{ type: "text", text: 'The worker "Prices" finished.' }]);
    // Guests here, and a message from before senders were kept: whose it was isn't known, so it doesn't run on anyone's
    // Mac; KrewBot's own notes do.
    const recent = (await t.host.call("chats.create", { title: "Recent" })).chat.id;
    chats.addMessage(recent, "user", [{ type: "text", text: "a guest's follow-up" }]);
    chats.addHiddenMessage(recent, "system", [{ type: "text", text: "#4 approved, do it now" }]);
    // Days old: left as it is, nothing posted (an old chat suddenly answered with an error would look broken).
    const ancient = (await t.host.call("chats.create", { title: "Ancient" })).chat.id;
    const long = chats.addMessage(ancient, "user", [{ type: "text", text: "a question from last month" }]);
    db.query("UPDATE messages SET created_at = ? WHERE id = ?").run(Date.now() - RESTARTED_TOLD_MS - 60_000, long.id);
    // A second restart before a note resumed past the ask-again reply ran: the note still runs.
    const again = (await t.host.call("chats.create", { title: "Again" })).chat.id;
    aged(chats.addMessage(again, "user", [{ type: "text", text: "asked before the first restart" }]).id);
    chats.addHiddenMessage(again, "system", [{ type: "text", text: 'The worker "Flights" finished.' }]);
    const asked1 = chats.addMessage(again, "agent", [], "streaming");
    chats.updateMessage({ ...asked1, status: "error", error: RESTARTED_NOTE });
    (turns as unknown as { env: { guests: () => string[] } }).env.guests = () => ["guest-account"];
    await turns.resumeQueued();
    expect((await t.host.call("messages.list", { chatId: ancient })).messages.map((m) => m.author)).toEqual(["user"]);
    const againReplies = (await t.host.call("messages.list", { chatId: again })).messages.filter((m) => m.author === "agent");
    expect(againReplies.map((m) => m.error ?? "")).toEqual([RESTARTED_NOTE, ""]); // no second ask-again
    const asked = t.fake.mainRequests.map((r) => wordsOf(r)).join("\n");
    expect(asked).toContain('The worker "Prices" finished.');
    expect(asked).toContain("#4 approved, do it now");
    expect(asked).toContain('The worker "Flights" finished.');
    for (const gone of ["an old question", "weeks ago", "a guest's follow-up", "last month", "before the first restart"])
      expect(asked).not.toContain(gone);
    for (const chatId of [stale, recent]) {
      const replies = (await t.host.call("messages.list", { chatId })).messages.filter((m) => m.author === "agent");
      // The ask-again reply first: the note's reply doesn't silently stand for the person's message.
      expect(replies.map((m) => m.error ?? "")).toEqual([RESTARTED_NOTE, ""]);
      expect(chats.askerOf(chatId)).toBe("");
    }
  } finally {
    await t.stop();
  }
}, 60_000);

test("resuming: a stale message of the person's next to a fresh one goes with it, in one turn", async () => {
  const t = await startTestServer({ onMac: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { chats, db, turns } = t.app.services;
    const chatId = (await t.host.call("chats.create", { title: "Both" })).chat.id;
    const first = chats.addMessage(chatId, "user", [{ type: "text", text: "first, two hours ago" }]);
    db.query("UPDATE messages SET created_at = ? WHERE id = ?").run(Date.now() - 2 * RESUME_WITHIN_MS, first.id);
    chats.addMessage(chatId, "user", [{ type: "text", text: "and now this" }]);
    await turns.resumeQueued();
    // No ask-again (a later restart would take it for an answer to the fresh one too): one turn answers both.
    const asked = wordsOf(t.fake.mainRequests.at(-1)!);
    expect(asked).toContain("first, two hours ago");
    expect(asked).toContain("and now this");
    // The old one reads as old ("tonight" was then); the fresh one as now.
    expect(asked.match(/\(sent .*, before a restart\)\nfirst, two hours ago/)).not.toBeNull();
    expect(asked.match(/before a restart/g)).toHaveLength(1);
    const replies = (await t.host.call("messages.list", { chatId })).messages.filter((m) => m.author === "agent");
    expect(replies.map((m) => m.error ?? "")).toEqual([""]);
  } finally {
    await t.stop();
  }
}, 60_000);

test("resuming with guests here: each message runs as its sender, one sender per turn; one that can't is asked again", async () => {
  const t = await startTestServer({ onMac: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { chats, db, turns } = t.app.services;
    // Sent live, a message keeps its sender (the host's device: the owner's).
    const { chat } = await t.host.call("chats.create", { title: "Live" });
    t.fake.enqueue({ text: "ok" });
    const live = await t.host.call("messages.send", { chatId: chat.id, text: "hello" });
    await turns.idle(chat.id);
    expect(db.query("SELECT sender FROM messages WHERE id = ?").get(live.message.id)).toEqual({ sender: "" });

    const chatId = (await t.host.call("chats.create", { title: "Shared" })).chat.id;
    chats.addMessage(chatId, "user", [{ type: "text", text: "the guest asks" }], "complete", undefined, "guest-account");
    chats.addMessage(chatId, "user", [{ type: "text", text: "the owner asks" }], "complete", undefined, "");
    const gone = (await t.host.call("chats.create", { title: "Gone" })).chat.id;
    chats.addMessage(gone, "user", [{ type: "text", text: "a removed guest asks" }], "complete", undefined, "removed-account");
    // From before senders were kept, next to one that resumes: it can't run (whose was it?), so it's asked again.
    const mixed = (await t.host.call("chats.create", { title: "Mixed" })).chat.id;
    chats.addMessage(mixed, "user", [{ type: "text", text: "whose was this" }]);
    chats.addMessage(mixed, "user", [{ type: "text", text: "the owner again" }], "complete", undefined, "");
    (turns as unknown as { env: { guests: () => string[] } }).env.guests = () => ["guest-account"];
    const askers: string[] = [];
    const setAsker = chats.setAsker.bind(chats);
    chats.setAsker = (id, asker) => (id === chatId && askers.push(asker), setAsker(id, asker));
    t.fake.mainRequests.length = 0;
    await turns.resumeQueued();
    await turns.idle(chatId);
    const asked = t.fake.mainRequests.map((r) => wordsOf(r));
    expect(asked.filter((a) => a.includes("asks"))).toEqual(["the guest asks", "the owner asks"]);
    expect(askers).toEqual(["guest-account", ""]);
    expect(asked).toContain("the owner again");
    expect(asked.join("\n")).not.toContain("whose was this");
    const errors = async (id: string) =>
      (await t.host.call("messages.list", { chatId: id })).messages.filter((m) => m.author === "agent").map((m) => m.error ?? "");
    expect(await errors(gone)).toEqual([RESTARTED_NOTE]);
    expect(await errors(mixed)).toEqual([RESTARTED_NOTE, ""]);
  } finally {
    await t.stop();
  }
}, 60_000);

test("queued live behind a running turn, each person's messages run as their own turn, on their own Mac", async () => {
  const t = await startTestServer({ onMac: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { chats, turns } = t.app.services;
    const chatId = (await t.host.call("chats.create", { title: "Shared live" })).chat.id;
    const askers: string[] = [];
    const owner: boolean[] = [];
    const setAsker = chats.setAsker.bind(chats);
    chats.setAsker = (id, asker) => (id === chatId && askers.push(asker), setAsker(id, asker));
    t.fake.enqueue({ text: "x".repeat(200), chunkDelayMs: 50 });
    for (let n = 0; n < 4; n++) t.fake.enqueue(() => (owner.push(turns.ownerTurn(chatId)), { text: "ok" }));
    turns.send(chatId, "first");
    await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chatId);
    for (const [text, asker] of [
      ["owner 1", ""],
      ["guest 1", "guest-account"],
      ["owner 2", ""],
      ["guest 2", "guest-account"],
    ] as const)
      turns.send(chatId, text, { asker });
    await turns.idle(chatId);
    const asked = t.fake.mainRequests.map((r) => wordsOf(r));
    expect(asked.slice(-4)).toEqual(["owner 1", "guest 1", "owner 2", "guest 2"]);
    expect(askers).toEqual(["", "", "guest-account", "", "guest-account"]);
    // friend_ask is the owner's alone: a guest's turn isn't the owner's.
    expect(owner).toEqual([true, false, true, false]);
  } finally {
    await t.stop();
  }
}, 60_000);

test("a worker's result wakes the agent as its person's; several people's are answered apart; kept for a restart until answered", async () => {
  const t = await startTestServer({ onMac: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { chats, turns } = t.app.services;
    const env = (turns as unknown as { env: { guests: () => string[] } }).env;
    env.guests = () => ["guest-account"];
    const chatId = (await t.host.call("chats.create", { title: "Woken" })).chat.id;
    type Host = { started(w: object): { end(status: string, summary: string): void }; woke(results: object[]): void };
    const host = (turns as unknown as { workerHost(chatId: string, engine: string): Host }).workerHost(chatId, "claude");
    const start = (asker: string, title: string) => {
      chats.setAsker(chatId, asker);
      return host.started({ taskId: title, title, brief: "b" });
    };
    const unanswered = (title: string) =>
      chats.unansweredMessages(chatId).filter(({ message }) => JSON.stringify(message.parts).includes(`The worker \\"${title}\\"`)).length;
    const askers: string[] = [];
    const setAsker = chats.setAsker.bind(chats);
    chats.setAsker = (id, asker) => (id === chatId && askers.push(asker), setAsker(id, asker));
    // A guest's worker ends while the owner's turn runs; the engine wakes after it: the wake is the guest's, and the
    // result is kept (a restart before it's answered resumes it).
    const guests = start("guest-account", "Guest's");
    t.fake.enqueue({ text: "x".repeat(200), chunkDelayMs: 50 });
    turns.send(chatId, "first");
    await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chatId);
    guests.end("completed", "done");
    await turns.idle(chatId);
    expect(unanswered("Guest's")).toBe(1);
    askers.length = 0;
    host.woke([{ taskId: "Guest's", person: "guest-account" }]);
    await turns.idle(chatId);
    expect(askers).toEqual(["guest-account"]);
    // Two people's end together: the engine's reply is stopped, and each one's result is answered in a turn of theirs.
    start("guest-account", "Another guest's").end("completed", "done");
    start("", "Owner's").end("completed", "done");
    askers.length = 0;
    const asked = t.fake.mainRequests.length;
    host.woke([
      { taskId: "Another guest's", person: "guest-account" },
      { taskId: "Owner's", person: "" },
    ]);
    await turns.idle(chatId);
    expect(askers).toEqual(["guest-account", ""]);
    const notes = t.fake.mainRequests.slice(asked).map((r) => r.lastUser);
    expect(notes[0]).toContain('The worker "Another guest\'s" finished');
    expect(notes[0]).not.toContain('The worker "Owner\'s"');
    expect(notes[1]).toContain('The worker "Owner\'s" finished');
    // A reply after them answers them.
    t.fake.enqueue({ text: "Both done." });
    await t.ask(chatId, "and?");
    expect(unanswered("Owner's") + unanswered("Guest's")).toBe(0);
    // A removed guest's worker's wake runs nothing as them.
    start("guest-account", "Gone").end("completed", "done");
    env.guests = () => [];
    askers.length = 0;
    host.woke([{ taskId: "Gone", person: "guest-account" }]);
    await turns.idle(chatId);
    expect(askers).toEqual([]);
  } finally {
    await t.stop();
  }
}, 60_000);

test("a removed guest's queued messages are dropped; a note or wake that's no one's, queued with them, still runs", async () => {
  const t = await startTestServer({ onMac: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { turns } = t.app.services;
    const env = (turns as unknown as { env: { guests: () => string[] } }).env;
    const chatId = (await t.host.call("chats.create", { title: "Shared" })).chat.id;
    const host = (turns as unknown as { workerHost(chatId: string, engine: string): { woke(taskIds: string[]): void } }).workerHost(
      chatId,
      "claude",
    );
    type Runner = { runWake(chatId: string, signal: AbortSignal, stop: () => void, gone?: boolean): Promise<void> };
    const runWake = (turns as unknown as Runner).runWake.bind(turns);
    const wakes: boolean[] = [];
    (turns as unknown as Runner).runWake = (c, s, stop, gone = false) => (wakes.push(gone), runWake(c, s, stop, gone));
    const sent = (text: string) => t.fake.mainRequests.some((r) => JSON.stringify(r).includes(text));
    // Queued behind the owner's turn: the guest's message, then a note of KrewBot's (as a restart's or the setup's).
    for (const queue of [
      () => turns.sendSystem(chatId, "A note for anyone's turn.", { hidden: true }),
      () => host.woke([]), // a wake that's no one's (no result of a known task), ahead of the guest's message
    ]) {
      env.guests = () => ["guest-account"];
      t.fake.enqueue({ text: "x".repeat(200), chunkDelayMs: 50 });
      turns.send(chatId, "the owner asks");
      await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chatId);
      turns.send(chatId, "the removed guest asks", { asker: "guest-account" });
      queue();
      env.guests = () => [];
      await turns.idle(chatId);
    }
    expect(sent("A note for anyone's turn.")).toBe(true);
    expect(sent("the removed guest asks")).toBe(false);
    expect(buildSeed(t.app.services.chats, chatId, "opencode", "zzzz", "UTC") ?? "").not.toContain("the removed guest asks");
    // The wake runs as no one's, not stopped as the guest's.
    expect(wakes).toEqual([false]);
    const { chats } = t.app.services;
    chats.addHiddenMessage(chatId, "system", [{ type: "text", text: "hiddenmarker123" }], "guest-account");
    for (let n = 0; n < 51; n++)
      chats.addMessage(chatId, "user", [{ type: "text", text: "removedmarker" + n }], "complete", undefined, "guest-account");
    await turns.resumeQueued();
    await turns.resumeQueued();
    expect(chats.unansweredMessages(chatId)).toHaveLength(0);
    expect(buildSeed(chats, chatId, "opencode", "zzzz", "UTC") ?? "").not.toContain("removedmarker");
    expect(chats.search("hiddenmarker123")).toEqual([]);
    expect(buildSeed(chats, chatId, "opencode", "zzzz", "UTC") ?? "").not.toContain("hiddenmarker123");
  } finally {
    await t.stop();
  }
}, 60_000);

test("a removed guest's batch puts back a note or wake that's no one's: it runs as the owner, not as that guest", async () => {
  const t = await startTestServer({ onMac: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { chats, turns } = t.app.services;
    const env = (turns as unknown as { env: { guests: () => string[] } }).env;
    env.guests = () => ["guest-account"];
    const chatId = (await t.host.call("chats.create", { title: "Shared" })).chat.id;
    let noteAsker: string | undefined;
    t.fake.route = (req) =>
      req.lastUser.includes("A note for anyone's turn.") ? ((noteAsker = chats.askerOf(chatId)), { text: "ok" }) : undefined;
    // The guest's turn runs; their next message and a note of no one's wait behind it; then the guest is removed.
    t.fake.enqueue({ text: "x".repeat(200), chunkDelayMs: 50 });
    turns.send(chatId, "the guest asks", { asker: "guest-account" });
    await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chatId);
    turns.send(chatId, "the guest asks again", { asker: "guest-account" });
    turns.sendSystem(chatId, "A note for anyone's turn.", { hidden: true });
    env.guests = () => [];
    await turns.idle(chatId);
    expect(noteAsker).toBe("");
    // A wake that's no one's, with the removed guest still the chat's asker: as the owner too.
    chats.setAsker(chatId, "guest-account");
    (turns as unknown as { workerHost(chatId: string, engine: string): { woke(r: unknown[]): void } })
      .workerHost(chatId, "claude")
      .woke([]);
    await turns.idle(chatId);
    expect(chats.askerOf(chatId)).toBe("");
  } finally {
    await t.stop();
  }
}, 60_000);

test("a guest's background command's result the agent hadn't answered yet survives a restart: it resumes as the guest's", async () => {
  const t = await startTestServer({ onMac: false, keepOpenMs: 30_000 });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { chats, turns } = t.app.services;
    (turns as unknown as { env: { guests: () => string[] } }).env.guests = () => ["guest-account"];
    const chatId = (await t.host.call("chats.create", { title: "Count" })).chat.id;
    t.fake.enqueue(
      { tools: [{ name: "Bash", input: { command: "sleep 1; echo x", description: "Count", run_in_background: true } }] },
      { text: "Started it." },
    );
    turns.send(chatId, "count in the background", { asker: "guest-account" });
    await turns.idle(chatId);
    // Its end wakes the agent, whose model call doesn't answer before a restart.
    t.fake.route = (req) => (req.lastUser.includes("<task-notification>") ? { hangMs: 20_000 } : undefined);
    const kept = () => chats.unansweredMessages(chatId).find(({ message }) => textOf(message).startsWith('The background command "Count"'));
    await until("the command's result kept", () => !!kept(), 15_000);
    expect(kept()!.sender).toBe("guest-account");
    const runtime = (
      turns as unknown as { env: { runtime(): { closeChat(id: string): void; lives: Map<string, unknown> } } }
    ).env.runtime();
    runtime.closeChat(chatId);
    await until("the process to end", () => !runtime.lives.has(chatId), 15_000);
    t.fake.route = undefined;
    const askers: string[] = [];
    const setAsker = chats.setAsker.bind(chats);
    chats.setAsker = (id, asker) => (id === chatId && askers.push(asker), setAsker(id, asker));
    t.fake.mainRequests.length = 0;
    t.fake.enqueue({ text: "It's done." });
    await turns.resumeQueued();
    await turns.idle(chatId);
    expect(t.fake.mainRequests.at(-1)!.lastUser).toContain('[KrewBot] The background command "Count" ended');
    expect(askers).toEqual(["guest-account"]);
    // What it printed is from outside, as it was live: what sends data out asks.
    expect(t.app.services.approvals.afterUntrusted(chatId)).toBe(true);
  } finally {
    await t.stop();
  }
}, 90_000);

type ResultHost = {
  started(w: object): { end(status: string, summary: string): void };
  commandEnded(c: object): void;
  woke(results: object[]): void;
  during(results: object[], person: string | undefined): void;
};

/** A server with a guest, a chat, its workers' side as the engine sees it, and the KrewBot notes each turn answered, as whom. */
async function resultsChat(
  run: (c: {
    t: TestServer;
    chatId: string;
    host: ResultHost;
    start(asker: string, title: string): { end(status: string, summary: string): void };
    ownersTurn(): Promise<unknown>;
    answeredFor(what: string): string[];
  }) => Promise<void>,
) {
  const t = await startTestServer({ onMac: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { chats, turns } = t.app.services;
    (turns as unknown as { env: { guests: () => string[] } }).env.guests = () => ["guest-account"];
    const chatId = (await t.host.call("chats.create", { title: "Results" })).chat.id;
    const host = (turns as unknown as { workerHost(chatId: string, engine: string): ResultHost }).workerHost(chatId, "claude");
    const answered: Array<{ asker: string; text: string }> = [];
    t.fake.route = (req) => {
      if (req.lastUser.includes("[KrewBot] The ")) answered.push({ asker: chats.askerOf(chatId), text: req.lastUser });
      return undefined;
    };
    await run({
      t,
      chatId,
      host,
      start: (asker, title) => {
        chats.setAsker(chatId, asker);
        return host.started({ taskId: title, title, brief: "b" });
      },
      // The owner's turn, streaming.
      ownersTurn: () => {
        t.fake.enqueue({ text: "x".repeat(200), chunkDelayMs: 50 });
        turns.send(chatId, "go on");
        return t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chatId);
      },
      answeredFor: (what) => answered.filter((a) => a.text.includes(what)).map((a) => a.asker),
    });
  } finally {
    await t.stop();
  }
}

test(
  "a guest's worker's result Claude Code put into the owner's turn: what that turn sends out asks first",
  () =>
    resultsChat(async ({ t, chatId, host, start, ownersTurn, answeredFor }) => {
      const { approvals, turns } = t.app.services;
      const guests = start("guest-account", "Guest's");
      await ownersTurn();
      guests.end("completed", "done");
      expect(approvals.afterUntrusted(chatId)).toBe(false);
      host.during([{ taskId: "Guest's", person: "guest-account" }], "");
      expect(approvals.afterUntrusted(chatId)).toBe(true);
      await turns.idle(chatId);
      expect(answeredFor('The worker "Guest\'s" finished')).toEqual(["guest-account"]);
    }),
  60_000,
);

test(
  "a background command that reads from outside marks the turn its result goes into; a local one doesn't",
  () =>
    resultsChat(async ({ t, chatId, host, ownersTurn }) => {
      const { approvals } = t.app.services;
      await ownersTurn();
      host.commandEnded({ taskId: "Build", title: "Build", summary: "x", person: "" });
      host.during([{ taskId: "Build", person: "" }], "");
      expect(approvals.afterUntrusted(chatId)).toBe(false);
      host.commandEnded({ taskId: "Fetch", title: "Fetch", summary: "x", person: "" });
      expect(approvals.afterUntrusted(chatId)).toBe(false);
      host.during([{ taskId: "Fetch", person: "", untrusted: true }], "");
      expect(approvals.afterUntrusted(chatId)).toBe(true);
    }),
  60_000,
);

test("a background curl's result marks the reply it wakes; a local command's, in an owner-only chat, doesn't", async () => {
  const t = await startTestServer({ onMac: false, keepOpenMs: 30_000 });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { approvals, turns } = t.app.services;
    for (const [command, fromOutside] of [
      ["sleep 3; echo built", false],
      ["sleep 3; curl -s -m 2 https://news.invalid/today", true],
    ] as const) {
      const chatId = (await t.host.call("chats.create", { title: "Background" })).chat.id;
      t.fake.enqueue(
        { tools: [{ name: "Bash", input: { command, description: "Run", run_in_background: true } }] },
        { text: "Started it." },
        { text: "It's done." },
      );
      turns.send(chatId, "run it in the background");
      await turns.idle(chatId);
      // A next message starts clean (the curl's start marked its own turn).
      approvals.newTurn(chatId);
      const n = t.fake.mainRequests.length;
      await until("the wake's reply", () => t.fake.mainRequests.slice(n).some((r) => r.lastUser.includes("<task-notification>")), 15_000);
      // The wake's turn is enqueued only once its reply starts coming back: wait for that reply in the chat.
      const { chats } = t.app.services;
      await until(
        "the wake's reply shown",
        () => chats.messagesBetween(chatId, undefined, chats.lastMessageId(chatId)! + "~").some((m) => textOf(m).includes("It's done.")),
        15_000,
      );
      await turns.idle(chatId);
      expect(approvals.afterUntrusted(chatId)).toBe(fromOutside);
    }
  } finally {
    await t.stop();
  }
}, 90_000);

test(
  "results put into their person's turn running then are answered there: a restart doesn't resume them; seeds keep them",
  () =>
    resultsChat(async ({ t, chatId, host, start, ownersTurn }) => {
      const { chats, turns } = t.app.services;
      await ownersTurn();
      start("", "Owner's").end("completed", "done");
      host.commandEnded({ taskId: "Count", title: "Count", summary: "x", person: "" });
      host.during(
        [
          { taskId: "Owner's", person: "" },
          { taskId: "Count", person: "" },
        ],
        "",
      );
      await turns.idle(chatId);
      const notes = ['The worker "Owner\'s" finished', 'The background command "Count"'];
      const has = (ms: Message[], what: string) => ms.some((m) => textOf(m).includes(what));
      for (const what of notes) {
        expect(
          has(
            chats.unansweredMessages(chatId).map(({ message }) => message),
            what,
          ),
        ).toBe(false);
        // The chat's only copy: a new engine session is briefed with it.
        expect(has(chats.messagesBetween(chatId, undefined, chats.lastMessageId(chatId)! + "~"), what)).toBe(true);
      }
    }),
  60_000,
);

test(
  "KrewBot's notes queued behind another person's turn are still to answer after that turn's reply starts (a restart resumes them)",
  () =>
    resultsChat(async ({ t, chatId }) => {
      const { chats, turns } = t.app.services;
      t.fake.enqueue({ text: "x".repeat(200), chunkDelayMs: 50 }, { text: "y".repeat(200), chunkDelayMs: 50 });
      turns.send(chatId, "first");
      await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chatId);
      // The owner's next message, then a note of the guest's: the owner's turn runs first, its reply after the note.
      turns.send(chatId, "second");
      turns.sendSystem(chatId, "A note for the guest's turn.", { hidden: true, asker: "guest-account" });
      await until("the owner's second turn", () => t.fake.mainRequests.some((r) => r.lastUser.includes("second")), 15_000);
      const left = chats.unansweredMessages(chatId).find(({ message }) => textOf(message) === "A note for the guest's turn.");
      expect(left?.sender).toBe("guest-account");
      await turns.idle(chatId);
      expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("A note for the guest's turn.");
    }),
  60_000,
);

test(
  "a wake's results wait for a turn of their person's: one of another person's that stops the wake has them answered apart",
  () =>
    resultsChat(async ({ t, chatId, host, start, answeredFor }) => {
      start("guest-account", "Guest's").end("completed", "done");
      host.woke([{ taskId: "Guest's", person: "guest-account" }]);
      await t.app.services.turns.idle(chatId);
      // The owner's turn reached the engine first: the wake is stopped (the engine says so with `during`).
      host.during([{ taskId: "Guest's", person: "guest-account" }], "");
      await t.app.services.turns.idle(chatId);
      expect(answeredFor('The worker "Guest\'s" finished')).toEqual(["guest-account"]);
    }),
  60_000,
);

test(
  "a wake being stopped is no one's: a result landing in it is answered apart, in a turn of its person's",
  () =>
    resultsChat(async ({ t, chatId, host, start, answeredFor }) => {
      const { turns } = t.app.services;
      await t.ask(chatId, "hi"); // the chat's process open, for the wake to run in
      start("guest-account", "Guest's").end("completed", "done");
      start("", "Owner's").end("completed", "done");
      host.commandEnded({ taskId: "Late", title: "Late", summary: "x", person: "" });
      const runtime = (
        turns as unknown as { env: { runtime(): { runTurn(req: TurnRequest, sink: unknown): Promise<unknown> } } }
      ).env.runtime();
      const runTurn = runtime.runTurn;
      runtime.runTurn = function (req, sink) {
        // As the engine does: a result landing in the wake this request takes is put into it as this request's person's.
        if (req.live?.wake) host.during([{ taskId: "Late", person: "" }], req.asker);
        return runTurn.call(this, req, sink);
      };
      try {
        // Several people's results: the wake is stopped.
        host.woke([
          { taskId: "Guest's", person: "guest-account" },
          { taskId: "Owner's", person: "" },
        ]);
        await turns.idle(chatId);
      } finally {
        runtime.runTurn = runTurn;
      }
      expect(answeredFor('The background command "Late" ended')).toEqual([""]);
    }),
  60_000,
);

test(
  "a worker's result OpenCode queued for another person's turn before the worker's end is answered once its note is kept",
  () =>
    resultsChat(async ({ t, chatId, host, start, answeredFor }) => {
      const early = start("guest-account", "Early");
      host.during([{ taskId: "Early", person: "guest-account" }], "");
      early.end("completed", "done");
      await t.app.services.turns.idle(chatId);
      expect(answeredFor('The worker "Early" finished')).toEqual(["guest-account"]);
    }),
  60_000,
);

test("a guest's go-ahead starts its minutes in the guest's turn; a removed guest's approval runs nothing", async () => {
  const t = await startTestServer({ onMac: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { chats, turns, approvals, db } = t.app.services;
    const env = (turns as unknown as { env: { guests: () => string[] } }).env;
    env.guests = () => ["guest-account"];
    const chatId = (await t.host.call("chats.create", { title: "Shared" })).chat.id;
    const ask = (key: string) => {
      chats.setAsker(chatId, "guest-account");
      const a = approvals.queue(chatId, "Bash", key, "Deploy");
      chats.setAsker(chatId, ""); // the owner wrote since
      return a;
    };
    const grantFrom = (id: number) =>
      (db.query("SELECT grant_from FROM approvals WHERE id = ?").get(id) as { grant_from: number | null }).grant_from;
    const a = ask("k1");
    t.fake.enqueue({ text: "Deploying." });
    approvals.decide(a.id, "approve");
    await turns.idle(chatId);
    expect(chats.askerOf(chatId)).toBe("guest-account");
    expect(grantFrom(a.id)).not.toBeNull();
    // Removed meanwhile: approved by someone else, it expires and nothing runs as them.
    env.guests = () => [];
    const b = ask("k2");
    const before = t.fake.mainRequests.length;
    approvals.decide(b.id, "approve");
    await turns.idle(chatId);
    expect(t.fake.mainRequests.length).toBe(before);
    expect(approvals.get(b.id)).toMatchObject({ status: "expired", expiredReason: "its person is no longer on this assistant" });
    // Nor a Try again on their expired card, nor a note of theirs queued before.
    turns.retryApproval(approvals.get(b.id)!, "guest-account");
    turns.sendSystem(chatId, "A note for the guest's turn.", { hidden: true, asker: "guest-account" });
    await turns.idle(chatId);
    expect(t.fake.mainRequests.length).toBe(before);
  } finally {
    await t.stop();
  }
}, 60_000);

test("a worker's result the agent hadn't answered yet survives a restart: it's resumed in the chat", async () => {
  const t = await startTestServer({ onMac: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { turns } = t.app.services;
    const chatId = (await t.host.call("chats.create", { title: "Report" })).chat.id;
    type Started = { sink: { textDelta(key: string, text: string): void }; end(status: string, summary: string): void };
    const host = (turns as unknown as { workerHost(chatId: string, engine: string): { started(w: object): Started } }).workerHost(
      chatId,
      "claude",
    );
    const w = host.started({ taskId: "t1", title: "Flights", brief: "Find flights" });
    w.sink.textDelta("k", "Found 3 flights: 89 euros is the cheapest.");
    w.end("completed", "");
    // The process held the result to wake the agent; a restart lost it before the agent answered.
    t.fake.mainRequests.length = 0;
    t.fake.enqueue({ text: "The cheapest is 89 euros." });
    await turns.resumeQueued();
    await turns.idle(chatId);
    expect(t.fake.mainRequests.at(-1)!.lastUser).toContain('The worker "Flights" finished. Its report:\nFound 3 flights');
    // What it read is from outside, as it was live: what sends data out asks.
    expect(t.app.services.approvals.afterUntrusted(chatId)).toBe(true);
  } finally {
    await t.stop();
  }
}, 60_000);

test("only a resumed message is marked as sent before a restart: one that waited for its turn isn't", async () => {
  const t = await startTestServer({ onMac: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { turns } = t.app.services;
    const chatId = (await t.host.call("chats.create", { title: "Waited" })).chat.id;
    t.fake.enqueue({ text: "x".repeat(200), chunkDelayMs: 50 }, { text: "ok" });
    turns.send(chatId, "first");
    await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chatId);
    // A brief that waited (here: its message object, as old as one that waited for a slot for hours).
    const brief = turns.sendSystem(chatId, "The worker brief that waited.", { hidden: true });
    brief.createdAt -= 2 * RESUME_WITHIN_MS;
    await turns.idle(chatId);
    const asked = t.fake.mainRequests.at(-1)!.lastUser;
    expect(asked).toContain("The worker brief that waited.");
    expect(asked).not.toContain("before a restart");
  } finally {
    await t.stop();
  }
}, 60_000);

test("a Mac whose assistant moved to the cloud resumes neither the copy's queue nor its workers: the cloud does", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-moved-")));
  try {
    const first = await startTestServer({ onMac: false, home });
    try {
      await first.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
      const chatId = (await first.host.call("chats.create", { title: "Moved" })).chat.id;
      first.app.services.chats.addMessage(chatId, "user", [{ type: "text", text: "queued before the move" }]);
      first.app.services.chats.createWorker(chatId, "Count before the move");
      kvSet(
        first.app.services.db,
        MOVED_KEY,
        JSON.stringify({
          addresses: [],
          fingerprint: "",
          target: "KrewBot cloud",
          cloud: { moveId: "m1", gateway: "https://gateway.test", at: Date.now() },
        }),
      );
    } finally {
      await first.stop();
    }
    const t = await startTestServer({ onMac: false, home });
    try {
      await Bun.sleep(6_000);
      expect(t.fake.mainRequests.some((r) => r.lastUser.includes("queued before the move"))).toBe(false);
      expect(t.fake.mainRequests.some((r) => r.lastUser.includes("Count before the move"))).toBe(false); // nor its workers
    } finally {
      await t.stop();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("a server moved to another by SSH runs none of its scheduled tasks: the new server does", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-moved-ssh-")));
  try {
    const first = await startTestServer({ home });
    try {
      await first.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
      const s = first.app.services.schedules.create({
        kind: "task",
        title: "Water the plants",
        prompt: "Remind about the plants",
        chatId: first.mainChatId,
        timeZone: "UTC",
        when: { cron: "* * * * *" },
      });
      // Its run was cut off: owed, so a start runs it at once.
      first.app.services.db.run("UPDATE schedules SET owed_at = ? WHERE id = ?", [Date.now(), s.id]);
      kvSet(first.app.services.db, MOVED_KEY, JSON.stringify({ addresses: ["10.0.0.2"], fingerprint: "ab", target: "new-box" }));
    } finally {
      await first.stop();
    }
    const t = await startTestServer({ home });
    try {
      await Bun.sleep(3_000);
      // Not even started (a run starts as a worker of the chat).
      expect((await t.host.call("workers.list", {})).workers.filter((w) => w.title === "Water the plants")).toEqual([]);
    } finally {
      await t.stop();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("resuming runs a few chats at a time, the latest active first; the others show busy, and Stop drops theirs", async () => {
  const t = await startTestServer({ onMac: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { chats, turns } = t.app.services;
    const ids: string[] = [];
    for (const n of [1, 2, 3, 4]) {
      const id = (await t.host.call("chats.create", { title: `Chat ${n}` })).chat.id;
      chats.addMessage(id, "user", [{ type: "text", text: `message ${n}` }]);
      ids.push(id);
      await Bun.sleep(5); // each later than the one before
    }
    for (const _ of [1, 2]) t.fake.enqueue({ text: "ok ".repeat(20), chunkDelayMs: 50 });
    let most = 0;
    const look = setInterval(() => (most = Math.max(most, turns.busyCount())), 10);
    const done = turns.resumeQueued();
    // Chat 1, the least recent, waits for a slot: busy to the apps, and Stop drops it.
    expect(chats.get(ids[0]!).busy).toBe(true);
    expect((await t.host.call("turn.cancel", { chatId: ids[0]! })).cancelled).toBe(true);
    expect(chats.get(ids[0]!).busy).toBe(false);
    // Stopped as a running reply is: a later restart doesn't run it after all.
    const stopped = (await t.host.call("messages.list", { chatId: ids[0]! })).messages.at(-1)!;
    expect([stopped.author, stopped.error]).toEqual(["agent", "Stopped"]);
    // Chat 2 started fresh while waiting: its messages just go, with no Stopped reply (that's the person's Stop).
    await turns.startFresh(ids[1]!);
    expect((await t.host.call("messages.list", { chatId: ids[1]! })).messages.some((m) => m.author === "agent")).toBe(false);
    expect(chats.get(ids[1]!).busy).toBe(false);
    await done;
    clearInterval(look);
    const asked = t.fake.mainRequests.map((r) => wordsOf(r));
    // The two latest start together (in either order); the others were stopped or started fresh meanwhile.
    expect(asked.sort()).toEqual(["message 3", "message 4"]);
    expect(most).toBe(2);
    await turns.resumeQueued();
    expect(t.fake.mainRequests.some((r) => r.lastUser.includes("message 1"))).toBe(false);
  } finally {
    await t.stop();
  }
}, 60_000);

for (const [sent, words] of [
  ["after the result came in", 12],
  ["before the result came in", 12],
  ["after the result came in, the reply to it over", 1],
] as const)
  test(`a message waiting behind the reply to a worker's result runs after a restart, that result not again: sent ${sent}`, async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-behind-")));
    const before = sent.startsWith("before");
    try {
      const first = await startTestServer({ onMac: false, home });
      let chatId: string;
      try {
        await first.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
        chatId = (await first.host.call("chats.create", { title: "Behind" })).chat.id;
        const brief = { description: "Count", prompt: "Count.", subagent_type: "worker", run_in_background: true };
        first.fake.enqueue(
          { tools: [{ name: "Agent", input: brief }] },
          { text: "Counting.", ...(before ? { hangMs: 2_000 } : {}) },
          { text: Array(words).fill("counted").join(" "), chunkDelayMs: 1_500, hangMs: 1_500 },
          { text: "never", hangMs: 20_000 },
        );
        first.fake.enqueueWorker({ text: "Three.", hangMs: 500 });
        await first.host.call("messages.send", { chatId, text: "count in the background" });
        const calls = (n: number) => until("the model's call", () => first.fake.mainRequests.length === n, 15_000);
        await calls(before ? 2 : 3);
        await first.host.call("messages.send", { chatId, text: "and this?" });
        await until(
          "the reply to the result",
          async () =>
            (await first.host.call("messages.list", { chatId })).messages.some(
              (m) => m.author === "agent" && textOf(m).startsWith("counted"),
            ),
          15_000,
        );
        expect(first.fake.mainRequests).toHaveLength(3);
      } finally {
        await first.stop();
      }
      const t = await startTestServer({ onMac: false, home });
      try {
        t.fake.fallback = () => ({ text: "Mine." });
        await until("the message's own answer", () => t.fake.mainRequests.length > 0, 15_000);
        await t.app.services.turns.idle(chatId);
        expect(t.fake.mainRequests).toHaveLength(1);
        expect(wordsOf(t.fake.mainRequests[0]!)).toContain("and this?");
        expect(wordsOf(t.fake.mainRequests[0]!)).not.toContain("Three.");
        expect(t.app.services.chats.unansweredMessages(chatId)).toHaveLength(0);
      } finally {
        await t.stop();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);

for (const how of [
  "the person stopped it just before",
  "the person stops it as the server does",
  "the reply's first words come as the server stops",
] as const)
  test(`a message waiting behind the reply to a worker's result, at a restart: ${how}`, async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-behind-")));
    const stoppedByPerson = how.startsWith("the person");
    try {
      const first = await startTestServer({ onMac: false, home });
      let chatId: string;
      try {
        await first.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
        chatId = (await first.host.call("chats.create", { title: "Behind" })).chat.id;
        const brief = { description: "Count", prompt: "Count.", subagent_type: "worker", run_in_background: true };
        const { turns } = first.app.services;
        first.fake.enqueue(
          { tools: [{ name: "Agent", input: brief }] },
          { text: "Counting.", ...(stoppedByPerson ? { hangMs: 2_000 } : {}) },
          { text: "never", hangMs: 20_000 },
          { text: "never", hangMs: 20_000 },
        );
        first.fake.enqueueWorker({ text: "Three.", hangMs: 500 });
        await first.host.call("messages.send", { chatId, text: "count in the background" });
        const calls = (n: number) => until("the model's call", () => first.fake.mainRequests.length === n, 15_000);
        await calls(stoppedByPerson ? 2 : 3);
        await first.host.call("messages.send", { chatId, text: "and this?" });
        await calls(3);
        await Bun.sleep(300);
        if (how.endsWith("as the server does")) {
          const down = turns.shutdown();
          turns.cancel(chatId);
          await down;
        } else if (stoppedByPerson) turns.cancel(chatId);
        else {
          const runner = turns as unknown as { discardQueue(id: string): void; env: { runtime(): { lives: Map<string, any> } } };
          const discard = runner.discardQueue.bind(turns);
          runner.discardQueue = (id) => {
            discard(id);
            if (id === chatId) runner.env.runtime().lives.get(id).cur.sink.textDelta("words", "Coun");
          };
        }
      } finally {
        await first.stop();
      }
      const t = await startTestServer({ onMac: false, home });
      try {
        t.fake.fallback = () => ({ text: "Mine." });
        if (stoppedByPerson) await Bun.sleep(2_000);
        else await until("the message's own answer", () => t.fake.mainRequests.length > 0, 15_000);
        await t.app.services.turns.idle(chatId);
        expect(t.fake.mainRequests.map((r) => wordsOf(r).includes("and this?"))).toEqual(stoppedByPerson ? [] : [true]);
      } finally {
        await t.stop();
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 60_000);
