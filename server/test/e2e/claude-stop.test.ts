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
