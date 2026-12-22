// Every search the agent words itself (mail, notes, messages, files, chats, memory) takes the same rule: every word must
// appear, "a OR b" for either, and an empty search on several words names one or two key words to try. A small model
// searched three or four words at a time, found nothing and gave up. The Mac app's
// searches match the words as written: their hint is added on the server, which needs no Mac update.
import { expect, test } from "bun:test";
import type { Approvals } from "../../src/approvals/approvals.ts";
import type { ChatStore } from "../../src/chats/chat-store.ts";
import type { Connections } from "../../src/connections/connections.ts";
import type { MacAccess } from "../../src/mac/mac-access.ts";
import type { MacBridge } from "../../src/mac/mac-bridge.ts";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { chatSearchTools } from "../../src/mcp/tools/chat-search.ts";
import { macTools } from "../../src/mcp/tools/mac.ts";
import { memoryTools } from "../../src/mcp/tools/memory.ts";
import { keyWordsHint, searchWords } from "../../src/search/search-words.ts";

test("a query's words with their OR alternatives; operators aside", () => {
  expect(searchWords('from:anna "shelf 4" OR cellar violin')).toEqual([["shelf 4", "cellar"], ["violin"]]);
});

test("the hint names the longest words that aren't filler, and only when there was more than one word", () => {
  expect(keyWordsHint("violin estimate workroom")).toBe(
    "Every word must appear (or one of a OR b): try one or two key words, such as “estimate” or “workroom”.",
  );
  expect(keyWordsHint("email from Halloran about the varnish")).toContain("such as “Halloran” or “varnish”.");
  expect(keyWordsHint("cello OR mandolin")).toContain("such as “mandolin” or “cello”.");
  expect(keyWordsHint("varnish")).toBeUndefined();
  expect(keyWordsHint("from:anna varnish")).toBeUndefined();
  expect(keyWordsHint("violin varnishing", true)).toBe(
    "It looks for the words together, as written: try one or two key words, such as “varnishing” or “violin”.",
  );
});

const ctx = { chatId: "c" } as McpCallContext;

test("search_chats and memory_search: an empty search on several words says which to try", async () => {
  const chats = { search: () => [] } as unknown as ChatStore;
  const search = chatSearchTools(chats).find((t) => t.name === "search_chats")!;
  expect((await search.handler(ctx, { query: "hive frames Thornbury" } as never)).text).toBe(
    "No matches. Every word must appear (or one of a OR b): try one or two key words, such as “Thornbury” or “frames”.",
  );
  expect((await search.handler(ctx, { query: "Thornbury" } as never)).text).toBe("No matches.");
  const facts = { search: () => [] } as never;
  const memory = memoryTools(facts, {} as never, chats, {} as Approvals, () => {}).find((t) => t.name === "memory_search")!;
  expect((await memory.handler(ctx, { query: "violin varnishing" } as never)).text).toBe(
    "No facts match. Every word must appear (or one of a OR b): try one or two key words, such as “varnishing” or “violin”. Or the memory folder.",
  );
  expect((await memory.handler(ctx, { query: "violin" } as never)).text).toBe("No facts match. Try other words. Or the memory folder.");
});

test("the Mac's Notes, Messages, Contacts and file searches: an empty answer on several words gets the hint", async () => {
  const answers: Record<string, string> = {
    mac_notes_search: "No notes match “Thornbury hive feeding list”.",
    mac_messages_search: "No messages found.",
    mac_spotlight: "Nothing found.",
    mac_contacts_search: "No contacts match “Ida from Halvane”.",
  };
  let answer = (tool: string) => answers[tool]!;
  const bridge = {
    notAllowed: () => false,
    connectedFor: () => true,
    has: () => true,
    nameOf: () => undefined,
    call: async (tool: string) => ({ text: answer(tool) }),
  } as unknown as MacBridge;
  const connections = { usable: () => true, gate: (...a: unknown[]) => (a.at(-1) as () => unknown)() } as unknown as Connections;
  const access = { state: async () => "on" } as unknown as MacAccess;
  // Every action allowed: this is about what comes back.
  const approvals = { isAlways: () => true, hasApproved: () => true } as unknown as Approvals;
  const tools = macTools(bridge, approvals, { askerOf: () => "" } as unknown as ChatStore, connections, access);
  const run = async (name: string, args: Record<string, unknown>) =>
    (await tools.find((t) => t.name === name)!.handler(ctx, args as never)).text;
  expect(await run("mac_notes_search", { query: "Thornbury hive feeding list" })).toBe(
    "No notes match “Thornbury hive feeding list”. It looks for the words together, as written: try one or two key words, such as “Thornbury” or “feeding”.",
  );
  expect(await run("mac_messages_search", { query: "violin bridge glue" })).toContain("such as “violin” or “bridge”.");
  // A person's name as the words: their messages are asked for with `contact`.
  expect(await run("mac_messages_search", { query: "Halloran" })).toBe(
    "No messages found. For a person's messages, give their name as `contact`.",
  );
  expect(await run("mac_messages_search", { query: "glue", contact: "Halloran" })).toBe("No messages found.");
  expect(await run("mac_spotlight", { query: "varnish recipe pdf", limit: 20 })).toContain("such as “varnish”");
  expect(await run("mac_contacts_search", { query: "Ida from Halvane" })).toContain("such as “Halvane” or “Ida”.");
  // One word, or something found: as the Mac said it.
  expect(await run("mac_notes_search", { query: "Thornbury" })).toBe("No notes match “Thornbury hive feeding list”.");
  answer = () => "- Feeding list (id x, in Notes): syrup";
  expect(await run("mac_notes_search", { query: "Thornbury hive feeding list" })).toBe("- Feeding list (id x, in Notes): syrup");
});
