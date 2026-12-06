// A Mac permission card is done once: the Mac app's check after Allow and the server's own watch both see it on,
// and only the first tells the agent to carry on (seen 2026-12-06: two replies after one Allow).
import { expect, test } from "bun:test";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { MacAccess } from "../../src/mac/mac-access.ts";
import type { MacBridge } from "../../src/mac/mac-bridge.ts";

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
