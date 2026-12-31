// Automatic chat titles (beta feedback 2026-11-25): after a side chat's first exchange a background run on the
// fast model names it; a title the person set stays, the main chat keeps its own, and the run uses no tools.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { cleanTitle, firstExchange } from "../../src/chats/auto-title.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

async function titleOf(chatId: string, timeoutMs = 30_000): Promise<string> {
  const end = Date.now() + timeoutMs;
  let title = "";
  while (Date.now() < end) {
    const { chats } = await t.host.call("chats.list", {});
    title = chats.find((c: { id: string; title: string }) => c.id === chatId)?.title ?? "";
    if (title !== "New chat") return title;
    await Bun.sleep(200);
  }
  return title;
}

describe("automatic chat titles", () => {
  test("a new chat is named from its first exchange, in the background, with no tools", async () => {
    const { chat } = await t.host.call("chats.create", {});
    expect(chat.title).toBe("New chat");
    // Its request carries no tools. The titling run tries one anyway: it's refused, then it answers with the title (quoted, with a period).
    t.fake.titling = (req) =>
      req.toolResults.length ? { text: '"Voli per Lisbona a dicembre."' } : { tools: [{ name: "Bash", input: { command: "echo hi" } }] };
    t.fake.enqueue({ text: "Ecco i voli diretti per Lisbona il 1 dicembre." });
    await t.ask(chat.id, "Trovami un volo per Lisbona a dicembre");

    expect(await titleOf(chat.id)).toBe("Voli per Lisbona a dicembre");
    const titling = t.fake.titlingRequests;
    expect(titling.length).toBeGreaterThan(0);
    // (Claude Code's own placeholder, "never call this tool", comes with any run that has no built-in tools.)
    const tools = (titling[0]!.body.tools ?? []).map((x: { name: string }) => x.name);
    expect(tools.filter((n: string) => n !== "DeferredToolPlaceholder")).toEqual([]);
    expect(titling[0]!.lastUser).toContain("Trovami un volo per Lisbona a dicembre");
    expect(titling[0]!.lastUser).toContain("Ecco i voli diretti per Lisbona");
    // The refused tool came back as an error, and nothing about the titling shows in the chat.
    expect(titling.some((r) => r.toolResults.some((x) => x.isError))).toBe(true);
    const { messages } = await t.host.call("messages.list", { chatId: chat.id });
    expect(messages.map((m: { author: string }) => m.author)).toEqual(["user", "agent"]);

    // Named once: a later turn doesn't rename it.
    t.fake.titling = () => ({ text: "Something else" });
    await t.ask(chat.id, "E per il ritorno?");
    await Bun.sleep(1500);
    expect(await titleOf(chat.id)).toBe("Voli per Lisbona a dicembre");
  }, 120_000);

  test("a chat the person named, and the main chat, keep their titles", async () => {
    t.fake.titling = () => ({ text: "Should not be used" });
    const { chat } = await t.host.call("chats.create", { title: "Kitchen" });
    await t.ask(chat.id, "Compare the three contractor quotes");
    const mainBefore = (await t.host.call("chats.list", {})).chats.find((c: { id: string }) => c.id === t.mainChatId)?.title;
    await t.ask(t.mainChatId, "Hi");
    await Bun.sleep(2000);
    const { chats } = await t.host.call("chats.list", {});
    expect(chats.find((c: { id: string }) => c.id === chat.id)?.title).toBe("Kitchen");
    expect(chats.find((c: { id: string }) => c.id === t.mainChatId)?.title).toBe(mainBefore);
    expect(t.fake.titlingRequests.length).toBe(0);
  }, 120_000);
});

describe("titles from the model's answer", () => {
  test("quotes, labels and ending punctuation go; unusable answers give no title", () => {
    expect(cleanTitle('"Lisbon trip in December."')).toBe("Lisbon trip in December");
    expect(cleanTitle("Title: Kitchen contractor quotes\n\nBecause…")).toBe("Kitchen contractor quotes");
    expect(cleanTitle("**Weekly review**")).toBe("Weekly review");
    expect(cleanTitle("«Voli per Lisbona»")).toBe("Voli per Lisbona");
    expect(cleanTitle("")).toBeUndefined();
    expect(cleanTitle("New chat")).toBeUndefined();
    expect(cleanTitle("This is a whole sentence that is clearly not a short title for any chat at all")).toBeUndefined();
    expect(cleanTitle("x".repeat(80))!.length).toBe(60);
  });

  test("the first exchange is the first message and the first reply with text", () => {
    const m = (author: string, text: string, status = "complete") =>
      ({ id: Math.random().toString(), chatId: "c", author, status, createdAt: 0, parts: text ? [{ type: "text", text }] : [] }) as any;
    expect(firstExchange([m("user", "hi")])).toBeUndefined();
    expect(firstExchange([m("user", "hi"), m("agent", "", "complete"), m("agent", "hello")])).toEqual({ user: "hi", agent: "hello" });
    expect(firstExchange([m("user", "hi"), m("agent", "partial", "streaming")])).toBeUndefined();
  });
});
