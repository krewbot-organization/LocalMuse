// A model sometimes passes back a long id shortened ("chat187…" for "iMessage;+;chat187…", or an event's id cut at the
// front), and every call with it is refused. The refusal now names the one id it was shown that fits, when exactly one
// does; the call itself is never made with a guessed id.
import { expect, test } from "bun:test";
import type { Approvals } from "../../src/approvals/approvals.ts";
import type { ChatStore } from "../../src/chats/chat-store.ts";
import type { Connections } from "../../src/connections/connections.ts";
import type { MacAccess } from "../../src/mac/mac-access.ts";
import type { MacBridge } from "../../src/mac/mac-bridge.ts";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { SeenIds } from "../../src/mcp/seen-ids.ts";
import { macTools } from "../../src/mcp/tools/mac.ts";

const GROUP = "iMessage;+;chat187650934412";
const OTHER = "iMessage;+;chat550012938877";
const EVENT = "7F3A21C0-55B2-4E61-9D0A-6B1E2C3D4F50:0A1B2C3D-AAAA-BBBB-CCCC-112233445566";

test("the one shown id a shortened one fits; none when it was shown as is, or several or none fit", () => {
  const seen = new SeenIds();
  seen.note("c", `Family [${GROUP}]\nBook club [${OTHER}]\n- Lunch: 12:00 to 13:00 [Work] (id ${EVENT})`);
  expect(seen.meant("c", "chat187650934412")).toBe(GROUP);
  expect(seen.meant("c", "chat187…")).toBe(GROUP);
  expect(seen.meant("c", "iMessage;+;chat187...4412")).toBe(GROUP);
  expect(seen.meant("c", "0A1B2C3D-AAAA-BBBB-CCCC-112233445566")).toBe(EVENT);
  // Shown as it is, both groups fit, too short, nothing fits, another chat's ids, a calendar's name.
  expect(seen.meant("c", GROUP)).toBeUndefined();
  expect(seen.meant("c", "iMessage;+;chat")).toBeUndefined();
  expect(seen.meant("c", "c…")).toBeUndefined();
  expect(seen.meant("c", "chat999")).toBeUndefined();
  expect(seen.meant("other", "chat187…")).toBeUndefined();
  expect(seen.meant("c", "Work")).toBeUndefined();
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

const chatsList = `Family (Ana, Ben) [${GROUP}] last 2027-01-04 18:00\nBook club (Cy, Dee) [${OTHER}] last 2027-01-03 09:00`;

test("reading or sending to a shortened chat id: refused with the exact id, nothing sent and no card", async () => {
  const { calls, queued, run } = setup((tool, args) =>
    tool === "mac_messages_chats" && !args.chat ? { text: chatsList } : { text: "No chat with that id.", isError: true },
  );
  await run("mac_messages_chats", { limit: 30 });
  const read = await run("mac_messages_read", { chat: "chat187…", limit: 50 });
  expect(read.isError).toBe(true);
  expect(read.text).toContain(`did you mean ${GROUP}?`);
  const send = await run("mac_message_send", { chat: "chat187650934412", text: "On my way" });
  expect(send).toMatchObject({ isError: true });
  expect(send.text).toContain(`did you mean ${GROUP}?`);
  expect(queued).toEqual([]);
  expect(calls.some((c) => c.tool === "mac_message_send")).toBe(false);
  // Every call went out with the id as the model gave it.
  expect(calls.filter((c) => c.args.chat).map((c) => c.args.chat)).toEqual(["chat187…", "chat187650934412"]);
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
  const r = await run("mac_calendar_delete", { id: "0A1B2C3D-AAAA-BBBB-CCCC-112233445566" });
  expect(r.isError).toBe(true);
  expect(r.text).toContain(`did you mean ${EVENT}?`);
});
