import { expect, test } from "bun:test";
import { startTestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

for (const [provider, shell] of [
  ["claude-subscription", "Bash"],
  ["anthropic", "shell"],
] as const)
  for (const timing of ["busy", "paused"] as const)
    test(
      provider + " routes a product link decision to its " + timing + " worker",
      async () => {
        const t = await startTestServer({ provider });
        try {
          const { chats, turns, approvals } = t.app.services;
          const w = chats.createWorker(t.mainChatId, "Shopping", { waiting: true });
          chats.addMessage(w.id, "system", [{ type: "text", text: "Look for pasta." }]);
          t.fake.fallback = () => ({ text: "Done." });
          if (timing === "busy")
            t.fake.enqueueWorker({ tools: [{ name: shell, input: { command: "sleep 2", description: "Compare prices" } }] });
          let used: number | undefined;
          t.fake.enqueueWorker({ text: "Checking the link." }, () => {
            used = approvals.consumeApproved(w.id, "product-link")?.id;
            return { text: "Price checked." };
          });
          const a = approvals.queue(w.id, "webfetch", "product-link", "Read product link");
          turns.fillSlots();
          await until("worker active", () => t.fake.workerRequests.length > 0, 10000);
          if (timing === "paused") {
            await until("turn finished", () => !!chats.worker(w.id).question || !!chats.worker(w.id).endedAt, 10000);
            expect(chats.worker(w.id).question?.id).toBe("approval-" + a.id);
          }
          await t.host.call("approvals.decide", { id: a.id, decision: "approve" });
          expect(approvals.consumeApproved(t.mainChatId, "product-link")).toBeUndefined();
          await until("worker finished", () => chats.worker(w.id).state === "done", 12000);
          expect(t.fake.workerRequests.filter((r) => r.lastUser.includes("#" + a.id + " approved"))).toHaveLength(1);
          expect(used).toBe(a.id);
          expect(approvals.consumeApproved(w.id, "product-link")).toBeUndefined();

          expect(t.fake.mainRequests.some((r) => r.lastUser.includes("#" + a.id + " approved"))).toBe(false);
        } finally {
          await t.stop();
        }
      },
      30000,
    );
