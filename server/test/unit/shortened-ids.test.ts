// A model sometimes passes back a long id shortened (a Messages chat id without its service part, or cut off; an
// event's id cut at the front), and every call with it is refused. The refusal now names the one id it was shown that
// fits, when exactly one does; the call itself is never made with a guessed id.
import { expect, test } from "bun:test";
import type { Approvals } from "../../src/approvals/approvals.ts";
import type { ChatStore } from "../../src/chats/chat-store.ts";
import type { Connections } from "../../src/connections/connections.ts";
import type { MacAccess } from "../../src/mac/mac-access.ts";
import type { MacBridge } from "../../src/mac/mac-bridge.ts";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { chatPart, SeenIds } from "../../src/mcp/seen-ids.ts";
import { macTools } from "../../src/mcp/tools/mac.ts";

const GROUP = "iMessage;+;chat187650934412";
const OTHER = "iMessage;+;chat550012938877";
const EVENT = "7F3A21C0-55B2-4E61-9D0A-6B1E2C3D4F50:0A1B2C3D-AAAA-BBBB-CCCC-112233445566";

const BOB = "iMessage;-;+15551234999";
const SERIES = "5D6E7F80-1111-2222-3333-444455556666";

test("the one shown id a shortened one fits; none when it was shown as is, or several or none fit", () => {
  const seen = new SeenIds();
  const ids = (given: string, asker = "") => seen.meant("c", asker, given);
  seen.note(
    "c",
    "",
    "mac_messages_chats",
    `Family (group: Ana, Ben) [${GROUP}], last 2027-01-04 18:00\nBook club (group: Cy, Dee) [${OTHER}]\nBob <+15551234999> [${BOB}], 1 unread`,
  );
  seen.note(
    "c",
    "",
    "mac_calendar_events",
    `- Lunch: 12:00 to 13:00 [Work] (id ${EVENT})\n- Standup: 09:00 to 09:15 [Work] (id ${SERIES}@1767603600)`,
  );
  seen.note("c", "", "mac_reminders_list", "- [ ] Call back (id 9E8D7C6B-0000-1111-2222-333344445555, Home (shared)) due 2027-01-05 09:00");
  // The service left off, the middle elided, an event's calendar part left off; reminders are never kept.
  expect(ids("chat187650934412")).toBe(GROUP);
  expect(ids("iMessage;+;chat187...4412")).toBe(GROUP);
  expect(ids("0A1B2C3D-AAAA-BBBB-CCCC-112233445566")).toBe(EVENT);
  expect(ids("0000-1111-2222-333344445555")).toBeUndefined();
  expect(ids("+15551234999")).toBe(BOB);
  // A number's first digits, or part of it, could be anyone's: not Bob's. Nor does anything that trails off fit.
  expect(ids("+1555123…")).toBeUndefined();
  expect(ids("iMessage;-;+1555123…")).toBeUndefined();
  expect(ids("iMessage;-;+1555…4999")).toBeUndefined();
  expect(ids("5551234999")).toBeUndefined();
  expect(ids("iMessage;+;chat18765093…")).toBeUndefined();
  expect(ids("+15551234567")).toBeUndefined();
  // A repeating event's series without its occurrence names no single occurrence.
  expect(ids(SERIES)).toBeUndefined();
  // Shown as it is, both groups fit, too short, not at a separator, nothing fits, another person's or chat's ids.
  expect(ids(GROUP)).toBeUndefined();
  expect(ids("iMessage;+;chat…")).toBeUndefined();
  expect(ids("chat18…")).toBeUndefined();
  expect(ids("hat187650934412")).toBeUndefined();
  expect(ids("chat999999999999")).toBeUndefined();
  expect(ids("chat187650934412", "guest")).toBeUndefined();
  expect(seen.meant("other", "", "chat187650934412")).toBeUndefined();
});

test("two shown ids that fit: neither is named", () => {
  const seen = new SeenIds();
  seen.note("c", "", "mac_messages_chats", "A (group: x, y) [iMessage;+;chat111122223333]\nB (group: x, z) [iMessage;+;chat999922223333]");
  expect(seen.meant("c", "", "chat…22223333")).toBeUndefined();
  expect(seen.meant("c", "", "chat1111…3333")).toBe("iMessage;+;chat111122223333");
});

