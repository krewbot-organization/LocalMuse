// A hosted server's first turn after a boot crashed (2026-12-04): "Cannot access 'friendNotes' before initialization".
// A worker the last run cut off is rerun while the server starts, and that turn asked for its notes before app.ts had
// made the map that holds the friends' ones (Friends on: off, that map isn't read).
import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { kvSet } from "../../src/db/database.ts";
import { MOVED_KEY } from "../../src/migration/migration.ts";
import { RESUME_WITHIN_MS } from "../../src/turns/turn-runner.ts";
import { REAL_TOKEN, startTestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

test("a worker cut off by a restart is rerun by its chat's agent as the server starts", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-rerun-")));
  try {
    const first = await startTestServer({ onMac: false, home });
    try {
      await first.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
      first.app.services.chats.createWorker(first.mainChatId, "Count");
    } finally {
      await first.stop();
    }
    const file = join(first.dirs.dataDir, "settings.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), alpha: { friends: true } }, null, 2));
    const t = await startTestServer({ onMac: false, home });
    try {
      await until("the rerun turn", () => t.fake.mainRequests.some((r) => r.lastUser.includes('The worker "Count" was cut off')), 15_000);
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
      const asked = t.fake.mainRequests.map((r) => r.lastUser.split("</context>").at(-1)).join("\n");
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

test("resuming: only what's recent, and with guests here a person's message runs on no one's Mac", async () => {
  const t = await startTestServer({ onMac: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { chats, db, turns } = t.app.services;
    const stale = (await t.host.call("chats.create", { title: "Stale" })).chat.id;
    const old = chats.addHiddenMessage(stale, "system", [{ type: "text", text: "#3 approved weeks ago, do it now" }]);
    db.query("UPDATE messages SET created_at = ? WHERE id = ?").run(Date.now() - RESUME_WITHIN_MS - 60_000, old.id);
    chats.addMessage(stale, "system", [{ type: "text", text: "Used shop.example cookies from Chrome." }]); // recent, but no one's ask
    const recent = (await t.host.call("chats.create", { title: "Recent" })).chat.id;
    chats.setAsker(recent, "");
    chats.addMessage(recent, "user", [{ type: "text", text: "a guest's follow-up" }]);
    (turns as unknown as { env: { guestsHere: () => boolean } }).env.guestsHere = () => true;
    await turns.resumeQueued();
    const asked = t.fake.mainRequests.map((r) => r.lastUser.split("</context>").at(-1)).join("\n");
    expect(asked).toContain("a guest's follow-up");
    expect(asked).not.toContain("weeks ago");
    expect(chats.askerOf(recent)).not.toBe(""); // not the owner's Mac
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

test("resuming runs a few chats at a time", async () => {
  const t = await startTestServer({ onMac: false });
  try {
    await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
    const { chats, turns } = t.app.services;
    for (const n of [1, 2, 3, 4]) {
      const id = (await t.host.call("chats.create", { title: `Chat ${n}` })).chat.id;
      chats.addMessage(id, "user", [{ type: "text", text: `message ${n}` }]);
      t.fake.enqueue({ text: "ok ".repeat(20), chunkDelayMs: 50 });
    }
    let most = 0;
    const look = setInterval(() => (most = Math.max(most, turns.busyCount())), 10);
    await turns.resumeQueued();
    clearInterval(look);
    expect(t.fake.mainRequests.length).toBeGreaterThanOrEqual(4);
    expect(most).toBe(2);
  } finally {
    await t.stop();
  }
}, 60_000);
