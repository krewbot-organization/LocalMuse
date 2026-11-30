import { afterAll, beforeAll, expect, test } from "bun:test";
import type { LocalMuseClient } from "../../src/client/client.ts";
import { RESUME_PROMPT, SLEEP_NOTE, STILL_SLEEPS } from "../../src/core/mac-sleep.ts";
import type { Message } from "../../src/protocol/models.ts";

const noticeText = (m: Message) => {
  const p = m.parts[0];
  return p?.type === "card" ? (p.notice?.text ?? "") : "";
};
const offers = (messages: Message[]) =>
  messages.filter((m) => m.parts.some((p) => p.type === "card" && p.notice?.text.endsWith(STILL_SLEEPS)));
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

// The Mac running the assistant going to sleep mid-reply (decisions of 2026-11-15, sleep Q3–Q6).

let t: TestServer;
let phone: LocalMuseClient;
let token: string;
beforeAll(async () => {
  t = await startTestServer();
  const devices = t.app.services.devices as unknown as {
    addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string }>;
  };
  token = (await devices.addDevice("Lee's iPhone", "iphone", false)).token;
  phone = await t.connect(t.baseUrl, token);
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

test("a Mac going to sleep pauses the reply and tells the phone; waking carries on and offers keep awake, every time", async () => {
  await expect(phone.call("system.willSleep", {})).rejects.toThrow("Only the Mac");
  const { chat } = await t.host.call("chats.create", { title: "Sleep" });
  const long = "A long reply that is still coming in when the lid closes, word after word after word.";
  for (const round of [1, 2]) {
    t.fake.reset();
    t.fake.enqueue({ text: long, chunkDelayMs: 200 }, { text: `Carrying on (${round}).` });
    const before = new Set((await t.host.call("messages.list", { chatId: chat.id })).messages.map((m) => m.id));
    await t.host.call("messages.send", { chatId: chat.id, text: `go ${round}` });
    // This round's reply streaming (waitFor also matches events already seen: round 1's).
    await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chat.id && !before.has(e.messageId));
    await t.host.call("system.willSleep", {});
    expect(phone.sleeping).toBe(true);
    await t.app.services.turns.idle(chat.id);
    let { messages } = await t.host.call("messages.list", { chatId: chat.id });
    expect(messages.at(-1)!.error).toBe(SLEEP_NOTE);
    // Connecting again before the Mac is really asleep: told it's asleep, not let in.
    const early = await t.connect(t.baseUrl, token);
    for (let i = 0; i < 20 && !early.sleeping; i++) await Bun.sleep(50);
    expect(early.sleeping).toBe(true);
    await expect(early.call("chats.list", {})).rejects.toThrow();

    await t.host.call("system.didWake", {});
    await t.app.services.turns.idle(chat.id);
    ({ messages } = await t.host.call("messages.list", { chatId: chat.id }));
    const offer = offers(messages).at(-1);
    expect(offer?.parts[0]).toMatchObject({ notice: { action: { kind: "keepAwake" } } });
    const text = noticeText(offer!);
    expect(text).toMatch(
      /^Your Mac went to sleep at \d{1,2}:\d\d [AP]M for 1 minute\. While it slept: your reply in "Sleep" paused \(it carried on after\); your other device couldn't reach KrewBot\./,
    );
    expect(textOf(messages.at(-1)!)).toBe(`Carrying on (${round}).`);
    // The resume prompt reached the agent but isn't shown in the chat.
    expect(messages.some((m) => textOf(m) === RESUME_PROMPT)).toBe(false);
    expect(offers(messages)).toHaveLength(round);
    phone = await t.connect(t.baseUrl, token);
  }

  // Keep awake on: a sleep still pauses and carries on, with no offer.
  await t.host.call("settings.setPower", { keepAwake: true, keepDiskAwake: true });
  t.fake.reset();
  t.fake.enqueue({ text: long, chunkDelayMs: 200 }, { text: "Carrying on (3)." });
  const before = new Set((await t.host.call("messages.list", { chatId: chat.id })).messages.map((m) => m.id));
  await t.host.call("messages.send", { chatId: chat.id, text: "go 3" });
  await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chat.id && !before.has(e.messageId));
  await t.host.call("system.willSleep", {});
  await t.host.call("system.didWake", {});
  await t.app.services.turns.idle(chat.id);
  const { messages } = await t.host.call("messages.list", { chatId: chat.id });
  expect(textOf(messages.at(-1)!)).toBe("Carrying on (3).");
  expect(offers(messages)).toHaveLength(2);
}, 60_000);

test("a sleep with nothing running but a phone connected is explained in the main chat; with nothing affected, nothing is said", async () => {
  await t.host.call("settings.setPower", { keepAwake: false });
  const main = t.mainChatId;
  const before = offers((await t.host.call("messages.list", { chatId: main })).messages).length;
  phone = await t.connect(t.baseUrl, token);
  await t.host.call("system.willSleep", {});
  await t.host.call("system.didWake", {});
  const after = offers((await t.host.call("messages.list", { chatId: main })).messages);
  expect(after).toHaveLength(before + 1);
  const text = noticeText(after.at(-1)!);
  expect(text).toContain("While it slept: your other device couldn't reach KrewBot.");

  // Nobody connected and nothing running: an ordinary night's sleep says nothing.
  phone.close();
  for (let i = 0; i < 20 && (await t.host.call("devices.list", {})).devices.some((d) => !d.isHost && d.connected); i++) await Bun.sleep(50);
  await t.host.call("system.willSleep", {});
  await t.host.call("system.didWake", {});
  expect(offers((await t.host.call("messages.list", { chatId: main })).messages)).toHaveLength(before + 1);
}, 30_000);
