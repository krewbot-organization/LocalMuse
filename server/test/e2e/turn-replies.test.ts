import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { until } from "../support/wait.ts";
import { recentProblems } from "../../src/core/log.ts";
import { chatHeldOpen, startTestServer, textOf, type TestServer } from "../support/harness.ts";

for (const [provider, engine] of [
  ["claude-subscription", "claude"],
  ["anthropic", "opencode"],
] as const) {
  describe(`turn replies on ${engine}`, () => {
    let t: TestServer;
    let now: number;
    beforeEach(async () => {
      now = Date.parse("2030-01-01T10:00:00Z");
      t = await startTestServer({ provider, clock: () => now, resultWindowMs: 0 });
    }, 30_000);
    afterEach(async () => {
      t.app.services.turns.unfreeze();
      await t.stop();
    }, 30_000);

    function task(title: string, minute = 1) {
      return t.app.services.schedules.create({
        kind: "task",
        chatId: t.mainChatId,
        title,
        prompt: title,
        timeZone: "UTC",
        when: { cron: `${minute} * * * *` },
      }).id;
    }

    test("an alert links to its own answer when a second turn is already queued", async () => {
      const { turns, schedules } = t.app.services;
      task("Groceries");
      t.fake.enqueueWorker({ text: "Report ready" });
      t.fake.enqueue(
        () => {
          turns.sendSystem(t.mainChatId, "Other question");
          return { text: "Grocery reply" };
        },
        { text: "Unrelated reply" },
      );
      const order: string[] = [];
      let messageId: string | undefined;
      const off = t.host.onEvent((e) => {
        if (e.type === "alert" && e.title === "Groceries") {
          order.push(e.body);
          messageId = e.messageId;
        }
        if (e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message) === "Unrelated reply")
          order.push("follow-up");
      });
      now += 60_000;
      await schedules.tick();
      await turns.idle(t.mainChatId);
      const { messages } = await t.host.call("messages.list", { chatId: t.mainChatId });
      off();
      expect(order).toEqual(["Grocery reply", "follow-up"]);
      expect(messages.find((m) => m.id === messageId)).toMatchObject({
        author: "agent",
        parts: expect.arrayContaining([expect.objectContaining({ type: "text", text: "Grocery reply" })]),
      });
      await until("scheduled chat to release its idle hold", () => !chatHeldOpen(t, t.mainChatId));
      expect(t.fake.mainRequests).toHaveLength(2);
    }, 30_000);

    test("a handoff can pause a batch without answering it, and starting fresh drops a pending note", async () => {
      const { turns } = t.app.services;
      const ask = () => turns.systemReply(t.mainChatId, "Note", { hidden: true });
      t.fake.enqueue({ text: "First" }, { text: "Combined" });
      const first = ask();
      const a = ask(),
        b = ask();
      await turns.freeze("handoff");
      expect(textOf((await first)!)).toBe("First");
      turns.unfreeze();
      const reply = await a;
      expect(textOf(reply!)).toBe("Combined");
      expect((await b)?.id).toBe(reply!.id);
      await turns.freeze("handoff");
      const dropped = ask();
      await turns.startFresh(t.mainChatId);
      expect(await dropped).toBeUndefined();
    }, 30_000);

    test("pause lets an active worker report and leaves Run Now available", async () => {
      const { schedules } = t.app.services;
      const id = task("Paused during run");
      t.fake.enqueue({ text: "First answer" }, { text: "Manual answer" });
      t.fake.enqueueWorker(
        () => {
          schedules.update(id, { paused: true });
          return { text: "First report\nResult: first" };
        },
        { text: "Manual report\nResult: manual" },
      );
      now += 60_000;
      await schedules.tick();
      expect(schedules.get(id)).toMatchObject({ lastResult: "first", paused: true });
      expect(t.fake.mainRequests).toHaveLength(1);
      const alert = t.host.waitFor((e) => e.type === "alert" && e.title === "Paused during run" && e.body === "Manual answer");
      await t.host.call("schedules.runNow", { id });
      await alert;
      expect(schedules.get(id)).toMatchObject({ lastResult: "manual", paused: true });
    }, 30_000);

    test("deletion during execution keeps worker history without a stale report", async () => {
      const { schedules, chats } = t.app.services;
      const id = task("Removed");
      t.fake.enqueueWorker(() => {
        schedules.delete(id);
        return { text: "Old report" };
      });
      now += 60_000;
      await schedules.tick();
      expect(recentProblems().filter((line) => line.includes(id) && line.includes("ERROR"))).toEqual([]);
      expect(chats.workers().find((w) => w.scheduleId === id)?.state).toBe("done");
      expect(t.fake.mainRequests).toHaveLength(0);
    }, 30_000);

    test("an edited worker cannot report for its replacement, and queued deletions and pauses take effect", async () => {
      const { schedules } = t.app.services;
      const active = task("Active"),
        deleted = task("Deleted", 2),
        paused = task("Paused", 2);
      t.fake.enqueueWorker(() => {
        schedules.update(active, { prompt: "New" });
        schedules.update(active, { prompt: "Active" });
        schedules.delete(deleted);
        schedules.update(paused, { paused: true });
        return { text: "Old report\nResult: old\nTell the user: yes" };
      });
      now += 60_000;
      const first = schedules.tick();
      now += 60_000;
      await Promise.all([first, schedules.tick()]);
      expect(t.fake.workerRequests).toHaveLength(1);
      expect(t.fake.mainRequests).toHaveLength(0);
      expect(schedules.get(active).lastResult).toBeUndefined();
      // The next run still gets first-run visibility, even for a quiet result.
      t.fake.enqueueWorker({ text: "Fresh report\nResult: fresh\nTell the user: no" });
      now += 3600_000;
      await schedules.tick();
      expect(schedules.get(active).lastResult).toBe("fresh");
      expect(t.fake.mainRequests).toHaveLength(1);
      expect(t.fake.mainRequests[0]!.lastUser).toContain("Fresh report");
    }, 30_000);
  });
}
