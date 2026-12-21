import { expect, test } from "bun:test";
import { pairDevice } from "../../src/client/client.ts";
import { decodePairingLink } from "../../src/protocol/http.ts";
import { startTestServer, standInBrowser } from "../support/harness.ts";
import { until } from "../support/wait.ts";

for (const provider of ["claude-subscription", "anthropic"] as const)
  for (const origin of ["phone", "host"])
    test(
      provider + " restores " + origin + " browser work on every reconnect",
      async () => {
        const t = await startTestServer({ provider, browserLaunch: async () => standInBrowser(), chatsBrowse: false });
        try {
          const { link } = await t.host.call("pairing.create", {});
          const paired = await pairDevice(t.baseUrl, decodePairingLink(link).code, "Phone", "iphone");
          let phone = await t.connect(t.baseUrl, paired.token);
          await phone.sync();
          const chatId = t.mainChatId;
          const snapshot = () => phone.call("session.ongoingWork", {});
          expect(await snapshot()).toEqual({});
          const description = "Compare flights",
            prompt = "Find three flights";
          t.fake.enqueue(
            {
              tools: [
                provider === "anthropic"
                  ? { name: "subagent", input: { description, prompt, agent: "worker" } }
                  : { name: "Agent", input: { description, prompt, subagent_type: "worker", run_in_background: true } },
              ],
            },
            { text: "Checking now." },
            { text: "Flights found.", hangMs: 700 },
          );
          t.fake.enqueueWorker({ text: "Results", hangMs: 1800 });
          await (origin === "phone" ? phone : t.host).call("messages.send", { chatId, text: "Find flights" });
          const w = await until("worker", async () => (await phone.call("workers.list", {})).workers[0]);
          const { browsers, turns, chats } = t.app.services;
          const page = await browsers.openPage(w.id, "about:blank");
          await turns.idle(chatId);
          for (let i = 0; i < 20; i++) {
            phone.close();
            phone = await t.connect(t.baseUrl, paired.token);
            await phone.sync();
            expect(chats.worker(w.id).state).toBe("running");
            expect(browsers.get(page.id)?.chatId).toBe(w.id);
            expect(await snapshot()).toMatchObject({ chatId });
          }
          await until("worker returned", () => chats.worker(w.id).state === "done");
          expect(await snapshot()).toMatchObject({ chatId });
          await until("final reply", async () =>
            (await phone.call("chats.list", {})).chats.some((c) => c.id === chatId && c.preview === "Flights found." && !c.busy),
          );
          expect(await snapshot()).toEqual({});
        } finally {
          await t.stop();
        }
      },
      20000,
    );
test("another person's worker never enters the owner's activity", async () => {
  const t = await startTestServer();
  try {
    const { chats } = t.app.services;
    const parent = t.mainChatId;
    const view = () => t.host.call("session.ongoingWork", {});
    chats.createWorker(parent, "Private", { asker: "guest" });
    expect(await view()).toEqual({});
    const first = chats.createWorker(parent, "First", { asker: "" });
    const second = chats.createWorker(parent, "Second", { asker: "", waiting: true });
    chats.endStopped(first.id);
    expect(await view()).toMatchObject({ chatId: parent });
    chats.endStopped(second.id);
    expect(await view()).toEqual({});
  } finally {
    await t.stop();
  }
});

for (const provider of ["claude-subscription", "anthropic"] as const)
  test(
    provider + " activity spans a schedule's run, pending report and synthesis",
    async () => {
      let now = Date.parse("2029-12-31T12:00Z");
      const t = await startTestServer({ provider, clock: () => now, resultWindowMs: 800 });
      try {
        const chatId = t.mainChatId;
        const { chats, schedules } = t.app.services;
        const snapshot = () => t.host.call("session.ongoingWork", {});
        const s = schedules.create({
          kind: "task",
          title: "Flight check",
          prompt: "Find Lisbon flights",
          chatId,
          timeZone: "UTC",
          when: { at: "2030-01-01T09:00" },
        });
        expect(await snapshot()).toEqual({});
        t.fake.enqueueWorker({ text: "Results", hangMs: 700 });
        t.fake.enqueue({ text: "Final report ready.", hangMs: 700 });
        now = s.nextRunAt! + 1;
        const done = schedules.tick();
        await until("scheduled run", () => chats.workers()[0]?.state === "running");
        expect(await snapshot()).toEqual({ chatId });
        await until("report pending", () => chats.pendingReports().length > 0);
        expect(await snapshot()).toEqual({ chatId });
        await until("synthesis", () => t.fake.mainRequests.length > 0);
        expect(await snapshot()).toEqual({ chatId });
        await done;
        await until("settled", async () => !(await snapshot()).chatId);
      } finally {
        await t.stop();
      }
    },
    20000,
  );
