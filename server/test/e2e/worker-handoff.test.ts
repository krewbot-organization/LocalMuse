import { until } from "../support/wait.ts";
import { test, expect } from "bun:test";
import { startTestServer } from "../support/harness.ts";
for (const provider of ["claude-subscription", "anthropic"] as const)
  test(
    provider + " saves the original requester’s report before publishing worker completion",
    async () => {
      const t = await startTestServer({ provider });
      try {
        const {
          chat: { id },
        } = await t.host.call("chats.create", { title: "Trip" });
        t.fake.enqueue(
          {
            tools: [
              provider === "anthropic"
                ? {
                    name: "subagent",
                    input: {
                      description: "Compare flights",
                      prompt: "Find Lisbon flights",
                      agent: "worker",
                    },
                  }
                : {
                    name: "Agent",
                    input: {
                      description: "Compare flights",
                      prompt: "Find Lisbon flights",
                      subagent_type: "worker",
                      run_in_background: true,
                    },
                  },
            ],
          },
          { text: "Started." },
          { text: "Sunny." },
          { text: "Cheapest 89.", hangMs: 2000 },
        );
        // Long enough to still run after the host's turn on a busy CI machine (1.6 s wasn't).
        t.fake.enqueueWorker({ text: "89 and 104", hangMs: 6000 });
        const owners: string[] = [];
        t.app.services.events.subscribe((e) => {
          if (e.type === "worker.upserted" && e.worker.state === "done" && e.worker.chatId === id) {
            const r = t.app.services.chats.unansweredMessages(id).find((m) => m.message.author === "system");
            owners.push(r?.sender ?? "missing");
          }
        });
        t.app.services.turns.send(id, "compare flights", {
          asker: "guest-account",
        });
        await t.app.services.turns.idle(id);
        await t.ask(id, "weather?");
        await until("worker active after the host takes over", async () => {
          const w = (await t.host.call("workers.list", {})).workers[0];
          return w?.state === "running" && t.app.services.chats.askerOf(id) === "";
        });
        await until("worker completion", () => owners.length > 0);
        expect(owners).toEqual(["guest-account"]);
        await until("final response", async () =>
          (await t.host.call("chats.list", {})).chats.some((c) => c.id === id && c.preview === "Cheapest 89." && !c.busy),
        );
      } finally {
        await t.stop();
      }
    },
    40000,
  );
