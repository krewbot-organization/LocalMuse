import { expect, spyOn, test } from "bun:test";
import * as sdk from "@anthropic-ai/claude-agent-sdk";
import { startTestServer, textOf } from "../support/harness.ts";
import { until } from "../support/wait.ts";

test("Stop releases a silent Claude turn even if its output never closes", async () => {
  const t = await startTestServer();
  const chatId = t.mainChatId;
  const stream = Promise.withResolvers<void>();
  let closed = 0;
  let reading = false;
  const stalled = Object.assign(
    (async function* () {
      reading = true;
      await stream.promise;
      yield { type: "result", subtype: "success", session_id: "late" };
    })(),
    {
      interrupt: async () => {},
      close: () => {
        closed++;
      },
    },
  );
  const spy = spyOn(sdk, "query").mockReturnValueOnce(stalled as unknown as sdk.Query);
  try {
    await t.host.call("messages.send", { chatId, text: "first" });
    await until("Claude reading", () => reading, 3000);
    expect((await t.host.call("turn.cancel", { chatId })).cancelled).toBe(true);
    t.fake.enqueue({ text: "Second answer." });
    await t.host.call("messages.send", { chatId, text: "second" });
    await until("queued turn starts", () => t.fake.mainRequests.length > 0, 9000);
    expect(closed).toBe(1);
    stream.resolve();
    await t.app.services.turns.idle(chatId);
    const { messages } = await t.host.call("messages.list", { chatId });
    expect(textOf(messages.at(-1)!)).toBe("Second answer.");
  } finally {
    stream.resolve();
    spy.mockRestore();
    await t.stop();
  }
}, 20000);

test("a report waiting behind a background reply survives loss of the old stream", async () => {
  const t = await startTestServer();
  const chatId = t.mainChatId;
  const { turns } = t.app.services;
  const wake = Promise.withResolvers<void>();
  const end = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const first = (async function* () {
    yield { type: "result", subtype: "success", session_id: crypto.randomUUID() };
    await wake.promise;
    yield { type: "assistant", message: { id: "background", content: [{ type: "text", text: "Background." }] } };
    held.resolve();
    await end.promise;
  })();
  const spy = spyOn(sdk, "query").mockReturnValueOnce(
    Object.assign(first, { getContextUsage: async () => undefined }) as unknown as sdk.Query,
  );
  try {
    await t.host.call("messages.send", { chatId, text: "first" });
    await turns.idle(chatId);
    await turns.freeze("test");
    wake.resolve();
    await held.promise;
    t.fake.enqueue({ text: "Report received." });
    turns.sendSystem(chatId, "New report", { hidden: true });
    turns.unfreeze();
    await until("chat takes the background reply", () => turns.isBusy(chatId));
    end.resolve();
    await turns.idle(chatId);
    expect(t.fake.mainRequests.map((r) => r.lastUser.includes("New report"))).toEqual([true]);
    const { messages } = await t.host.call("messages.list", { chatId });
    expect(textOf(messages.at(-1)!)).toContain("Report received.");
  } finally {
    wake.resolve();
    end.resolve();
    turns.unfreeze();
    spy.mockRestore();
    await t.stop();
  }
}, 20000);