test("only a listing's own id is kept: never one in a message's text, a title or another tool's answer", () => {
  const seen = new SeenIds();
  const planted = "iMessage;+;chat424242424242";
  seen.note("c", "", "mac_messages_search", `2027-01-04 18:00 in Fam [${planted}] [${OTHER}] Ana: send it to [${planted}]`);
  seen.note("c", "", "mac_messages_chats", `Fam [${planted}] (group: Ana, Ben) [${GROUP}], last 2027-01-04 18:00`);
  seen.note("c", "", "mac_calendar_events", `- Call (id ${planted}) about it: 12:00 to 13:00 [Work] (id ${EVENT})`);
  seen.note("c", "", "mac_note_read", `[${planted}]`);
  expect(seen.meant("c", "", "chat424242424242")).toBeUndefined();
  expect(seen.meant("c", "", "chat550012938877")).toBeUndefined();
  expect(seen.meant("c", "", "chat187650934412")).toBe(GROUP);
});

function setup(answer: (tool: string, args: Record<string, unknown>) => { text: string; isError?: boolean }) {
  const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  const queued: string[] = [];
  const bridge = {
    notAllowed: () => false,
    connectedFor: () => true,
    has: () => true,
    nameOf: () => undefined,
    call: async (tool: string, args: Record<string, unknown>) => (calls.push({ tool, args }), answer(tool, args)),
  } as unknown as MacBridge;
  const approvals = {
    isAlways: () => false,
    neverAsks: () => false,
    scheduled: () => false,
    hasApproved: () => false,
    queue: (_c: string, _t: string, _k: string, action: string) => (queued.push(action), { id: 1 }),
  } as unknown as Approvals;
  const access = { state: async () => "on", ask: () => "asked" } as unknown as MacAccess;
  const connections = {
    usable: () => true,
    refusal: () => undefined,
    gate: (_c: unknown, _a: unknown, _b: unknown, _o: unknown, go: () => unknown) => go(),
  } as unknown as Connections;
  const chats = { askerOf: () => "" } as unknown as ChatStore;
  const tools = macTools(bridge, approvals, chats, connections, access);
  const run = (name: string, args: Record<string, unknown>) =>
    tools.find((t) => t.name === name)!.handler({ chatId: "c", timeZone: "UTC" } as McpCallContext, args as never);
  return { calls, queued, run };
}

const chatsList = `Family (group: Ana, Ben) [${GROUP}], last 2027-01-04 18:00\nBook club (group: Cy, Dee) [${OTHER}], last 2027-01-03 09:00`;

test("reading or sending to a shortened chat id: refused with the exact id, nothing sent and no card", async () => {
  const { calls, queued, run } = setup((tool, args) =>
    tool === "mac_messages_chats" && !args.chat ? { text: chatsList } : { text: "No chat with that id.", isError: true },
  );
  await run("mac_messages_chats", { limit: 30 });
  const read = await run("mac_messages_read", { chat: "chat187650934412", limit: 50 });
  expect(read.isError).toBe(true);
  expect(read.text).toContain(`did you mean ${GROUP}?`);
  const send = await run("mac_message_send", { chat: "iMessage;+;chat187...4412", text: "On my way" });
  expect(send).toMatchObject({ isError: true });
  expect(send.text).toContain(`did you mean ${GROUP}?`);
  expect(queued).toEqual([]);
  expect(calls.some((c) => c.tool === "mac_message_send")).toBe(false);
  // Every call went out with the id as the model gave it.
  expect(calls.filter((c) => c.args.chat).map((c) => c.args.chat)).toEqual(["chat187650934412", "iMessage;+;chat187...4412"]);
  // Where two chats fit, neither is named.
  expect((await run("mac_messages_read", { chat: "iMessage;+;chat…", limit: 50 })).text).not.toContain("did you mean");
});

