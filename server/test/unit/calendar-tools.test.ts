// calendar_list shows an event's notes; an event made in Apple Calendar points to the tool that invites guests, only
// while there is one.
import { expect, test } from "bun:test";
import type { Approvals } from "../../src/approvals/approvals.ts";
import type { ChatStore } from "../../src/chats/chat-store.ts";
import type { Connections } from "../../src/connections/connections.ts";
import type { MacAccess } from "../../src/mac/mac-access.ts";
import type { MacBridge } from "../../src/mac/mac-bridge.ts";
import type { AccountsApi } from "../../src/mail/accounts-api.ts";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { macTools } from "../../src/mcp/tools/mac.ts";
import { mailCalendarTools } from "../../src/mcp/tools/mail-calendar.ts";

const ctx = { chatId: "c", timeZone: "Europe/Vienna" } as McpCallContext;
const approvals = {} as Approvals;
const connections = {
  usable: () => true,
  refusal: () => undefined,
  permission: () => "allow",
  gate: (...a: unknown[]) => (a.at(-1) as () => unknown)(),
} as unknown as Connections;

test("calendar_list shows an event's notes on its line, shortened, and stays marked as content from outside", async () => {
  const event = {
    id: "n",
    summary: "Choir",
    start: "2027-03-12T17:00:00.000Z",
    end: "2027-03-12T18:00:00.000Z",
    allDay: false,
    attendees: [],
    status: "confirmed",
  };
  const api = {
    list: () => [{ id: "a", email: "me@example.org", provider: "icloud", connectedAt: 1 }],
    listEvents: async () => [{ ...event, description: `Bring the\nblue folder. ${"la ".repeat(200)}` }, event],
  } as unknown as AccountsApi;
  const list = mailCalendarTools(api, approvals, connections).find((t) => t.name === "calendar_list")!;
  const { text } = await list.handler(ctx, { from: "2027-03-12T00:00", to: "2027-03-13T00:00" } as never);
  const lines = text.split("\n");
  expect(lines).toHaveLength(2);
  expect(lines[0]).toContain("notes: “Bring the blue folder. la la");
  expect(lines[0]!.length).toBeLessThan(400);
  expect(lines[1]).not.toContain("notes:");
  expect(list.untrusted).toBe(true);
});

test("an event made in Apple Calendar points to calendar_create for guests, only while that can be used", async () => {
  const bridge = {
    notAllowed: () => false,
    connectedFor: () => true,
    has: () => true,
    nameOf: () => undefined,
    call: async () => ({ text: "Added “Paint the hall” to Home on 2027-04-12 (id p1)." }),
  } as unknown as MacBridge;
  const chats = { askerOf: () => "" } as unknown as ChatStore;
  const access = { state: async () => "on" } as unknown as MacAccess;
  let invites = false;
  const tools = macTools(
    bridge,
    approvals,
    chats,
    connections,
    access,
    () => true,
    () => "KrewBot",
    () => invites,
  );
  const create = tools.find((t) => t.name === "mac_calendar_create")!;
  const input = { title: "Paint the hall", start: "2027-04-12T09:00", end: "2027-04-12T11:00" } as never;
  expect((await create.handler(ctx, input)).text).toBe("Added “Paint the hall” to Home on 2027-04-12 (id p1).");
  invites = true;
  expect((await create.handler(ctx, input)).text).toEndWith("\nIt has no guests: calendar_create makes one that invites people.");
});
