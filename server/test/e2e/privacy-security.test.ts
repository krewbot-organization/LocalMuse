// Settings → Privacy & Security and asking for macOS permissions (design §13, decisions of 2026-11-15), end
// to end with a scripted model. The Mac app is played by a client that registers and answers mac.call the
// way the app does: its permissions list, the tools (which say what they need instead of running when macOS
// hasn't granted it), and notifications.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { LocalMuseClient } from "../../src/client/client.ts";
import { LOGIN_ITEM_AFTER } from "../../src/mac/mac-access.ts";
import type { MacPermission, MacPermissionState, Message } from "../../src/protocol/models.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
let phone: LocalMuseClient;
/** The played Mac's permission states, by id. */
const states: Record<string, MacPermissionState> = {};
/** A full list to answer with instead of the states (or a broken answer). */
let raw: { text: string; isError?: boolean } | undefined;
const notified: Array<Record<string, unknown>> = [];
const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });

const row = (id: string, state: MacPermissionState): MacPermission => ({
  id,
  name: id,
  purpose: `What ${id} is for.`,
  state,
  howTo: `System Settings → Privacy & Security → ${id} → KrewBot.`,
  ...(state === "not-asked" ? { canRequest: true } : {}),
});

const NEEDS: Record<string, string> = { mac_notes_search: "automation-notes", mac_window_screenshot: "screen-recording" };

beforeAll(async () => {
  t = await startTestServer();
  const devices = t.app.services.devices as unknown as {
    addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string }>;
  };
  phone = await t.connect(t.baseUrl, (await devices.addDevice("Lee's iPhone", "iphone", false)).token);
  t.host.onEvent((e) => {
    if (e.type !== "mac.call") return;
    const answer = (r: { text: string; isError?: boolean; needs?: string }) =>
      void t.host.call("mac.result", { callId: e.callId, ...(r as { text: string }) });
    if (e.tool === "mac_permissions") {
      if (raw) return answer(raw);
      const ids = (e.args.ids as string[] | undefined) ?? Object.keys(states);
      return answer({ text: JSON.stringify(ids.filter((id) => states[id]).map((id) => row(id, states[id]!))) });
    }
    if (e.tool === "mac_notify") {
      notified.push(e.args);
      return answer({ text: "shown" });
    }
    // A tool checks its permission first and doesn't run without it (no macOS prompt mid-task).
    const needs = NEEDS[e.tool];
    if (needs && states[needs] !== "on") return answer({ text: `needs ${needs}`, isError: true, needs } as never);
    answer({ text: `ran ${e.tool}` });
  });
}, 30_000);
afterAll(async () => {
  phone?.close();
  await t?.stop();
}, 30_000);

const register = (tools: string[]) => t.host.call("mac.register", { tools });
const accessCards = async (kind: string) =>
  (await phone.call("messages.list", { chatId: t.mainChatId })).messages.filter((m) =>
    m.parts.some((p) => p.type === "card" && p.card === "mac_access" && p.access?.kind === kind),
  );
const card = (m: Message) => m.parts[0] as Extract<Message["parts"][number], { type: "card" }>;

describe("the Mac's permissions", () => {
  test("with no Mac app connected, the list says so", async () => {
    expect(await phone.call("mac.permissions", {})).toEqual({ connected: false, permissions: [] });
  });

  test("the iPhone sees what the Mac app reads, as it reads it, with how to change each", async () => {
    await register(["mac_permissions"]);
    Object.assign(states, { accessibility: "on", contacts: "not-asked" });
    expect(await phone.call("mac.permissions", {})).toEqual({
      connected: true,
      permissions: [row("accessibility", "on"), row("contacts", "not-asked")],
    });
    states.contacts = "on";
    expect((await phone.call("mac.permissions", {})).permissions[1]).toEqual(row("contacts", "on"));
  });

  test("a list that doesn't fit the schema, or a failed read, shows nothing rather than something wrong", async () => {
    raw = { text: JSON.stringify([{ id: "x", name: "X", purpose: "y", howTo: "z", state: "maybe" }]) };
    expect(await phone.call("mac.permissions", {})).toEqual({ connected: true, permissions: [] });
    raw = { text: "not json" };
    expect(await phone.call("mac.permissions", {})).toEqual({ connected: true, permissions: [] });
    raw = { text: "boom", isError: true };
    expect(await phone.call("mac.permissions", {})).toEqual({ connected: true, permissions: [] });
    raw = undefined;
  });

  test("an older Mac app that can't list them counts as no list", async () => {
    await register(["mac_contacts_search"]);
    expect(await phone.call("mac.permissions", {})).toEqual({ connected: false, permissions: [] });
  });
});

