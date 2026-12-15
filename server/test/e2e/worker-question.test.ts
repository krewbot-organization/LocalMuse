import { expect, test, setSystemTime } from "bun:test";
import { startTestServer, standInBrowser } from "../support/harness.ts";
import { until } from "../support/wait.ts";

for (const answer of ["allow", "decline", "stop", "expired", "wake", "race", "opencode"] as const)
  test(
    "worker discovery in original chat: " + answer,
    async () => {
      const oc = answer === "opencode";
      const t = await startTestServer({
        provider: oc ? "anthropic" : "claude-subscription",
        chatsBrowse: false,
        browserLaunch: async () => Object.assign(standInBrowser(), { cdp: { send: async () => ({ cookies: [] }) } }),
      });
      try {
        const { chats, turns } = t.app.services;
        const parent = t.mainChatId;
        t.fake.fallback = () => ({ text: "Understood." });
        t.fake.enqueueWorker(
          { tools: [{ name: oc ? "krewbot_browser_open" : "mcp__krewbot__browser_open", input: { url: "https://example.com" } }] },
          () => ({ text: "Need input." }),
        );
        const native = answer === "decline" || oc;
        if (native) {
          t.fake.enqueue(
            {
              tools: [
                oc
                  ? { name: "subagent", input: { description: "Shopping", prompt: "Shop for pasta", agent: "worker" } }
                  : {
                      name: "Agent",
                      input: { description: "Shopping", prompt: "Shop for pasta", subagent_type: "worker", run_in_background: true },
                    },
              ],
            },
            { text: "Working." },
          );
          await t.ask(parent, "Shop for pasta");
        } else {
          const w = chats.createWorker(parent, "Shopping", { waiting: true });
          chats.addMessage(w.id, "system", [{ type: "text", text: "Shop for pasta" }]);
          turns.fillSlots();
        }
        await until("worker paused or ended", () => chats.workers().some((w) => w.endedAt || w.question), 15000);
        const worker = (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === parent)!;
        const id = worker.id;
        expect(chats.openCardsIn(id, ["site_login"])).toHaveLength(1);
        expect(worker.state).toBe("running");
        expect(worker.question?.kind).toBe("card");
        const transcript = await t.host.call("messages.list", { chatId: id });
        expect(transcript.messages.find((m) => m.id === worker.question?.id)?.parts[0]).toMatchObject({
          card: "site_login",
          siteLogin: { site: "example.com" },
        });
        const messageId = worker.question!.id;
        expect(worker.question!.expiresAt - Date.now()).toBeLessThanOrEqual(30 * 60_000);
        expect(worker.question!.expiresAt - Date.now()).toBeGreaterThan(29 * 60_000);
        expect(() => turns.checkWorkerAnswer(id, messageId, "a different account")).toThrow();
        expect(chats.worker(id).question?.id).toBe(messageId);
        if (answer === "expired" || answer === "wake") {
          try {
            setSystemTime(worker.question!.expiresAt);
            if (answer === "wake") turns.awake();
            await expect(t.host.call("browser.answerSiteLogin", { messageId })).rejects.toThrow();
            expect(chats.worker(id).state).toBe("stopped");
            expect(t.app.services.settings.file.value.browser?.discovery).toBeUndefined();
            expect(chats.openCardsIn(id, ["site_login"])).toHaveLength(0);
          } finally {
            setSystemTime();
          }
          return;
        }
        await t.ask(parent, "What day is it?");
        expect(chats.worker(id).question?.id).toBe(messageId);
        if (answer === "stop") {
          // A wait must release capacity even with only one available chat slot.
          t.app.services.settings.file.update((d) => void (d.workers = { max: 1 }));
          const other = chats.createWorker(parent, "Independent work", { waiting: true });
          chats.addMessage(other.id, "system", [{ type: "text", text: "Count ingredients." }]);
          t.fake.enqueueWorker({ text: "Six ingredients." });
          turns.fillSlots();
          await until("other worker uses released slot", () => chats.worker(other.id).state === "done", 10000);
          expect(chats.worker(id).question?.id).toBe(messageId);
          await t.host.call("workers.stop", { id });
          expect(chats.worker(id).state).toBe("stopped");
        } else {
          t.fake.enqueueWorker({ text: "Shopping resumed." });
          if (answer === "race") {
            const results = await Promise.allSettled([
              t.host.call("browser.answerSiteLogin", { messageId }),
              t.host.call("cards.decline", { messageId }),
            ]);
            expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
          } else if (answer === "allow") await t.host.call("browser.answerSiteLogin", { messageId });
          else await t.host.call("cards.decline", { messageId });
          await until("worker resumed", () => chats.worker(id).state === "done", 15000);
          expect(t.fake.workerRequests).toHaveLength(3);
          const resumed = JSON.stringify(t.fake.workerRequests.at(-1)!.body);
          expect(resumed).toContain("Shop for pasta");
          if (answer !== "race") expect(resumed).toContain(answer === "allow" ? "lets KrewBot check" : "not now");
          expect(chats.workers()).toHaveLength(1);
          expect(chats.worker(id).startedAt).toBe(worker.startedAt);
          await until("report", () => t.fake.mainRequests.some((r) => r.lastUser.includes("Shopping resumed.")), 10000);
        }
        expect(chats.worker(id).question).toBeUndefined();
        await expect(t.host.call("cards.decline", { messageId })).rejects.toThrow();
        await turns.idle(parent);
      } finally {
        await t.stop();
      }
    },
    40000,
  );

