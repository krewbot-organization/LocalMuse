// The visible question is one outstanding request. A second page can finish first.
import { expect, test } from "bun:test";
import { startTestServer, standInBrowser } from "../support/harness.ts";
import { until } from "../support/wait.ts";

for (const provider of ["anthropic", "claude-subscription"] as const) {
  test(`${provider}: both page returns and retries reach the worker in either order`, async () => {
    const t = await startTestServer({ provider, browserLaunch: async () => standInBrowser(), chatsBrowse: false });
    try {
      const { chats, browsers, approvals, turns } = t.app.services;
      for (const mode of ["other-first", "active-first", "retry"] as const) {
        const retry = mode === "retry";
        const start = t.fake.workerRequests.length;
        const worker = chats.createWorker(t.mainChatId, "Compare", { waiting: true });
        chats.addMessage(worker.id, "system", [{ type: "text", text: "Compare two pages" }]);
        const page = async () => {
          const { id } = await browsers.openPage(worker.id, "about:blank");
          if (!retry) {
            await t.host.call("browser.takeOver", { id });
            return () => t.host.call("browser.handBack", { id });
          }
          const review = approvals.queue(
            worker.id,
            "browser_click",
            JSON.stringify({ kind: "krewbot", tool: "browser_click", args: { browser: id, url: "https://example.test/" } }),
            "Review " + id,
            { kind: "purchase" },
          );
          browsers.hold(id);
          return async () => {
            await t.host.call("browser.close", { id });
            await t.host.call("approvals.retry", { id: review.id });
          };
        };
        const first = await page();
        const second = await page();
        t.fake.enqueueWorker({ text: "Waiting." }, { text: "Done." });
        turns.fillSlots();
        const question = await until("first question", () => chats.worker(worker.id).question);
        if (mode === "active-first") {
          await first();
          await second();
        } else {
          await second();
          expect(chats.worker(worker.id).question?.id).toBe(question.id);
          await first();
        }
        await until("worker finished", () => chats.worker(worker.id).endedAt);
        const prompt = t.fake.workerRequests
          .slice(start + 1)
          .map((r) => r.lastUser)
          .join("\n");
        expect(prompt.match(retry ? /asked to try this again/g : /handed browser/g)).toHaveLength(2);
      }
    } finally {
      await t.stop();
    }
  }, 30_000);
}