describe("a tool that needs a permission asks with a card, and the task carries on once it's allowed", () => {
  test("Notes: a card instead of macOS's prompt; Check again; Remind me on my Mac; then it's on", async () => {
    await register(["mac_permissions", "mac_notify", "mac_notes_search", "mac_window_screenshot"]);
    states["automation-notes"] = "not-asked";
    t.fake.enqueue({ tools: [tool("mac_notes_search", { query: "trip" })] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    const stopped = textOf(await t.ask(t.mainChatId, "find my trip notes"));
    expect(stopped).toContain("Stopped: this needs permission to control Notes");
    expect(stopped).toContain("You'll be told when it's on");
    const [m] = await accessCards("automation-notes");
    expect(card(m!)).toMatchObject({ card: "mac_access", access: { kind: "automation-notes" } });
    expect(card(m!).done).toBeUndefined();

    // Check again from the iPhone: still not asked; the card says so on every device.
    const checked = (await phone.call("mac.access", { messageId: m!.id, action: "check" })).message;
    expect(card(checked)).toMatchObject({ access: { state: "not-asked" } });
    expect(card(checked).done).toBeUndefined();
    // Only the Mac can grant it: the iPhone reminds it.
    await phone.call("mac.access", { messageId: m!.id, action: "remind" });
    expect(notified.at(-1)).toMatchObject({ title: "Let KrewBot use Notes?", chatId: t.mainChatId });

    // The user allows it on the Mac; Check again finds it on and the agent carries on by itself.
    states["automation-notes"] = "on";
    t.fake.enqueue(
      (req) => {
        expect(req.lastUser).toContain("The user allowed permission to control Notes");
        return { tools: [tool("mac_notes_search", { query: "trip" })] };
      },
      (req) => ({ text: req.toolResults.at(-1)!.text }),
    );
    const resumed = t.host.waitFor(
      (e) =>
        e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).startsWith("ran mac_notes_search\n(Ran on "),
      60_000,
    );
    const done = (await t.host.call("mac.access", { messageId: m!.id, action: "check" })).message;
    expect(card(done)).toMatchObject({ done: true, access: { state: "on" } });
    await resumed;
    await t.app.services.turns.idle(t.mainChatId);
  }, 60_000);

  test("the server watches an open card: granted in System Settings, it resumes with no button pressed", async () => {
    states["screen-recording"] = "off";
    // The first screenshot asks (security review 2026-12-06): the user allows it with Always, and the agent's call
    // again meets macOS's permission, with its card.
    t.fake.enqueue({ tools: [tool("mac_window_screenshot", {})] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    await t.ask(t.mainChatId, "look at my screen");
    const ask = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.kind === "mac-screenshot")!;
    expect(ask).toMatchObject({ offersAlways: true });
    t.fake.enqueue({ tools: [tool("mac_window_screenshot", {})] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    await t.host.call("approvals.decide", { id: ask.id, decision: "approve", always: true });
    const deadlineCard = Date.now() + 30_000;
    while (!(await accessCards("screen-recording")).length && Date.now() < deadlineCard) await Bun.sleep(200);
    await t.app.services.turns.idle(t.mainChatId);
    // A new message moves on from the open card (decisions of 2026-11-17); the need asked again gets a fresh
    // one, and only one is ever open.
    t.fake.enqueue({ tools: [tool("mac_window_screenshot", {})] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    await t.ask(t.mainChatId, "look again");
    const cards = await accessCards("screen-recording");
    expect(cards.map((m) => card(m).skipped ?? false)).toEqual([true, false]);

    t.fake.enqueue((req) => {
      expect(req.lastUser).toContain("The user allowed Screen Recording");
      return { text: "Looking now." };
    });
    states["screen-recording"] = "on";
    const deadline = Date.now() + 10_000;
    while (!card((await accessCards("screen-recording")).at(-1)!).done && Date.now() < deadline) await Bun.sleep(200);
    expect(card((await accessCards("screen-recording")).at(-1)!)).toMatchObject({ done: true });
    await t.app.services.turns.idle(t.mainChatId);
  }, 60_000);

  test("Remind me on my Mac works for the cards only the Mac can finish: Chrome's setup and a cookie import", async () => {
    await register(["mac_permissions", "mac_notify"]);
    const chats = t.app.services.chats;
    const chrome = chats.addMessage(t.mainChatId, "system", [{ type: "card", card: "browser_access", chrome: { problem: "not-allowed" } }]);
    await phone.call("mac.access", { messageId: chrome.id, action: "remind" });
    expect(notified.at(-1)).toMatchObject({ title: "Let your assistant use Chrome", chatId: t.mainChatId });
    const cookies = chats.addMessage(t.mainChatId, "system", [
      { type: "card", card: "cookie_import", cookies: { browser: "chrome", site: "example.com", reason: "To read your orders." } },
    ]);
    await phone.call("mac.access", { messageId: cookies.id, action: "remind" });
    expect(notified.at(-1)).toMatchObject({ title: "Import cookies?", body: "To read your orders. Open KrewBot to import them." });
    // Not now, from either device: the card is done and declined.
    t.fake.enqueue(() => ({ text: "Okay." }));
    const { message } = await phone.call("cards.decline", { messageId: cookies.id });
    expect(card(message)).toMatchObject({ done: true, declined: true });
    await t.app.services.turns.idle(t.mainChatId);
  }, 30_000);

  test("Don't allow: the card is declined everywhere and the agent is told not to ask again", async () => {
    states["automation-notes"] = "off";
    t.fake.enqueue({ tools: [tool("mac_request_access", { kind: "automation-notes", reason: "To keep your notes tidy" })] }, () => ({
      text: "Asked.",
    }));
    await t.ask(t.mainChatId, "tidy my notes");
    const m = (await accessCards("automation-notes")).at(-1)!;
    expect(card(m)).toMatchObject({ access: { kind: "automation-notes", reason: "To keep your notes tidy" } });
    t.fake.enqueue((req) => {
      expect(req.lastUser).toContain('The user said "not now" to allowing that on their Mac');
      return { text: "Okay." };
    });
    const { message } = await phone.call("cards.decline", { messageId: m.id });
    expect(card(message)).toMatchObject({ done: true, declined: true });
    await t.app.services.turns.idle(t.mainChatId);
    await expect(phone.call("mac.access", { messageId: m.id, action: "check" })).rejects.toThrow("already done");
  }, 60_000);
});

describe("Start at login", () => {
  const userMessages = () => (t.app.services.db.query("SELECT COUNT(*) AS n FROM messages WHERE author = 'user'").get() as { n: number }).n;

  test(`is offered once, after the user's ${LOGIN_ITEM_AFTER}th message, and never again after Not now`, async () => {
    states["login-item"] = "off";
    // Earlier messages, in another chat too: every chat counts.
    const other = (await phone.call("chats.create", { title: "Other" })).chat.id;
    while (userMessages() < LOGIN_ITEM_AFTER - 2) t.app.services.chats.addMessage(other, "user", [{ type: "text", text: "hi" }]);
    t.fake.enqueue(() => ({ text: "Hello." }));
    await t.ask(t.mainChatId, `message ${LOGIN_ITEM_AFTER - 1}`);
    expect(await accessCards("login-item")).toHaveLength(0);

    t.fake.enqueue(() => ({ text: "Hello again." }));
    await t.ask(t.mainChatId, `message ${LOGIN_ITEM_AFTER}`);
    const deadline = Date.now() + 5000;
    while (!(await accessCards("login-item")).length && Date.now() < deadline) await Bun.sleep(100);
    const [m] = await accessCards("login-item");
    expect(card(m!)).toMatchObject({ access: { kind: "login-item" } });

    // Not now: done, and nothing for the agent (it didn't ask).
    const before = (await phone.call("messages.list", { chatId: t.mainChatId })).messages.length;
    await phone.call("cards.decline", { messageId: m!.id });
    await Bun.sleep(200);
    expect((await phone.call("messages.list", { chatId: t.mainChatId })).messages.length).toBe(before);

    t.fake.enqueue(() => ({ text: "Sure." }));
    await t.ask(t.mainChatId, "one more");
    await Bun.sleep(300);
    expect(await accessCards("login-item")).toHaveLength(1);
  }, 60_000);
});

describe("keeping the Mac awake", () => {
  const file = () => JSON.parse(readFileSync(join(t.dirs.dataDir, "settings.json"), "utf8")) as { power?: unknown };

  test("both are off by default", async () => {
    expect((await t.host.call("server.info", {})).power).toEqual({ keepAwake: false, keepDiskAwake: false });
  });

  test("the iPhone turns them on, into settings.json, and the Mac hears it", async () => {
    const updates: unknown[] = [];
    const off = t.host.onEvent((e) => void (e.type === "server.updated" && updates.push(e.info.power)));
    const { info } = await phone.call("settings.setPower", { keepAwake: true });
    expect(info.power).toEqual({ keepAwake: true, keepDiskAwake: false });
    expect(file().power).toEqual({ keepAwake: true });
    expect((await phone.call("settings.setPower", { keepDiskAwake: true })).info.power).toEqual({ keepAwake: true, keepDiskAwake: true });
    expect((await t.host.call("settings.setPower", { keepAwake: false })).info.power).toEqual({ keepAwake: false, keepDiskAwake: true });
    await Bun.sleep(50);
    off();
    expect(updates.at(-1)).toEqual({ keepAwake: false, keepDiskAwake: true });
    expect(file().power).toEqual({ keepAwake: false, keepDiskAwake: true });
  });
});
