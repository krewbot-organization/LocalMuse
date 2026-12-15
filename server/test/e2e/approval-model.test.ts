// Inputs and expected observations come from verification/spec.py. Hold admission
// while the client submits decisions. Stop before dispatch to isolate decision semantics.
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { until } from "../support/wait.ts";
import { startTestServer, standInBrowser } from "../support/harness.ts";

type Step = { decision: "approve" | "reject"; index: number; accepted: boolean; statuses: ("pending" | "approved" | "rejected")[] };
const traces: Step[][] = JSON.parse(readFileSync(new URL("../../../verification/decisions.json", import.meta.url), "utf8"));
for (const provider of ["anthropic", "claude-subscription"] as const) {
  test(
    provider + " accepts one decision per review in either order",
    async () => {
      const t = await startTestServer({ provider, browserLaunch: async () => standInBrowser(), chatsBrowse: false });
      try {
        const { chats, approvals, settings, browsers, turns } = t.app.services;
        settings.file.update((d) => void (d.workers = { max: 2 }));
        expect(traces.length).toBe(8);
        for (const trace of traces) {
          const w = chats.createWorker(t.mainChatId, "Shopping", { waiting: true });
          chats.addMessage(w.id, "system", [{ type: "text", text: "Compare prices" }]);
          const { id: browser } = await browsers.openPage(w.id, "about:blank");
          const ids = ["pasta", "cheese"].map(
            (name) =>
              approvals.queue(
                w.id,
                "browser_click",
                JSON.stringify({ kind: "krewbot", tool: "browser_click", args: { browser, name } }),
                "Review " + name,
                { kind: "purchase" },
              ).id,
          );
          browsers.hold(browser);
          t.fake.enqueueWorker({ text: "Waiting for a decision." });
          turns.fillSlots();
          await until("worker waits for input", () => !!chats.worker(w.id).question, 10000);
          const busy = chats.createWorker(t.mainChatId, "Comparing prices");
          for (const step of trace) {
            const result = t.host.call("approvals.decide", { id: ids[step.index]!, decision: step.decision });
            if (step.accepted) await result;
            else await expect(result).rejects.toThrow(/already/);
            const { approvals: list } = await t.host.call("approvals.list", {});
            expect(ids.map((id) => list.find((a) => a.id === id)?.status)).toEqual(step.statuses);
          }
          await t.host.call("workers.stop", { id: w.id });
          chats.endStopped(busy.id);
        }
      } finally {
        await t.stop();
      }
    },
    90000,
  );
}
