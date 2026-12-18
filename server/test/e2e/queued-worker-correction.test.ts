import { expect, test } from "bun:test";
import { startTestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

for (const [provider, shell] of [
  ["claude-subscription", "Bash"],
  ["anthropic", "shell"],
] as const) {
  test(
    provider + " applies a correction to a worker admitted from the queue",
    async () => {
      const t = await startTestServer({ provider, keepOpenMs: 1000 });
      try {
        const { chats, turns } = t.app.services;
        const w = chats.createWorker(t.mainChatId, "Shopping", { waiting: true });
        chats.addMessage(w.id, "system", [{ type: "text", text: "Draft a shopping list for two." }]);
        let next = "";
        t.fake.enqueueWorker({ tools: [{ name: shell, input: { command: "sleep 2", description: "Wait for the shop" } }] }, (req) => {
          next = JSON.stringify(req.body);
          return { text: "List for four." };
        });
        t.fake.fallback = () => ({ text: "Done." });
        let pendingAtCompletion = false;
        t.app.services.events.subscribe((event) => {
          if (event.type === "worker.upserted" && event.worker.id === w.id && event.worker.state === "done")
            pendingAtCompletion = chats.unansweredMessages(t.mainChatId).some(({ message }) => message.author === "system");
        });
        turns.fillSlots();
        await until("first worker request", () => t.fake.workerRequests.length > 0, 10000);
        expect(await turns.correctWorker(w.id, "Change servings to four.")).toBe(true);
        await until("next worker step", () => next !== "", 10000);
        expect(next).toContain("Change servings to four.");
        expect(t.fake.mainRequests.some((r) => r.lastUser.includes("Change servings to four."))).toBe(false);
        await until("worker finished", () => chats.worker(w.id).state === "done", 10000);
        expect(pendingAtCompletion).toBe(true);
        expect(await turns.correctWorker(w.id, "Too late")).toBe(false);
        await turns.idle(t.mainChatId);
      } finally {
        await t.stop();
      }
    },
    30000,
  );
}
