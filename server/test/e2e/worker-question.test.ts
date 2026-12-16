import { expect, test, setSystemTime } from "bun:test";
import { startTestServer, standInBrowser } from "../support/harness.ts";
import { until } from "../support/wait.ts";

for (const answer of ["allow", "decline", "stop", "expired", "wake", "race", "opencode"] as const)
  test(
    "required worker permission in original chat: " + answer,
    async () => {
      const oc = answer === "opencode";
      const t = await startTestServer({
        provider: oc ? "anthropic" : "claude-subscription",
        chatsBrowse: false,
        // Exercise the real silence recovery within this test's budget (production waits 90s).
        stuck: answer === "stop" ? { silentAfterMs: 5000, checkEveryMs: 250, silentRetries: 1 } : undefined,
      });
      try {
        const { chats, turns } = t.app.services;
        await t.host.call("mac.register", { tools: ["mac_contacts_search"] });
        const grant = (messageId: string) =>
          t.host.call("mac.register", { tools: ["mac_contacts_search", "mac_messages_search", "mac_message_send"], messageId });
        const parent = t.mainChatId;
        t.fake.fallback = () => ({ text: "Understood." });
        t.fake.enqueueWorker(
          {
            tools: [
              {
                name: oc ? "krewbot_mac_request_access" : "mcp__krewbot__mac_request_access",
                input: { kind: "messages", reason: "Find the shopping list" },
              },
            ],
          },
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
        expect(chats.openCardsIn(id, ["mac_access"])).toHaveLength(1);
        expect(worker.state).toBe("running");
        expect(worker.question?.kind).toBe("card");
        const transcript = await t.host.call("messages.list", { chatId: id });
        expect(transcript.messages.find((m) => m.id === worker.question?.id)?.parts[0]).toMatchObject({
          card: "mac_access",
          access: { kind: "messages" },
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
            await expect(grant(messageId)).rejects.toThrow();
            expect(chats.worker(id).state).toBe("stopped");
            expect(chats.openCardsIn(id, ["mac_access"])).toHaveLength(0);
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
            const results = await Promise.allSettled([grant(messageId), t.host.call("cards.decline", { messageId })]);
            expect(results.filter((x) => x.status === "fulfilled")).toHaveLength(1);
          } else if (answer === "allow") await grant(messageId);
          else await t.host.call("cards.decline", { messageId });
          await until("worker resumed", () => chats.worker(id).state === "done", 15000);
          expect(t.fake.workerRequests).toHaveLength(3);
          const resumed = JSON.stringify(t.fake.workerRequests.at(-1)!.body);
          expect(resumed).toContain("Shop for pasta");
          if (answer !== "race") expect(resumed).toContain(answer === "allow" ? "turned on Messages" : "not now");
          expect(chats.workers()).toHaveLength(1);
          expect(chats.worker(id).startedAt).toBe(worker.startedAt);
          await until("report", () => t.fake.mainRequests.some((r) => r.lastUser.includes("Shopping resumed.")), 10000);
        }
        expect(chats.worker(id).question).toBeUndefined();
        await expect(t.host.call("cards.decline", { messageId })).rejects.toThrow();
        await turns.idle(parent);
        if (answer === "stop") {
          expect(t.fake.mainRequests.some((r) => r.lastUser.includes("Six ingredients."))).toBe(true);
          const messages = (await t.host.call("messages.list", { chatId: parent })).messages;
          expect(messages.filter((m) => m.author === "agent").map((m) => m.status)).toEqual(["complete", "complete"]);
        }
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
    provider + " opens a public page without a setup question",
    async () => {
      const visited: string[] = [];
      const engine = standInBrowser();
      const newTab = engine.newTab.bind(engine);
      engine.newTab = async (...args) =>
        Object.assign(await newTab(...args), {
          url: () => visited.at(-1) ?? "about:blank",
          waitForLoad: async () => {},
          waitForQuiet: async () => {},
          takeDialogs: () => [],
          evaluate: async () => undefined,
          evaluateAll: async () => [],
          snapshot: async () => "Public catalogue",
          goto: async (url: string) => {
            visited.push(url);
          },
        });
      const t = await startTestServer({
        provider,
        chatsBrowse: false,
        browserLaunch: async () => Object.assign(engine, { cdp: { send: async () => ({ cookies: [] }) } }),
      });
      try {
        const { chats, turns } = t.app.services;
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
          {
            tools: [
              {
                name: provider === "anthropic" ? "krewbot_browser_keep_open" : "mcp__krewbot__browser_keep_open",
                input: { browser: "b1", reason: "Continue in chat" },
              },
            ],
          },
          { text: "Finished the public task." },
        );
        const w = chats.createWorker(t.mainChatId, "Public page", { waiting: true });
        chats.addMessage(w.id, "system", [{ type: "text", text: "Visit the public page." }]);
        turns.fillSlots();
        await until("worker ended", () => chats.workers().some((worker) => worker.id === w.id && !!worker.endedAt), 15000);
        expect(JSON.stringify(t.fake.workerRequests.map((r) => r.body))).toContain("Public catalogue");
        expect(visited).toEqual(["https://example.com/"]);
        for (const id of [w.id, t.mainChatId]) expect(chats.openCardsIn(id, ["mac_access", "site_login"])).toHaveLength(0);
        expect(chats.worker(w.id).state).toBe("done");
        expect((await t.host.call("approvals.list", { status: "pending" })).approvals).toHaveLength(0);
        await turns.idle(t.mainChatId);
        const { browsers } = t.app.services;
        expect(browsers.get("b1")?.chatId).toBe(t.mainChatId);
        expect(browsers.list(w.id)).toHaveLength(0);
        const other = chats.create("Unrelated");
        expect(() => browsers.forAgent("b1", other.id)).toThrow();
        expect(() => browsers.forAgent("b1", w.id)).toThrow();
        const results: string[] = [];
        const tool = (action: string, input: Record<string, string>) => ({
          name: (provider === "anthropic" ? "krewbot_" : "mcp__krewbot__") + "browser_" + action,
          input,
        });
        t.fake.enqueue(
          { tools: [tool("list", {})] },
          (req) => {
            results.push(req.toolResults.at(-1)!.text);
            return { tools: [tool("snapshot", { browser: "b1" })] };
          },
          (req) => {
            results.push(req.toolResults.at(-1)!.text);
            return { tools: [tool("close", { browser: "b1" })] };
          },
          (req) => {
            results.push(req.toolResults.at(-1)!.text);
            return { text: "Done." };
          },
        );
        await t.ask(t.mainChatId, "Check that page and close it.");
        expect(results[0]).toContain("b1");
        expect(results[1]).toContain("Public catalogue");
        expect(results[2]).toContain("Closed b1");
        expect(browsers.list()).toHaveLength(0);
        expect(visited).toEqual(["https://example.com/"]);
      } finally {
        await t.stop();
      }
    },
    30000,
  );
}
