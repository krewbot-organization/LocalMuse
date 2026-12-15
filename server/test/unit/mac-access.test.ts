// A Mac permission card is done once: the Mac app's check after Allow and the server's own watch both see it on,
// and only the first tells the agent to carry on (seen 2026-12-06: two replies after one Allow).
import { expect, test } from "bun:test";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { MacAccess } from "../../src/mac/mac-access.ts";
import { declineCard } from "../../src/chats/cards.ts";
import { MacBridge } from "../../src/mac/mac-bridge.ts";

test("Allow resumes the agent once when the check and the watch both see it on", async () => {
  const db = openDatabase(":memory:");
  const chats = new ChatStore(db, new EventHub(db));
  const chatId = chats.create("cards").id;
  let state = "not-asked";
  const answers: Array<() => void> = [];
  // The Mac answers each permissions call only when the test says so: both callers are asking at once.
  const bridge = {
    has: () => true,
    connectedFor: () => true,
    call: () =>
      new Promise((resolve) =>
        answers.push(() => resolve({ text: JSON.stringify([{ id: "calendars", name: "Calendar", purpose: "p", state, howTo: "h" }]) })),
      ),
  } as unknown as MacBridge;
  const told: string[] = [];
  const access = new MacAccess({ chats, events: new EventHub(db), bridge, db, tellAgent: (_, text) => told.push(text), pollMs: 10 });
  access.ask(chatId, "calendars", "To read your calendar");
  const id = chats.listMessages(chatId, { limit: 5 }).messages.at(-1)!.id;
  while (!answers.length) await Bun.sleep(5);
  state = "on";
  const checked = access.check(id);
  while (answers.length < 2) await Bun.sleep(5);
  for (const answer of answers.splice(0)) answer();
  await checked;
  await Bun.sleep(50);
  access.close();
  expect(told).toEqual(["The user allowed access to Calendar (to read and add events). Carry on with their request."]);
});

test("a card left open through a restart carries on once when the Mac comes back with it allowed", async () => {
  const db = openDatabase(":memory:");
  const chats = new ChatStore(db, new EventHub(db));
  const chatId = chats.create("cards").id;
  let state = "off";
  const bridge = {
    has: () => true,
    connectedFor: () => true,
    call: async () => ({ text: JSON.stringify([{ id: "screen-recording", name: "Screen Recording", purpose: "p", state, howTo: "h" }]) }),
  } as unknown as MacBridge;
  const told: string[] = [];
  const deps = { chats, events: new EventHub(db), bridge, db, tellAgent: (_: string, text: string) => told.push(text) };
  // Asked before macOS's "Quit & Reopen" restarted the app and its server; one from two days ago is left alone.
  const before = new MacAccess({ ...deps, pollMs: 60_000 });
  before.ask(chatId, "screen-recording", "Screenshot a window");
  before.close();
  const old = chats.create("old").id;
  before.ask(old, "contacts", "Search Contacts");
  before.close();
  db.query("UPDATE messages SET created_at = ? WHERE chat_id = ?").run(Date.now() - 2 * 24 * 60 * 60_000, old);
  state = "on";
  const after = new MacAccess({ ...deps, pollMs: 60_000 });
  // The Mac registers and unlocks at about the same time.
  after.resume();
  after.resume();
  await Bun.sleep(50);
  after.close();
  expect(told).toEqual(["The user allowed Screen Recording (to take a screenshot of a window). Carry on with their request."]);
  expect(chats.openCards("mac_access").map((c) => c.message.chatId)).toEqual([old]);
});

test.each(["off", "on"])("a late %s result cannot undo a dismissal or wake an optional task", async (state) => {
  const db = openDatabase(":memory:");
  const events = new EventHub(db);
  const chats = new ChatStore(db, events);
  const chatId = chats.create("cards").id;
  const told: string[] = [];
  const bridge = new MacBridge(1000);
  bridge.register("mac1", ["mac_permissions"], (event) => {
    const { callId } = event as unknown as { callId: string };
    queueMicrotask(() =>
      bridge.result("mac1", callId, { text: JSON.stringify([{ id: "full-disk-access", name: "Disk", purpose: "p", state, howTo: "h" }]) }),
    );
  });
  const access = new MacAccess({ chats, events, bridge, db, tellAgent: (_, text) => told.push(text) });
  try {
    access.offerProfileAccess(chatId);
    const id = chats.openCardsIn(chatId, ["mac_access"])[0]!.message.id;
    const pending = access.check(id);
    const dismissed = declineCard(chats, id).message;
    access.declined(id);
    expect(await pending).toEqual(dismissed);
    expect(chats.getMessage(id)).toEqual(dismissed);
    const other = chats.create("other").id;
    access.offerProfileAccess(other);
    const second = chats.openCardsIn(other, ["mac_access"])[0]!.message.id;
    await access.check(second);
    expect(chats.openCardsIn(other, ["mac_access"])).toHaveLength(state === "on" ? 0 : 1);
    expect(told).toEqual([]);
  } finally {
    access.close();
    db.close();
  }
});
