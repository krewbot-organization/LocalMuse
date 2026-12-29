// The owner's own request is the permission for desktop actions that take focus (cua.ts `asked`). The server decides it
// from the turn's origin: a message the owner sent, or a worker started for one; never a notice, schedule or check-in.
import { expect, test } from "bun:test";
import { startTestServer } from "../support/harness.ts";

type Starts = {
  guard(g: { chatId: string; toolCallId: string; rawName: string; call: { kind: "worker"; title: string; brief: string } }): Promise<{
    decision: string;
  }>;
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
    const startWorker = async (n: number) => {
      const brief = { kind: "worker" as const, title: "Open Chrome", brief: "Open Chrome." };
      await (turns as unknown as Starts).guard({ chatId, toolCallId: `call-${n}`, rawName: "Task", call: brief });
      const w = (
        turns as unknown as Starts & { workerStarted(...a: unknown[]): { chatId: string; end(s: string, x: string): void } }
      ).workerStarted(chatId, "claude", { taskId: `task-${n}`, title: "Open Chrome", brief: "Open Chrome." });
      seen.push({ chat: turns.ownerAsked(chatId), worker: turns.ownerAsked(w.chatId) });
      w.end("completed", "done");
      expect(turns.ownerAsked(w.chatId)).toBe(false);
    };
    // Each turn streams slowly, so the worker is asked for and started while it runs.
    const during = async (n: number, begin: () => void) => {
      t.fake.enqueue({ text: "x".repeat(200), chunkDelayMs: 50 });
      begin();
      await t.host.waitFor((e) => e.type === "part.delta" && e.chatId === chatId);
      await startWorker(n);
      await turns.idle(chatId);
    };
    await during(1, () => turns.send(chatId, "Open Chrome for me"));
    await during(2, () => turns.sendSystem(chatId, "The selected Mac is available again.", { hidden: true, asker: "" }));
    expect(seen).toEqual([
      { chat: true, worker: true },
      { chat: false, worker: false },
    ]);
  } finally {
    await t.stop();
  }
}, 60_000);
