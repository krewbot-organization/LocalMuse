import { afterAll, describe, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "../support/harness.ts";

// AppOptions.clock: what the agent is told the time is, when messages were sent and when a chat was last used all come
// from it. The app itself passes none, so all of it is the real time.
const servers: TestServer[] = [];
afterAll(async () => {
  for (const t of servers) await t.stop();
});

const turn = async (t: TestServer, chatId: string) => {
  t.fake.enqueue({ text: "Noted.", usage: { input_tokens: 500, output_tokens: 20 } });
  await t.ask(chatId, "The plumber comes on Friday.");
  const sent = t.app.services.chats.listMessages(chatId).messages;
  return {
    prompt: t.fake.mainRequests.at(-1)!.lastUser,
    sent: sent.map((m) => m.createdAt),
    context: t.app.services.usage.context(chatId)!,
  };
};

describe("the app's clock", () => {
  test("without one, everything is on the real time", async () => {
    const t = await startTestServer({});
    servers.push(t);
    const { chat } = await t.host.call("chats.create", { title: "House" });
    const before = Date.now();
    const { prompt, sent, context } = await turn(t, chat.id);
    const after = Date.now();
    expect(prompt).toContain(String(new Date(after).getUTCFullYear()));
    for (const at of sent) expect(at >= before - 1000 && at <= after).toBe(true);
    expect(context.updatedAt >= before && context.updatedAt <= after).toBe(true);
  }, 60_000);

  test("with one, the agent's time, the messages' times and the chat's last use follow it", async () => {
    let now = Date.UTC(2031, 2, 14, 9, 0);
    const t = await startTestServer({ clock: () => now });
    servers.push(t);
    const { chat } = await t.host.call("chats.create", { title: "House" });
    const { prompt, sent, context } = await turn(t, chat.id);
    expect(prompt).toMatch(/Current time: [A-Za-z]+, March 14, 2031/);
    expect(sent.length).toBeGreaterThan(0);
    for (const at of sent) expect(at).toBe(now);
    expect(context.updatedAt).toBe(now);
    // Two hours on: the next turn is told so, and its messages carry it.
    now += 2 * 3_600_000;
    const next = await turn(t, chat.id);
    expect(next.sent.at(-1)).toBe(now);
    expect(next.context.updatedAt).toBe(now);
    expect(next.prompt).toMatch(/March 14, 2031(,| at) 11:00/);
  }, 60_000);
});