test("an expired worker never leaves the queue to execute", async () => {
  const t = await startTestServer();
  try {
    const { chats, turns } = t.app.services;
    const w = chats.createWorker(t.mainChatId, "Shopping", { waiting: true });
    chats.addMessage(w.id, "system", [{ type: "text", text: "Shop for pasta" }]);
    setSystemTime(w.startedAt + 6 * 60 * 60_000);
    turns.fillSlots();
    expect(chats.worker(w.id).state).toBe("stopped");
    expect(t.fake.workerRequests).toHaveLength(0);
  } finally {
    setSystemTime();
    await t.stop();
  }
});

test("declining a vault request answers the same worker without exposing any value", async () => {
  const t = await startTestServer({ provider: "anthropic" });
  try {
    const { chats, turns } = t.app.services;
    const w = chats.createWorker(t.mainChatId, "Setup", { waiting: true });
    chats.addMessage(w.id, "system", [{ type: "text", text: "Set up the script." }]);
    t.fake.enqueueWorker(
      { tools: [{ name: "krewbot_vault_request", input: { name: "example-key", kind: "secret", reason: "For your script" } }] },
      { text: "Waiting for your answer." },
      { text: "Skipped setup." },
    );
    t.fake.fallback = () => ({ text: "Done." });
    turns.fillSlots();
    await until("request", () => !!chats.worker(w.id).question || !!chats.worker(w.id).endedAt, 10000);
    const question = chats.worker(w.id).question;
    expect(question?.kind).toBe("card");
    await t.host.call("cards.decline", { messageId: question!.id });
    await until("finished", () => chats.worker(w.id).state === "done", 10000);
    expect(t.fake.workerRequests.at(-1)?.lastUser).toContain("not now");
  } finally {
    await t.stop();
  }
}, 30000);

for (const provider of ["anthropic", "claude-subscription"] as const) {
  test(
    provider + " offers optional Mac access in the parent and lets the worker finish",
    async () => {
      const t = await startTestServer({
        provider,
        chatsBrowse: false,
        browserLaunch: async () => Object.assign(standInBrowser(), { cdp: { send: async () => ({ cookies: [] }) } }),
      });
      try {
        const { chats, turns, settings } = t.app.services;
        settings.file.update((s) => void (s.browser = { ...s.browser, discovery: true }));
        t.host.onEvent((e) => {
          if (e.type === "mac.call" && e.tool === "mac_cookie_profiles")
            void t.host.call("mac.result", { callId: e.callId, text: "localized", isError: true, needs: "full-disk-access" });
        });
        await t.host.call("mac.register", { tools: ["mac_cookie_profiles"] });
        t.fake.fallback = () => ({ text: "Understood." });
        t.fake.enqueueWorker(
          {
            tools: [
              {
                name: provider === "anthropic" ? "krewbot_browser_open" : "mcp__krewbot__browser_open",
                input: { url: "https://example.com" },
              },
            ],
          },
          { text: "Finished the public task." },
        );
        const w = chats.createWorker(t.mainChatId, "Public page", { waiting: true });
        chats.addMessage(w.id, "system", [{ type: "text", text: "Visit the public page." }]);
        turns.fillSlots();
        await until("worker ended", () => chats.workers().some((worker) => worker.id === w.id && !!worker.endedAt), 15000);
        const cards = chats.openCardsIn(t.mainChatId, ["mac_access"]);
        expect(cards).toHaveLength(1);
        expect(cards[0]!.card.access?.kind).toBe("full-disk-access");
        expect(chats.openCardsIn(w.id, ["mac_access", "site_login"])).toHaveLength(0);
        await t.host.call("cards.decline", { messageId: cards[0]!.message.id });
        expect(chats.openCards("mac_access")).toHaveLength(0);
      } finally {
        await t.stop();
      }
    },
    30000,
  );
}
