import { expect, test } from "bun:test";
import { startTestServer, standInBrowser } from "../support/harness.ts";
import { until } from "../support/wait.ts";
for (const provider of ["anthropic", "claude-subscription"] as const) {
  for (const answer of ["approve", "reject", "retry", "handBack", "message", "stop"] as const)
    test(`worker browser on ${provider}: ${answer}`, async () => {
      const t = await startTestServer({ provider, browserLaunch: async () => standInBrowser(), chatsBrowse: false });
      try {
        const { chats, browsers, turns, approvals } = t.app.services;
        const p = t.mainChatId;
        const w = chats.createWorker(p, "Shopping", { waiting: true });
        chats.addMessage(w.id, "system", [{ type: "text", text: "Shop for pasta" }]);
        const { id } = await browsers.openPage(w.id, "about:blank");
        const manual = answer === "message" || answer === "handBack" || answer === "stop";
        if (manual) await t.host.call("browser.takeOver", { id });
        const approval = manual
          ? undefined
          : approvals.queue(
              w.id,
              "browser_click",
              JSON.stringify({ kind: "krewbot", tool: "browser_click", args: { browser: id, url: "https://example.test/shop" } }),
              "Confirm cart",
              { kind: "purchase" },
            );
        if (approval) browsers.hold(id);
        const worker = async () => (await t.host.call("workers.list", {})).workers.find((x) => x.id === w.id)!;
        t.fake.enqueueWorker({ text: "Waiting for you." }, { text: "Shopping resolved." });
        turns.fillSlots();
        await until("first run settled", async () => {
          const r = await worker();
          return !!r.question || !!r.endedAt;
        });
        const waiting = await worker();
        expect(waiting.state).toBe("running");
        expect(waiting.question).toBeDefined();
        expect(browsers.get(id)?.chatId).toBe(w.id);
        if (answer === "stop") {
          await t.host.call("workers.stop", { id: w.id });
          expect((await worker()).state).toBe("stopped");
          await until("page released", () => !browsers.get(id));
          return;
        }
        if (answer === "retry" && approval) {
          await t.host.call("browser.close", { id });
          await expect(t.host.call("approvals.decide", { id: approval.id, decision: "approve" })).rejects.toThrow();
          await t.host.call("approvals.retry", { id: approval.id });
          await expect(t.host.call("approvals.retry", { id: approval.id })).rejects.toThrow();
          expect((await worker()).question).toBeUndefined();
        } else if (approval) {
          await t.ask(p, "What day is it?");
          expect((await worker()).question?.id).toBe(waiting.question!.id);
          await t.host.call("approvals.decide", { id: approval.id, decision: answer === "approve" ? "approve" : "reject" });
          await expect(t.host.call("approvals.decide", { id: approval.id, decision: "approve" })).rejects.toThrow();
        } else if (answer === "message") {
          await expect(t.host.call("messages.send", { chatId: p, text: "file", attachmentIds: ["missing"] })).rejects.toThrow(
            "Attachment not found",
          );
          expect(browsers.get(id)?.takenOver).toBe(true);
          await t.ask(p, "Please continue");
        } else {
          await t.host.call("browser.handBack", { id });
          await t.host.call("browser.handBack", { id });
        }
        await until("same worker finished", async () => (await worker()).state === "done");
        expect(t.fake.workerRequests).toHaveLength(2);
        expect(t.fake.workerRequests[1]!.lastUser).toContain(
          answer === "retry" ? "new approval" : approval ? (answer === "approve" ? "approved" : "rejected") : "handed browser",
        );
        await until("report in parent", () => t.fake.mainRequests.some((r) => r.lastUser.includes("Shopping resolved.")));
      } finally {
        await t.stop();
      }
    }, 30000);
}
