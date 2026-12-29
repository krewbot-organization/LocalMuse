// The owner's own request is the permission for desktop actions that take focus (cua.ts `asked`). The server decides it
// from the turn's origin: a message the owner sent, or a worker started for one; never a notice, schedule or check-in.
import { expect, test } from "bun:test";
import { startTestServer } from "../support/harness.ts";

type Starts = {
  workerStarted(
    chatId: string,
    engine: string,
    w: { taskId: string; title: string; brief: string },
  ): {
    chatId: string;
    end(status: string, summary: string): void;
  };
};

test("an owner's message and the workers it starts count as asked; a notice's turn and its workers don't", async () => {
  const t = await startTestServer();
  try {
    const { turns } = t.app.services;
    const chatId = (await t.host.call("chats.create", { title: "Desktop" })).chat.id;
    const seen: { chat: boolean; worker: boolean }[] = [];
    const startWorker = (n: number) => {
      const w = (
        turns as unknown as Starts & { workerStarted(...a: unknown[]): { chatId: string; end(s: string, x: string): void } }
      ).workerStarted(chatId, "claude", { taskId: `task-${n}`, title: "Open Chrome", brief: "Open Chrome." });
      seen.push({ chat: turns.ownerAsked(chatId), worker: turns.ownerAsked(w.chatId) });
      w.end("completed", "done");
      expect(turns.ownerAsked(w.chatId)).toBe(false);
    };
    t.fake.enqueue(() => (startWorker(1), { text: "ok" }));
    turns.send(chatId, "Open Chrome for me");
    await turns.idle(chatId);
    t.fake.enqueue(() => (startWorker(2), { text: "ok" }));
    turns.sendSystem(chatId, "The selected Mac is available again.", { hidden: true, asker: "" });
    await turns.idle(chatId);
    expect(seen).toEqual([
      { chat: true, worker: true },
      { chat: false, worker: false },
    ]);
  } finally {
    await t.stop();
  }
}, 60_000);
