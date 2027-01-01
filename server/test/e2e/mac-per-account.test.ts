// Mac tools run on the asker's own Mac (security #15, #27; UX review item 15): on a hosted assistant the owner's
// and a guest's Macs are kept apart, one per Apple account, so no one's Mac tool call reaches another person's Mac.
// A Mac that registers no tools hasn't let this assistant use it: the chat asks for its switch. Scheduled runs use
// the Mac of whoever made the task.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import type { LocalMuseClient } from "../../src/client/client.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const OWNER_OH = "o".repeat(43);
const GUEST_OH = "g".repeat(43);
let t: TestServer;
let ownerMac: LocalMuseClient;
let guestMac: LocalMuseClient;
let guestPhone: LocalMuseClient;
const ran: Array<{ mac: string; tool: string }> = [];

type Devices = {
  addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string; device: { id: string } }>;
  setAccount(id: string, a: { oh: string; joinedVia: "invite" }): unknown;
};

async function device(name: string, platform: string, oh: string): Promise<LocalMuseClient> {
  const devices = t.app.services.devices as unknown as Devices;
  const { token, device } = await devices.addDevice(name, platform, false);
  devices.setAccount(device.id, { oh, joinedVia: "invite" });
  return t.connect(t.baseUrl, token);
}

/** Plays a Mac app: answers each mac.call, saying which Mac ran it. */
function actAsMac(c: LocalMuseClient, mac: string) {
  c.onEvent((e) => {
    if (e.type !== "mac.call") return;
    ran.push({ mac, tool: e.tool });
    // An event asked for by its id (before changing or deleting it): one of the person's own.
    const text =
      e.tool === "mac_calendar_events" && e.args.id
        ? JSON.stringify({
            title: "Dentist",
            start: "2027-03-04T10:00:00Z",
            end: "2027-03-04T11:00:00Z",
            allDay: false,
            calendar: "Home",
            repeats: false,
            guests: [],
          })
        : `${mac} ran ${e.tool}`;
    void c.call("mac.result", { callId: e.callId, text });
  });
}

const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });

/** Sends from `c` and waits for the reply. */
async function askFrom(c: LocalMuseClient, text: string) {
  const { message } = await c.call("messages.send", { chatId: t.mainChatId, text });
  await t.app.services.turns.idle(t.mainChatId);
  const list = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages;
  return list.slice(list.findIndex((m) => m.id === message.id)).findLast((m) => m.author === "agent")!;
}

