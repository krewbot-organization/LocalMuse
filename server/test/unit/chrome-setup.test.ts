// Setting up the user's own Chrome the first time a task needs a browser (design §14, decisions of
// 2026-11-14): one card for everything missing, a guided walk through it that moves on by itself, the
// agent carrying on once it's all there; Don't approve; a new message closing the card.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ChromeSetup, type SetupItem } from "../../src/browser/chrome-access.ts";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { SettingsFile } from "../../src/settings/settings-file.ts";
import { stays, until } from "../support/wait.ts";

const dir = mkdtempSync(join(tmpdir(), "chrome-setup-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function setup(o: { engine?: string } = {}) {
  const db = openDatabase(":memory:");
  const events = new EventHub(db);
  const chats = new ChatStore(db, events);
  const chatId = chats.ensureMainChat().id;
  const settings = new SettingsFile(join(mkdtempSync(join(dir, "s-")), "settings.json"), join(dir, "no-policy.json"));
  const state = { debugging: false, accessibility: false };
  const opened: SetupItem[] = [];
  const told: string[] = [];
  const s = new ChromeSetup({
    chats,
    events,
    settings,
    tellAgent: (_chat, text) => told.push(text),
    usesUserChrome: () => (o.engine ?? "your-chrome") === "your-chrome",
    debuggingOn: async () => state.debugging,
    accessibilityOn: async () => state.accessibility,
    openInspect: async () => void opened.push("debugging"),
    openAccessibility: async () => void opened.push("accessibility"),
    pollMs: 10,
  });
  const card = (id: string) =>
    chats.getMessage(id).parts[0] as { done?: boolean; chrome?: { problem: string; missing?: string[]; outcome?: string } };
  const cards = () =>
    chats.listMessages(chatId).messages.filter((m) => m.parts.some((p) => p.type === "card" && p.card === "browser_access"));
  return { s, chats, chatId, settings, state, opened, told, card, cards };
}

describe("before the first browser", () => {
  test("ready, or not the user's Chrome: nothing asked", async () => {
    const t = setup();
    t.state.debugging = t.state.accessibility = true;
    expect(await t.s.check(t.chatId)).toBeUndefined();
    const own = setup({ engine: "chrome" });
    expect(await own.s.check(own.chatId)).toBeUndefined();
    expect(own.cards()).toHaveLength(0);
  });

  test("one card for everything missing; the agent waits without searching; asking again shows no second card", async () => {
    const t = setup();
    const said = await t.s.check(t.chatId);
    expect(said).toContain("Stopped");
    expect(said).toContain("Don't use web search");
    expect(t.cards()).toHaveLength(1);
    expect(t.card(t.cards()[0]!.id).chrome).toEqual({ problem: "setup", missing: ["debugging", "accessibility"] });
    t.state.debugging = true;
    await t.s.check(t.chatId);
    expect(t.cards()).toHaveLength(1);
  });
});

describe("the card", () => {
  test("Open Mac Settings: each missing item in turn, the card shrinking, then the agent carries on", async () => {
    const t = setup();
    await t.s.check(t.chatId);
    const id = t.cards()[0]!.id;
    await t.s.act({ messageId: id, action: "open-settings" });
    expect(t.opened).toEqual(["debugging"]);
    t.state.debugging = true;
    await until("the card to show only Accessibility", () => t.card(id).chrome?.missing?.join() === "accessibility");
    await until("Accessibility to open next", () => t.opened.length === 2);
    expect(t.opened).toEqual(["debugging", "accessibility"]);
    expect(t.card(id).done).toBeUndefined();
    t.state.accessibility = true;
    await until("the card to be done", () => t.card(id).done === true);
    expect(t.card(id).chrome).toEqual({ problem: "setup", missing: [], outcome: "ready" });
    expect(t.told).toEqual(["The user set up their Chrome for you. Open the browser now and carry on with their request."]);
  });

  test("only Accessibility missing: it's the one opened", async () => {
    const t = setup();
    t.state.debugging = true;
    await t.s.check(t.chatId);
    await t.s.act({ messageId: t.cards()[0]!.id, action: "open-settings" });
    expect(t.opened).toEqual(["accessibility"]);
  });

  test("Check again: shows what's still missing and stays open; once it's all there, the agent carries on", async () => {
    const t = setup();
    await t.s.check(t.chatId);
    const id = t.cards()[0]!.id;
    t.state.debugging = true;
    await t.s.act({ messageId: id, action: "retry" });
    expect(t.card(id).done).toBeUndefined();
    expect(t.card(id).chrome?.missing).toEqual(["accessibility"]);
    expect(t.told).toEqual([]);
    t.state.accessibility = true;
    await t.s.act({ messageId: id, action: "retry" });
    expect(t.card(id)).toMatchObject({ done: true, chrome: { missing: [], outcome: "ready" } });
    expect(t.told).toEqual(["The user set up their Chrome for you. Open the browser now and carry on with their request."]);
  });

  test("Don't approve: KrewBot's own browser, started fresh, and the agent carries on there", async () => {
    const t = setup();
    await t.s.check(t.chatId);
    const id = t.cards()[0]!.id;
    await t.s.act({ messageId: id, action: "use-own" });
    expect(t.card(id)).toMatchObject({ done: true, chrome: { outcome: "use-own" } });
    expect(t.settings.value.browser).toMatchObject({ engine: "chrome", profile: "fresh" });
    expect(t.told[0]).toContain("use KrewBot's own browser");
  });

  test("a new message closes it, and a walk in progress stops", async () => {
    const t = setup();
    await t.s.check(t.chatId);
    const id = t.cards()[0]!.id;
    await t.s.act({ messageId: id, action: "open-settings" });
    t.s.dismiss(t.chatId);
    expect(t.card(id)).toMatchObject({ done: true, chrome: { outcome: "dismissed" } });
    t.state.debugging = t.state.accessibility = true;
    await stays("the agent being told to carry on", () => t.told.length > 0, 100);
    // The next browser task asks again (with a new card) if it's still needed.
    t.state.accessibility = false;
    await t.s.check(t.chatId);
    expect(t.cards()).toHaveLength(2);
  });
});

test.each([true, false])("moving on during a Chrome check stays final (ready=%s)", async (ready) => {
  const x = setup();
  await x.s.check(x.chatId);
  const messageId = x.cards()[0]!.id;
  x.state.debugging = x.state.accessibility = ready;
  const pending = x.s.act({ messageId, action: "retry" });
  x.s.dismiss(x.chatId);
  await pending;
  expect(x.card(messageId)).toMatchObject({ done: true, chrome: { outcome: "dismissed" } });
  expect(x.told).toEqual([]);
});

test("the setup request is independent of the visible history window", async () => {
  const x = setup();
  await x.s.check(x.chatId);
  for (let i = 0; i < 55; i++) x.chats.addMessage(x.chatId, "agent", [{ type: "text", text: "line" }]);
  await x.s.check(x.chatId);
  expect(x.chats.openCardsIn(x.chatId, ["browser_access"])).toHaveLength(1);
  x.s.dismiss(x.chatId);
  expect(x.chats.openCardsIn(x.chatId, ["browser_access"])).toHaveLength(0);
});