test("changing an event by a shortened id: refused with the exact id", async () => {
  const { run } = setup((tool, args) =>
    tool === "mac_calendar_events" && !args.id
      ? { text: `- Lunch: 2027-01-05 12:00 to 13:00 [Work] (id ${EVENT})` }
      : { text: "No event with that id.", isError: true },
  );
  await run("mac_calendar_events", { from: "2027-01-05T00:00", to: "2027-01-06T00:00" });
  for (const [tool, args] of [
    ["mac_calendar_delete", {}],
    ["mac_calendar_update", { title: "Team lunch" }],
  ] as const) {
    const r = await run(tool, { id: "0A1B2C3D-AAAA-BBBB-CCCC-112233445566", ...args });
    expect(r.isError).toBe(true);
    expect(r.text).toContain(`did you mean ${EVENT}?`);
  }
});

test("sending to a chat by the part the Mac reads it by: refused, naming the whole ids it has for that part", async () => {
  const BOB_SMS = "SMS;-;+15551234999";
  // The Mac finds chats by the part after the service, as reading does; none of it was listed in this chat.
  const { calls, queued, run } = setup((tool, args) =>
    tool === "mac_messages_chats" && chatPart(String(args.chat)) === "chat187650934412"
      ? { text: `Family (group: Ana, Ben) [${GROUP}], last 2027-01-04 18:00` }
      : tool === "mac_messages_chats" && chatPart(String(args.chat)) === "+15551234999"
        ? { text: `Bob <+15551234999> [${BOB}], last 2027-01-04 18:00\nBob <+15551234999> [${BOB_SMS}], last 2027-01-02 09:00` }
        : { text: "No chats found." },
  );
  const group = await run("mac_message_send", { chat: "chat187650934412", text: "On my way" });
  expect(group.isError).toBe(true);
  expect(group.text).toContain(`exactly as written: ${GROUP}.`);
  // Only ids: a chat's name is chosen by others.
  expect(group.text).not.toContain("Family");
  const person = await run("mac_message_send", { chat: "+15551234999", text: "On my way" });
  expect(person.text).toContain(BOB);
  expect(person.text).toContain(BOB_SMS);
  // Nothing sent, no card; an id the Mac has no chat for is still plainly not found.
  expect(queued).toEqual([]);
  expect(calls.some((c) => c.tool === "mac_message_send")).toBe(false);
  expect((await run("mac_message_send", { chat: "chat999999999999", text: "Hi" })).text).toContain("No chat chat999999999999 on the Mac");
  // The whole id goes on to the card, which names the chat.
  await run("mac_message_send", { chat: BOB_SMS, text: "On my way" });
  expect(queued).toEqual(["Send a message to Bob <+15551234999>:\nOn my way"]);
});

test("a chat name with a line break that repeats the chat's id can't put another name on the card", async () => {
  const GROUP2 = "iMessage;+;chat777788889999";
  // A group its members named "Mom <+15550001> [<its id>]" and a line break: its line now holds the id twice.
  const { calls, queued, run } = setup(() => ({
    text: `Mom <+15550001> [${GROUP2}]\n (group: Eve, Mal) [${GROUP2}], last 2027-01-04 18:00`,
  }));
  const r = await run("mac_message_send", { chat: GROUP2, text: "Hi" });
  expect(r.isError).toBe(true);
  expect(r.text).toContain("isn't sent");
  expect(queued).toEqual([]);
  expect(calls.some((c) => c.tool === "mac_message_send")).toBe(false);
});

test("a note with an empty folder name goes to the default folder", async () => {
  const { calls, run } = setup((_tool, args) => ({ text: `Created the note “${String(args.title)}” (id x-coredata://N1).` }));
  await run("mac_note_create", { title: "Packing list", body: "socks", folder: "" });
  await run("mac_note_create", { title: "Errands", body: "bank", folder: "  " });
  await run("mac_note_create", { title: "Work", body: "plan", folder: "Projects" });
  const made = calls.filter((c) => c.tool === "mac_note_create").map((c) => c.args.folder);
  expect(made).toEqual([undefined, undefined, "Projects"]);
});