beforeAll(async () => {
  t = await startTestServer();
  // Hosted, on the owner's account (as a policy would say).
  (t.app.services.account as unknown as { d: { hosted: () => { ownerHash: string } } }).d.hosted = () => ({ ownerHash: OWNER_OH });
  // Sam is a guest on it (a removed guest's approvals run nothing).
  t.app.services.db
    .query("INSERT INTO account_trust (oh, role, set_at) VALUES (?, 'guest', ?)")
    .run(GUEST_OH, Math.floor(Date.now() / 1000));
  ownerMac = await device("Lee's Mac", "mac", OWNER_OH);
  guestMac = await device("Sam's Mac", "mac", GUEST_OH);
  guestPhone = await device("Sam's iPhone", "iphone", GUEST_OH);
  actAsMac(ownerMac, "Lee's Mac");
  actAsMac(guestMac, "Sam's Mac");
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

describe("Mac tools per Apple account", () => {
  test("each person's request runs on their own Mac, whichever registered last, and says which Mac", async () => {
    await ownerMac.call("mac.register", { tools: ["mac_contacts_search"] });
    // The guest's Mac comes last: it used to take over the owner's Mac tools.
    await guestMac.call("mac.register", { tools: ["mac_contacts_search"] });

    t.fake.enqueue({ tools: [tool("mac_contacts_search", { query: "Mom" })] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    const owners = textOf(await t.ask(t.mainChatId, "find Mom"));
    expect(owners).toBe("Lee's Mac ran mac_contacts_search\n(Ran on Lee's Mac.)");

    t.fake.enqueue({ tools: [tool("mac_contacts_search", { query: "Dad" })] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    const guests = textOf(await askFrom(guestPhone, "find Dad"));
    expect(guests).toBe("Sam's Mac ran mac_contacts_search\n(Ran on Sam's Mac.)");
    expect(ran).toEqual([
      { mac: "Lee's Mac", tool: "mac_contacts_search" },
      { mac: "Sam's Mac", tool: "mac_contacts_search" },
    ]);
  }, 90_000);

  test("the owner approving a guest's card runs it on the guest's Mac, though the owner wrote since", async () => {
    await ownerMac.call("mac.register", { tools: ["mac_contacts_search", "mac_window_screenshot"] });
    await guestMac.call("mac.register", { tools: ["mac_contacts_search", "mac_window_screenshot"] });
    ran.length = 0;
    t.fake.enqueue({ tools: [tool("mac_window_screenshot", {})] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    expect(textOf(await askFrom(guestPhone, "screenshot my window"))).toContain("needs the user's approval");
    const card = (await t.host.call("approvals.list", { status: "pending" })).approvals.find((a) => a.tool === "mac_window_screenshot")!;
    t.fake.enqueue({ text: "Hi Lee." });
    await t.ask(t.mainChatId, "hi");
    t.fake.enqueue({ tools: [tool("mac_window_screenshot", {})] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    await t.host.call("approvals.decide", { id: card.id, decision: "approve" });
    await t.app.services.turns.idle(t.mainChatId);
    expect(ran).toEqual([{ mac: "Sam's Mac", tool: "mac_window_screenshot" }]);
  }, 90_000);

  // A model that lists only the core deletes through run_tool: the card, whose it is and whose Mac runs it are the same
  // as a direct call's.
  test("a guest's delete through run_tool asks with the same card as a direct one, and runs on the guest's Mac", async () => {
    await ownerMac.call("mac.register", { tools: ["mac_calendar_events", "mac_calendar_delete"] });
    await guestMac.call("mac.register", { tools: ["mac_calendar_events", "mac_calendar_delete"] });
    const card = async () => {
      const all = (await t.host.call("approvals.list", { status: "pending" })).approvals;
      return all.find((a) => a.tool === "mac_calendar_delete")!;
    };
    t.fake.enqueue({ tools: [tool("mac_calendar_delete", { id: "E1" })] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    expect(textOf(await askFrom(guestPhone, "cancel the dentist"))).toContain("needs the user's approval");
    const direct = await card();
    await t.host.call("approvals.decide", { id: direct.id, decision: "reject" });
    await t.app.services.turns.idle(t.mainChatId);

    ran.length = 0;
    t.fake.enqueue({ tools: [tool("run_tool", { name: "mac_calendar_delete", input: { id: "E1" } })] }, (req) => ({
      text: req.toolResults.at(-1)!.text,
    }));
    expect(textOf(await askFrom(guestPhone, "cancel the dentist"))).toContain("needs the user's approval");
    const through = await card();
    expect(ran.filter((r) => r.tool === "mac_calendar_delete")).toEqual([]);
    const same = ({ id: _i, createdAt: _c, expiresAt: _e, status: _s, ...rest }: typeof direct) => rest;
    expect(same(through)).toEqual(same(direct));
    t.fake.enqueue({ tools: [tool("run_tool", { name: "mac_calendar_delete", input: { id: "E1" } })] }, (req) => ({
      text: req.toolResults.at(-1)!.text,
    }));
    await t.host.call("approvals.decide", { id: through.id, decision: "approve" });
    await t.app.services.turns.idle(t.mainChatId);
    expect(ran.filter((r) => r.tool === "mac_calendar_delete")).toEqual([{ mac: "Sam's Mac", tool: "mac_calendar_delete" }]);
  }, 90_000);

  test("a guest allowing their Mac from its card carries on on the guest's Mac, though the chat's turn moved on", async () => {
    await guestMac.call("mac.register", { tools: [] });
    ran.length = 0;
    t.fake.enqueue({ tools: [tool("mac_contacts_search", { query: "Dad" })] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    expect(textOf(await askFrom(guestPhone, "find Dad"))).toContain("this needs the user's OK on their Mac");
    const card = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
      m.parts.some((p) => p.type === "card" && p.card === "mac_access" && !p.done),
    )!;
    // The chat's turn has since been the owner's (a message would skip the card: set it directly).
    t.app.services.chats.setAsker(t.mainChatId, "");
    t.fake.enqueue({ tools: [tool("mac_contacts_search", { query: "Dad" })] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    await guestMac.call("mac.register", { tools: ["mac_contacts_search", "mac_window_screenshot"], messageId: card.id });
    await t.app.services.turns.idle(t.mainChatId);
    expect(ran).toEqual([{ mac: "Sam's Mac", tool: "mac_contacts_search" }]);
  }, 90_000);

  test("a guest whose Mac isn't connected is told so; the owner's Mac is never used for them", async () => {
    guestMac.close();
    await Bun.sleep(200);
    ran.length = 0;
    t.fake.enqueue({ tools: [tool("mac_contacts_search", { query: "Dad" })] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    expect(textOf(await askFrom(guestPhone, "find Dad"))).toContain("Your Mac isn't connected");
    expect(ran).toEqual([]);
  }, 90_000);

  test("a Mac that hasn't let the assistant use it gets a card asking for its switch; allowing it carries on", async () => {
    // The owner's Mac with "Let <name> use this Mac" off registers no tools.
    await ownerMac.call("mac.register", { tools: [] });
    t.fake.enqueue({ tools: [tool("mac_contacts_search", { query: "Mom" })] }, (req) => ({ text: req.toolResults.at(-1)!.text }));
    expect(textOf(await t.ask(t.mainChatId, "find Mom"))).toContain("this needs the user's OK on their Mac");
    const card = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
      m.parts.some((p) => p.type === "card" && p.card === "mac_access"),
    )!;
    expect(card.parts[0]).toMatchObject({
      card: "mac_access",
      access: { kind: "this-mac", reason: expect.stringContaining("This Mac hasn't allowed") },
    });
    t.fake.enqueue((req) => {
      expect(req.lastUser).toContain("The user let their Mac be used");
      return { text: "Carrying on." };
    });
    await ownerMac.call("mac.register", { tools: ["mac_contacts_search"], messageId: card.id });
    await t.app.services.turns.idle(t.mainChatId);
    const done = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.find((m) => m.id === card.id)!;
    expect(done.parts[0]).toMatchObject({ done: true });
  }, 90_000);

  test("a scheduled task's runs use its maker's Mac; other workers their chat's asker's", () => {
    const { chats, schedules } = t.app.services;
    const chat = chats.create("Sam's chat").id;
    chats.setAsker(chat, GUEST_OH);
    const s = schedules.create({
      kind: "task",
      title: "Check texts",
      prompt: "check",
      chatId: chat,
      timeZone: "UTC",
      when: { at: new Date(Date.now() + 3_600_000).toISOString().slice(0, 16) },
    });
    // Someone else writes in the chat afterwards: the task's runs still use the guest's Mac.
    chats.setAsker(chat, "");
    expect(chats.askerOf(chats.createWorker(chat, "run", { scheduleId: s.id }).id)).toBe(GUEST_OH);
    expect(chats.askerOf(chats.createWorker(chat, "helper").id)).toBe("");
    schedules.delete(s.id);
  });
});
