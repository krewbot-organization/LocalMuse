// A Mac tool's cards: the macOS permission's card comes before the approval card, and the approval card reads
// as words, not the arguments' JSON (seen live: 'Screenshot a window {"app":"Finder"}').
import { expect, test } from "bun:test";
import type { Approvals } from "../../src/approvals/approvals.ts";
import type { ChatStore } from "../../src/chats/chat-store.ts";
import type { Connections } from "../../src/connections/connections.ts";
import type { MacAccess } from "../../src/mac/mac-access.ts";
import type { MacBridge } from "../../src/mac/mac-bridge.ts";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { macTools } from "../../src/mcp/tools/mac.ts";

function setup(state: string) {
  const asked: string[] = [];
  const queued: string[] = [];
  const access = {
    state: async () => state,
    ask: (_: string, kind: string) => (asked.push(kind), "stopped"),
  } as unknown as MacAccess;
  const bridge = { notAllowed: () => false, connectedFor: () => true, has: () => true } as unknown as MacBridge;
  const approvals = {
    neverAsks: () => false,
    isAlways: () => false,
    hasApproved: () => false,
    queue: (_c: string, _t: string, _k: string, action: string) => (queued.push(action), { id: 1 }),
  } as unknown as Approvals;
  const chats = { askerOf: () => "" } as unknown as ChatStore;
  const tool = macTools(bridge, approvals, chats, {} as Connections, access).find((t) => t.name === "mac_window_screenshot")!;
  const run = () => tool.handler({ chatId: "c" } as McpCallContext, { app: "Finder" } as never);
  return { asked, queued, run };
}

test("a window screenshot asks for Screen Recording first, with no approval card behind it", async () => {
  const { asked, queued, run } = setup("off");
  expect(await run()).toMatchObject({ isError: true });
  expect(asked).toEqual(["screen-recording"]);
  expect(queued).toEqual([]);
});

test("once Screen Recording is on, its approval card names the app in words", async () => {
  const { asked, queued, run } = setup("on");
  await run();
  expect(asked).toEqual([]);
  expect(queued).toEqual(["Screenshot a window\nApp: Finder"]);
});
