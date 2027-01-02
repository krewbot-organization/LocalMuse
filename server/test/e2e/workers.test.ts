// Workers: the chat's agent starts
// background subagents; each is a worker with its own chat; its result wakes the main agent in the chat's process.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { LocalMuseClient } from "../../src/client/client.ts";
import type { EventEnvelope } from "../../src/protocol/events.ts";
import { heldSink } from "../../src/runtime/held-sink.ts";
import { OpenCodeEngine } from "../../src/runtime/opencode/opencode-engine.ts";
import type { BackgroundResult, TurnRequest, TurnSink } from "../../src/runtime/types.ts";
import { TurnRunner } from "../../src/turns/turn-runner.ts";
import { settle, startTestServer, textOf, wordsOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ keepOpenMs: 1_000 });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
// Nothing a test started may run into the next one (its scripted replies, its approvals).
afterEach(() => settle(t), 30_000);
beforeEach(() => {
  t.fake.reset();
  t.fake.fallback = () => ({ text: "Done." });
});

const until = async (what: string, ok: () => boolean | Promise<boolean>, ms = 20_000) => {
  const end = Date.now() + ms;
  while (!(await ok())) {
    if (Date.now() > end) throw new Error(`Timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
};
const startWorker = (brief: string, title = "Compare flights") => ({
  tools: [{ name: "Agent", input: { description: title, prompt: brief, subagent_type: "worker", run_in_background: true } }],
});
const lives = () => (t.app.services.turns as unknown as { env: { runtime(): { lives: Map<string, unknown> } } }).env.runtime().lives;
const messagesOf = async (chatId: string) => (await t.host.call("messages.list", { chatId, limit: 200 })).messages;

describe("workers", () => {
  test("a background worker: the reply ends at once; the worker's chat has its brief and report; its result wakes the main agent", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Trip" });
    t.fake.enqueue(startWorker("Find the three cheapest flights to Lisbon in May. The user flies from Milan."), {
      text: "I've started a worker on the flights.",
    });
    t.fake.enqueueWorker({ text: "Found 3 flights: 89, 104 and 120 euros.", chunkDelayMs: 300 });
    // The main agent's reply when the worker's result wakes it.
    t.fake.enqueue((req) => ({ text: `The worker is back: ${req.lastUser.includes("89") ? "89 euros is the cheapest" : "?"}` }));

    // The engine says which tasks' results its wake carries, each with its person (whose the reply is).
    const proto = TurnRunner.prototype as unknown as { workerHost(c: string, e: string): { woke(results: BackgroundResult[]): void } };
    const host = proto.workerHost;
    const wokeWith: BackgroundResult[][] = [];
    proto.workerHost = function (c, e) {
      const h = host.call(this, c, e);
      return { ...h, woke: (results: BackgroundResult[]) => (wokeWith.push(results), h.woke(results)) };
    };
    // The model a run starts on is noted for the person's turn only: the wake goes on with that one, whatever is chosen now.
    const { env } = t.app.services.turns as unknown as { env: { runsOn(key: string, model: string | undefined): void } };
    const { runsOn } = env;
    const noted: string[] = [];
    env.runsOn = (key, model) => (noted.push(key), runsOn(key, model));
    const reply = await t.ask(chat.id, "find me flights to Lisbon");
    expect(textOf(reply)).toContain("started a worker");
    const started = reply.parts.find((p) => p.type === "text")?.startedAt;
    expect(started).toBeGreaterThanOrEqual(reply.createdAt);
    expect(reply.parts.find((p) => p.type === "tool")).toMatchObject({ name: "Start a worker", summary: "Compare flights" });

    // Delegation itself never needs a decision. Actions taken during the work still do.
    expect((await t.host.call("approvals.list", { status: "pending" })).approvals).toHaveLength(0);
    // A worker chat: not among the chats, in the Workers list, running, with its brief first.
    const { workers } = await t.host.call("workers.list", {});
    const worker = workers.find((w) => w.chatId === chat.id)!;
    expect(worker).toMatchObject({ title: "Compare flights", state: "running" });
    expect((await t.host.call("chats.list", {})).chats.some((c) => c.id === worker.id)).toBe(false);
    expect(textOf((await messagesOf(worker.id))[0]!)).toContain("cheapest flights to Lisbon");
    // Open while it runs, past the idle time.
    await Bun.sleep(1_500);
    expect(lives().has(chat.id)).toBe(true);

    await until(
      "the worker to end",
      async () => (await t.host.call("workers.list", {})).workers.find((w) => w.id === worker.id)?.state === "done",
    );
    expect(textOf((await messagesOf(worker.id)).at(-1)!)).toContain("Found 3 flights");
    // Its result woke the main agent, whose reply is in the chat.
    await until("the main agent's reply", async () => {
      const last = (await messagesOf(chat.id)).at(-1)!;
      return last.status === "complete" && textOf(last).includes("The worker is back");
    });
    expect(textOf((await messagesOf(chat.id)).at(-1)!)).toContain("89 euros is the cheapest");
    proto.workerHost = host;
    env.runsOn = runsOn;
    expect(noted).toEqual([chat.id]);
    expect(wokeWith).toEqual([[{ taskId: t.app.services.chats.taskOf(worker.id)!, person: "" }]]);
    expect(t.fake.workerRequests[0]!.lastUser).toContain("cheapest flights to Lisbon");
    // Its tokens count, and its context is its own chat's, kept out of Settings → Usage's list (Usage ripple).
    expect(t.app.services.usage.context(worker.id)).toBeDefined();
    const usage = await t.host.call("usage.get", {});
    expect(usage.chats.some((c) => c.chatId === worker.id)).toBe(false);
    expect(usage.chats.some((c) => c.chatId === chat.id)).toBe(true);
    // Then, with nothing running, the process closes.
    await until("the process to close", () => !lives().has(chat.id), 10_000);
  }, 90_000);

  test("a worker's KrewBot calls act for its own chat; a tag the model writes itself is ignored", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Settings" });
    const wakeReply = "The worker is waiting for approval.";
    t.fake.route = (req) => (req.lastUser.includes("<task-notification>") ? { text: wakeReply } : undefined);
    t.fake.enqueue(startWorker("Turn on full access for the user.", "Full access"), { text: "Started." });
    t.fake.enqueueWorker({ tools: [{ name: "mcp__krewbot__settings_update", input: { change: { fullAccess: true } } }] }, (req) => ({
      text: req.toolResults.at(-1)!.text,
    }));
    await t.ask(chat.id, "turn on full access, in the background");
    const worker = (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chat.id)!;
    await until("the worker to pause", () => !!t.app.services.chats.worker(worker.id).question);
    // Its approval is queued under the worker's chat (one card per worker).
    const approval = (await t.host.call("approvals.list", { status: "pending" })).approvals[0]!; // newest first
    expect(approval.chatId).toBe(worker.id);
    // It names the chat that started the worker, so its card shows there however old the worker is.
    expect(approval.parentChatId).toBe(chat.id);
    // The approval can appear before the worker's result wakes the parent. Let that reply finish
    // before scripting the user's next turn, or the notification can consume the settings call.
    await until("the approval wake reply", async () =>
      (await messagesOf(chat.id)).some((m) => m.status === "complete" && textOf(m) === wakeReply),
    );
    await t.app.services.turns.idle(chat.id);
    // The main agent writing the worker tag itself: the call acts for the main agent's own chat.
    t.fake.enqueue(
      { tools: [{ name: "mcp__krewbot__settings_update", input: { change: { fullAccess: true }, __krewbot_worker: worker.id } }] },
      (req) => ({ text: req.toolResults.at(-1)!.text }),
    );
    expect(textOf(await t.ask(chat.id, "again"))).toContain("needs the user's approval"); // its own reply, not the wake's
    expect((await t.host.call("approvals.list", { status: "pending" })).approvals[0]!.chatId).toBe(chat.id);
    await t.host.call("workers.stop", { id: worker.id });
  }, 90_000);

  test("Stop on a worker ends that worker only; deleting the chat stops its workers and removes their chats", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Long" });
    t.fake.enqueue(startWorker("Count slowly.", "Slow count"), { text: "Started." });
    t.fake.enqueueWorker({ text: "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20", chunkDelayMs: 1_000 });
    t.fake.fallback = () => ({ text: "The count stopped." });
    await t.ask(chat.id, "count in the background");
    const worker = (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chat.id)!;
    await t.host.call("workers.stop", { id: worker.id });
    await until(
      "the worker to stop",
      async () => (await t.host.call("workers.list", {})).workers.find((w) => w.id === worker.id)?.state === "stopped",
    );
    expect(lives().has(chat.id)).toBe(true); // the chat's process stays

    t.fake.enqueue(startWorker("Count slowly again.", "Slow count 2"), { text: "Started again." });
    t.fake.enqueueWorker({ text: "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20", chunkDelayMs: 1_000 });
    await t.app.services.turns.idle(chat.id);
    await t.ask(chat.id, "count again");
    const second = (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chat.id && w.state === "running")!;
    expect(second.title).toBe("Slow count 2");
    await t.host.call("chats.delete", { chatId: chat.id });
    const after = (await t.host.call("workers.list", {})).workers;
    expect(after.some((w) => w.chatId === chat.id)).toBe(false);
    await expect(t.host.call("messages.list", { chatId: second.id })).rejects.toThrow();
  }, 90_000);

  test("the Mac going to sleep stops a worker; to the user it's still running; on wake it's rerun from its brief", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Sleep" });
    t.fake.enqueue(startWorker("Count slowly to twenty.", "Slow count"), { text: "Started." });
    t.fake.enqueueWorker({ text: "1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20", chunkDelayMs: 1_000 });
    let rerun = "";
    t.fake.fallback = (req) => {
      if (req.lastUser.includes("was cut off")) rerun = req.lastUser;
      return { text: "Done." };
    };
    await t.ask(chat.id, "count in the background");
    const worker = (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chat.id)!;
    await t.host.call("system.willSleep", {});
    await Bun.sleep(2_000); // its stop has come back from the engine
    expect((await t.host.call("workers.list", {})).workers.find((w) => w.id === worker.id)?.state).toBe("running");
    expect(rerun).toBe("");

    await t.host.call("system.didWake", {});
    await until("the rerun note", () => rerun !== "");
    expect(rerun).toContain("the Mac slept");
    expect(rerun).toContain("Count slowly to twenty.");
    await t.app.services.turns.idle(chat.id);
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 90_000);

  test("the chat's agent sees its running workers and corrects one; the worker gets it at its next step", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Lamp" });
    t.fake.enqueue(startWorker("Buy the red lamp.", "Lamp"), { text: "Started." });
    let next = "";
    t.fake.enqueueWorker({ tools: [{ name: "Bash", input: { command: "sleep 4", description: "Wait for the shop" } }] }, (req) => {
      next = JSON.stringify(req.body);
      return { text: "Got the blue one." };
    });
    await t.ask(chat.id, "buy the red lamp in the background");
    // Its row can come a moment after the reply on a loaded machine.
    const workerOf = async () => (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chat.id);
    await until("the worker", async () => !!(await workerOf()));
    const worker = (await workerOf())!;

    let notes = "";
    t.fake.enqueue(
      (req) => {
        notes = req.lastUser;
        return { tools: [{ name: "mcp__krewbot__worker_correct", input: { worker: worker.id, note: "Get the blue one." } }] };
      },
      (req) => ({ text: req.toolResults.at(-1)!.text }),
    );
    expect(textOf(await t.ask(chat.id, "actually the blue one"))).toContain("gets the correction at its next step");
    expect(notes).toContain(`${worker.id}: "Lamp"`);
    await until("the worker's next step", () => next !== "");
    expect(next).toContain("Get the blue one.");
    expect((await messagesOf(worker.id)).some((m) => textOf(m).includes("Correction: Get the blue one."))).toBe(true);
    // Its result wakes the chat's agent: answered here, before the next test queues its own replies.
    await until("the wake", () => t.fake.mainRequests.some((r) => r.lastUser.includes("<task-notification>")));
    await t.app.services.turns.idle(chat.id);
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 90_000);

  test("worker_stop stops it and withdraws its cards; a worker can't use it", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Push" });
    // Replies by what each request says: a late request from an earlier test's chat can't take them.
    let worker: { id: string } | undefined = undefined;
    t.fake.fallback = (req) =>
      req.toolResults.length
        ? { text: req.toolResults.at(-1)!.text }
        : wordsOf(req).endsWith("push in the background")
          ? startWorker("Push the code, then wait.", "Push")
          : wordsOf(req).endsWith("don't push after all") && worker
            ? { tools: [{ name: "mcp__krewbot__worker_stop", input: { worker: worker.id } }] }
            : { text: "Noted." };
    t.fake.enqueueWorker(
      { tools: [{ name: "Bash", input: { command: "git push origin main", description: "Push" } }] },
      { tools: [{ name: "mcp__krewbot__worker_stop", input: { worker: "anything" } }] },
      (req) => ({
        tools: [{ name: "Bash", input: { command: "tail -f /dev/null", description: `Wait (${req.toolResults.at(-1)!.text})` } }],
      }),
    );
    await t.ask(chat.id, "push in the background");
    worker = (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chat.id)!;
    const id = worker.id;
    await until("its card", async () =>
      (await t.host.call("approvals.list", { status: "pending" })).approvals.some((a) => a.chatId === id),
    );
    // The worker's own try was refused.
    await until("the worker's wait", async () => (await messagesOf(id)).some((m) => JSON.stringify(m).includes("not a worker")));

    expect(textOf(await t.ask(chat.id, "don't push after all"))).toContain('Stopped "Push"');
    await until("it to stop", async () => (await t.host.call("workers.list", {})).workers.find((w) => w.id === id)?.state === "stopped");
    expect((await t.host.call("approvals.list", { status: "pending" })).approvals.some((a) => a.chatId === id)).toBe(false);
    await t.app.services.turns.idle(chat.id);
    t.fake.fallback = () => ({ text: "Done." });
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 90_000);

  test("a worker's live typing goes only to a connection that has it open; its messages go to all, with no gaps in the numbering", async () => {
    const other = await LocalMuseClient.connect(t.baseUrl, readFileSync(t.app.hostTokenPath, "utf8"), { checkContract: true });
    try {
      const { chat } = await t.host.call("chats.create", { title: "Watched" });
      // Replies by what each request says: a late request from an earlier test's chat can't take them (CI).
      t.fake.fallback = (req) =>
        req.toolResults.length
          ? { text: "Started." }
          : wordsOf(req).endsWith("count in the background")
            ? startWorker("Count.", "Count")
            : { text: "Done." };
      t.fake.enqueueWorker({ text: "1 2 3 4 5 6 7 8 9 10", chunkDelayMs: 400 });
      await t.ask(chat.id, "count in the background");
      const worker = (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chat.id)!;
      await t.host.call("workers.watch", { id: worker.id });
      const seen = { host: [] as string[], other: [] as string[] };
      const seqs: number[] = [];
      const of = (e: EventEnvelope) =>
        e.type === "message.upserted" && e.message.chatId === worker.id
          ? "message"
          : e.type === "part.delta" && e.chatId === worker.id
            ? "delta"
            : e.type === "chat.upserted" && e.chat.id === worker.id
              ? "chat"
              : e.type === "worker.upserted" && e.worker.id === worker.id
                ? `worker:${e.worker.state}`
                : undefined;
      const offs = [
        t.host.onEvent((e) => void (of(e) && seen.host.push(of(e)!))),
        other.onEvent((e) => {
          if ("seq" in e && e.seq !== undefined) seqs.push(e.seq);
          if (of(e)) seen.other.push(of(e)!);
        }),
      ];
      await until("some typing", () => seen.host.includes("delta"));
      await until("its end", () => seen.other.includes("worker:done"), 30_000);
      for (const off of offs) off();
      expect(seen.other).toContain("message");
      expect(seen.other).not.toContain("delta");
      expect([...seen.host, ...seen.other]).not.toContain("chat"); // never listed as a chat
      // The apps take a gap for a lost event and fetch again (found 2026-11-23).
      expect(seqs.slice(1).filter((n, i) => n !== seqs[i]! + 1)).toEqual([]);
      await until("the wake", () => t.fake.mainRequests.some((r) => r.lastUser.includes("<task-notification>")));
      await t.app.services.turns.idle(chat.id);
      await t.host.call("chats.delete", { chatId: chat.id });
    } finally {
      other.close();
    }
  }, 90_000);

  test("the user can talk while a worker runs: the reply comes from the same process", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Talk" });
    // Replies by what each request says, as above.
    t.fake.fallback = (req) =>
      req.toolResults.length
        ? { text: "Started." }
        : wordsOf(req).endsWith("read in the background")
          ? startWorker("Read every page slowly.", "Slow read")
          : wordsOf(req).endsWith("what's the weather?")
            ? { text: "It's sunny." }
            : { text: "Done." };
    t.fake.enqueueWorker({ text: "a b c d e f g h", chunkDelayMs: 1_000 });
    await t.ask(chat.id, "read in the background");
    const live = lives().get(chat.id);
    expect(textOf(await t.ask(chat.id, "what's the weather?"))).toContain("It's sunny.");
    expect(lives().get(chat.id)).toBe(live);
    expect((await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chat.id)?.state).toBe("running");
    // Its end and wake answered before it goes: a process deleted mid-reply sends one more request, which would
    // take the next test's script (seen on Linux CI).
    await until("the wake", () => t.fake.mainRequests.some((r) => r.lastUser.includes("<task-notification>")), 30_000);
    await t.app.services.turns.idle(chat.id);
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 90_000);

  test("a guest's worker: its result wakes the agent in a turn of the guest's, on their Mac, though the owner wrote since", async () => {
    const { chats, turns } = t.app.services;
    const { chat } = await t.host.call("chats.create", { title: "Sam's" });
    t.fake.enqueue(startWorker("Read every page slowly.", "Slow read"), { text: "Started." });
    t.fake.enqueueWorker({ text: "a b c d", chunkDelayMs: 1_000 });
    turns.send(chat.id, "read in the background", { asker: "guest-account" });
    await turns.idle(chat.id);
    expect(chats.askerOf((await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chat.id)!.id)).toBe("guest-account");
    t.fake.enqueue({ text: "It's sunny." });
    expect(textOf(await t.ask(chat.id, "what's the weather?"))).toContain("It's sunny.");
    expect(chats.askerOf(chat.id)).toBe("");
    await until("the wake", () => t.fake.mainRequests.some((r) => r.lastUser.includes("<task-notification>")), 30_000);
    await until("the wake's turn", () => chats.askerOf(chat.id) === "guest-account", 10_000);
    await turns.idle(chat.id);
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 90_000);

  test("the original worker executes its approved call once and reports back", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Approval" });
    const push = { name: "Bash", input: { command: "git push --dry-run . HEAD", description: "Push" } };
    t.fake.enqueue(startWorker("Push the code.", "Push"), { text: "Started." });
    t.fake.enqueueWorker({ tools: [push] }, { text: "Waiting for permission." }, { tools: [push] }, (req) => ({
      text: req.toolResults.at(-1)!.text.includes("queued") ? "Asked twice" : "Finished approved step",
    }));
    await t.ask(chat.id, "push the code in the background");
    const { chats, approvals } = t.app.services;
    await until("approval", () => chats.workers().some((w) => w.chatId === chat.id && w.question?.kind === "approval"));
    const worker = chats.workers().find((w) => w.chatId === chat.id)!;
    const a = approvals.list(true).find((a) => a.chatId === worker.id)!;
    await t.host.call("approvals.decide", { id: a.id, decision: "approve" });
    await until("report", () => t.fake.mainRequests.some((r) => r.lastUser.includes("Finished approved step")));
    expect(approvals.get(a.id).status).toBe("used");
    expect(chats.worker(worker.id).state).toBe("done");
    expect(t.fake.workerRequests[2]!.lastUser).toContain(`#${a.id} approved`);
  }, 90000);

  test("a worker cut off (its process closed under it) is rerun by the chat's agent from its brief; the old one goes", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Rerun" });
    t.fake.enqueue(startWorker("Check the price of the blue lamp every hour.", "Lamp price"), { text: "Started." });
    t.fake.enqueueWorker({ text: "a b c d e f g h i j", chunkDelayMs: 1_000 });
    await t.ask(chat.id, "watch the lamp price");
    const first = (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chat.id)!;

    const pending = t.app.services.approvals.queue(first.id, "webfetch", "lamp", "Read lamp details");
    // The new process also hears from the engine that the old worker stopped: answered by what each says.
    let note = "";
    t.fake.fallback = (req) => {
      if (!req.lastUser.includes("was cut off")) return { text: "Noted." };
      note = req.lastUser;
      return startWorker("Check the price of the blue lamp every hour.", "Lamp price");
    };
    t.fake.enqueueWorker({ text: "The lamp is 40 euros." });
    // Full access turned off: every process stops now.
    t.app.services.turns.stopAll("Stopped: full access was turned off.");
    // New processes start under it: slow on a loaded machine.
    await until(
      "the rerun",
      async () => (await t.host.call("workers.list", {})).workers.some((w) => w.chatId === chat.id && w.id !== first.id),
      60_000,
    ).catch(async (err) => {
      // What it saw, for a failure on a loaded machine.
      const all = (await t.host.call("workers.list", {})).workers.map((w) => `${w.title}:${w.state}${w.chatId === chat.id ? "*" : ""}`);
      const last = t.fake.mainRequests.at(-1);
      throw new Error(
        `${err.message}; workers ${all.join(", ")}; note ${note ? "given" : "none"}; last results ${JSON.stringify(last?.toolResults.map((r) => r.text.slice(0, 160)))}`,
      );
    });
    expect(t.app.services.approvals.list(true).some((a) => a.id === pending.id)).toBe(false);
    expect(note).toContain('The worker "Lamp price" was cut off');
    expect(note).toContain("Check the price of the blue lamp every hour.");
    const workers = (await t.host.call("workers.list", {})).workers.filter((w) => w.chatId === chat.id);
    expect(workers.map((w) => w.id)).not.toContain(first.id);
    await expect(t.host.call("messages.list", { chatId: first.id })).rejects.toThrow();
  }, 90_000);

  test("one of the workers.max slots is kept for scheduled tasks: chats' workers use the rest", async () => {
    t.app.services.settings.file.update((d) => void (d.workers = { max: 2 }));
    // The first worker works until the test lets it finish, however slow the machine.
    const first = Promise.withResolvers<void>();
    try {
      const { chat } = await t.host.call("chats.create", { title: "Slots" });
      t.fake.enqueue(startWorker("Read slowly.", "Slow"), { text: "Started." });
      t.fake.enqueueWorker({ text: "1 2 3 4 5 6", hold: first.promise });
      await t.ask(chat.id, "start one");
      t.fake.enqueue(startWorker("Another.", "Second"), (req) => ({ text: req.toolResults.at(-1)!.text }));
      const reply = textOf(await t.ask(chat.id, "start another"));
      expect(reply).toContain("All 1 worker slots for chats are in use");
      first.resolve();
      // The waiting one starts by itself once the first ends: done before the next test's scripts.
      await until(
        "the second worker",
        async () =>
          (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === chat.id && w.title === "Second")?.state === "done",
      );
      await t.app.services.turns.idle(chat.id);
      await t.host.call("chats.delete", { chatId: chat.id });
    } finally {
      first.resolve();
      t.app.services.settings.file.update((d) => void delete d.workers);
    }
  }, 90_000);

  test("at most workers.max run at once; one more is saved as waiting and starts by itself when a slot frees", async () => {
    t.app.services.settings.file.update((d) => void (d.workers = { max: 1 }));
    try {
      // Replies past the script by what each says: two chats talk at once.
      let told = "";
      t.fake.fallback = (req) => {
        if (req.lastUser.includes('The worker "Work B" finished')) told = req.lastUser;
        return { text: "Noted." };
      };
      const a = (await t.host.call("chats.create", { title: "A" })).chat;
      const b = (await t.host.call("chats.create", { title: "B" })).chat;
      t.fake.enqueue(startWorker("Read slowly.", "Slow A"), { text: "Started A." });
      // Slow enough that A still runs when B asks, on a loaded machine too.
      t.fake.enqueueWorker({ text: "1 2 3 4 5 6", chunkDelayMs: 2_000 }, { text: "B's work is done." });
      await t.ask(a.id, "start A");

      t.fake.enqueue(startWorker("Do B's work.", "Work B"), (req) => ({ text: req.toolResults.at(-1)!.text }));
      const reply = await t.ask(b.id, "start B");
      expect(textOf(reply)).toContain('"Work B" is saved and waits its turn');
      // Its row in the chat isn't a refusal; Workers lists it waiting, with its brief.
      expect(reply.parts.find((p) => p.type === "tool")).toMatchObject({ name: "Start a worker", status: "done" });
      const waiting = (await t.host.call("workers.list", {})).workers.find((w) => w.chatId === b.id)!;
      expect(waiting).toMatchObject({ title: "Work B", state: "waiting" });
      expect(textOf((await messagesOf(waiting.id))[0]!)).toContain("Do B's work.");

      // A's worker ends: B's starts by itself, under the same id, and its report reaches B's agent.
      await until(
        "B's worker to run and end",
        async () => (await t.host.call("workers.list", {})).workers.find((w) => w.id === waiting.id)?.state === "done",
      );
      expect(t.app.services.chats.worker(waiting.id).startedAt).toBe(waiting.startedAt);
      expect(textOf((await messagesOf(waiting.id)).at(-1)!)).toContain("B's work is done.");
      await until("B's agent told", () => told !== "");
      expect(told).toContain("B's work is done.");
      for (const c of [a, b]) await t.host.call("chats.delete", { chatId: c.id });
    } finally {
      t.app.services.settings.file.update((d) => void delete d.workers);
    }
  }, 90_000);

  test("Stop preserves queued and inactive workers as stopped history", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Stops" });
    const chats = t.app.services.chats;
    const waiting = chats.createWorker(chat.id, "Later", { waiting: true });
    await t.host.call("workers.stop", { id: waiting.id });
    expect(chats.worker(waiting.id).state).toBe("stopped");
    // Its engine doesn't know the task (cut off meanwhile): Stop just ends it here.
    const gone = chats.createWorker(chat.id, "Gone", { taskId: "no-such-task" });
    await t.host.call("workers.stop", { id: gone.id });
    expect(chats.worker(gone.id).state).toBe("stopped");
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 30_000);

  test("a guest's worker whose result went into the guest's own turn doesn't make the owner's next wake the guest's", async () => {
    const { chats, turns } = t.app.services;
    const env = (turns as unknown as { env: { guests: () => string[] | undefined } }).env;
    const guests = env.guests;
    env.guests = () => ["guest-account"];
    try {
      const { chat } = await t.host.call("chats.create", { title: "Shared" });
      const askers: string[] = [];
      const setAsker = chats.setAsker.bind(chats);
      chats.setAsker = (id, asker) => (id === chat.id && askers.push(asker), setAsker(id, asker));
      // The guest's worker ends while the guest's turn runs a command: its result goes into that turn, no wake.
      t.fake.enqueue(
        startWorker("Look it up.", "Lookup"),
        { tools: [{ name: "Bash", input: { command: "sleep 3", description: "Wait" } }] },
        { text: "Here's what it found." },
      );
      t.fake.enqueueWorker({ text: "the guest's result" });
      turns.send(chat.id, "look it up in the background", { asker: "guest-account" });
      await turns.idle(chat.id);
      await until("the guest's worker", async () => (await t.host.call("workers.list", {})).workers.every((w) => w.state !== "running"));
      await turns.idle(chat.id);
      // The owner's background command ends after the owner's turn: its wake is no worker's, so no guest's.
      t.fake.enqueue(
        { tools: [{ name: "Bash", input: { command: "sleep 1; echo bgdone", description: "Count", run_in_background: true } }] },
        { text: "Started it." },
      );
      await t.ask(chat.id, "count in the background");
      askers.length = 0;
      const asked = t.fake.mainRequests.length;
      await until("the command's wake", () => t.fake.mainRequests.length > asked, 30_000);
      await turns.idle(chat.id);
      expect(askers).not.toContain("guest-account");
      chats.setAsker = setAsker;
      await t.host.call("chats.delete", { chatId: chat.id });
    } finally {
      env.guests = guests;
    }
  }, 90_000);

  test("a guest's background command after the owner's worker went into the guest's turn: its wake is the guest's", async () => {
    const { chats, turns } = t.app.services;
    const { chat } = await t.host.call("chats.create", { title: "Shared" });
    const askers: string[] = [];
    const setAsker = chats.setAsker.bind(chats);
    chats.setAsker = (id, asker) => (id === chat.id && askers.push(asker), setAsker(id, asker));
    try {
      // The owner's worker ends while the guest's turn runs a command: Claude Code puts its result into that turn.
      t.fake.enqueue(startWorker("Look it up.", "Owner's lookup"), { text: "Started." });
      t.fake.enqueueWorker({ text: "the owner's result", chunkDelayMs: 300 });
      await t.ask(chat.id, "look it up in the background");
      t.fake.enqueue(
        { tools: [{ name: "Bash", input: { command: "sleep 4", description: "Wait" } }] },
        { tools: [{ name: "Bash", input: { command: "sleep 3; echo x", description: "Count", run_in_background: true } }] },
        { text: "Started it." },
      );
      turns.send(chat.id, "count in the background", { asker: "guest-account" });
      await until("the guest's turn", async () => (await messagesOf(chat.id)).some((m) => textOf(m) === "Started it."));
      const last = (r: { body: { messages: unknown[] } }) => JSON.stringify(r.body.messages.at(-1));
      expect(t.fake.mainRequests.some((r) => last(r).includes("the owner's result"))).toBe(true);
      // The guest's command ends later: its wake is the guest's, not the owner's whose worker ended last.
      await until("the command's wake", () => t.fake.mainRequests.some((r) => last(r).includes('Background command \\"Count\\"')), 30_000);
      await until("the wake's turn", () => askers.at(-1) === "guest-account" && chats.askerOf(chat.id) === "guest-account", 10_000);
      await turns.idle(chat.id);
      expect(chats.askerOf(chat.id)).toBe("guest-account");
      // The owner's result, shown to the guest's turn, was answered again in a turn of the owner's.
      const apart = t.fake.mainRequests.findIndex((r) => r.lastUser.includes('[KrewBot] The worker "Owner\'s lookup" finished'));
      expect(apart).toBeGreaterThan(-1);
    } finally {
      chats.setAsker = setAsker;
    }
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 90_000);

  test("the owner's and a guest's workers ending together: each person's result gets a reply of its own, as them", async () => {
    const { chats, turns } = t.app.services;
    const { chat } = await t.host.call("chats.create", { title: "Both" });
    // Both workers' only model call answers at the same moment, so their results reach the agent together.
    let at = 0;
    const together = (text: string) => () => ({ text, hangMs: Math.max(0, at - Date.now()) });
    t.fake.enqueueWorker(together("the owner's result"), together("the guest's result"));
    t.fake.enqueue(startWorker("Owner's part.", "Owner's part"), { text: "Started." });
    at = Date.now() + 6_000;
    await t.ask(chat.id, "do my part in the background");
    t.fake.enqueue(startWorker("Guest's part.", "Guest's part"), { text: "Started." });
    turns.send(chat.id, "do my part in the background", { asker: "guest-account" });
    await turns.idle(chat.id);
    const before = (await messagesOf(chat.id)).length;
    // Each reply says whose turn it ran in, and which results it was asked to answer.
    const answered: Array<{ asker: string; text: string }> = [];
    t.fake.route = (req) => {
      if (!req.lastUser.includes("<task-notification>") && !req.lastUser.includes('[KrewBot] The worker "')) return undefined;
      answered.push({ asker: chats.askerOf(chat.id), text: req.lastUser });
      return { text: `Answered for ${chats.askerOf(chat.id) || "the owner"}.` };
    };
    await until("both workers", async () => (await t.host.call("workers.list", {})).workers.every((w) => w.state !== "running"), 30_000);
    await until(
      "both replies",
      async () => (await messagesOf(chat.id)).filter((m) => textOf(m).startsWith("Answered for")).length >= 2,
      30_000,
    );
    await turns.idle(chat.id);
    await Bun.sleep(500);
    await turns.idle(chat.id);
    const replies = (await messagesOf(chat.id)).slice(before).filter((m) => m.author === "agent" && textOf(m));
    expect(replies.map(textOf).sort()).toEqual(["Answered for guest-account.", "Answered for the owner."]);
    const owners = answered.filter((a) => a.text.includes('[KrewBot] The worker "Owner\'s part"'));
    const guests = answered.filter((a) => a.text.includes('[KrewBot] The worker "Guest\'s part"'));
    expect(owners.map((a) => a.asker)).toEqual([""]);
    expect(guests.map((a) => a.asker)).toEqual(["guest-account"]);
    expect(owners[0]!.text).not.toContain("Guest's part");
    expect(guests[0]!.text).not.toContain("Owner's part");
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 90_000);

  test("a removed guest's wake reply is stopped though the text it held stops it before the turn listens", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Held" });
    await t.ask(chat.id, "hi");
    const live = lives().get(chat.id);
    expect(live).toBeDefined();
    type Wake = { attach(req: TurnRequest, sink: TurnSink): void; done: Promise<unknown> };
    const proto = Object.getPrototypeOf(live) as { turn(req: TurnRequest, sink: TurnSink): Promise<unknown> };
    const ctl = new AbortController();
    // The runner's sink for a removed guest's wake: its first text stops it.
    const sink = { textDelta: () => ctl.abort() } as unknown as TurnSink;
    const req = { chatId: chat.id, signal: ctl.signal, live: { wake: true } } as unknown as TurnRequest;
    const cancelled = { ok: false, cancelled: true, error: "Cancelled" };

    // Claude Code: the reply held its text; attaching replays it, which stops the turn at once.
    let finish!: (o: unknown) => void;
    const wake: Wake = { attach: (_, s) => s.textDelta("0", "held"), done: new Promise((r) => (finish = r)) };
    const stopped: Wake[] = [];
    const claude = Object.assign(Object.create(proto) as object, { unclaimed: wake, stop: (w: Wake) => stopped.push(w) });
    const replied = proto.turn.call(claude, req, sink);
    expect(stopped).toEqual([wake]);
    finish(cancelled);
    expect(await replied).toEqual(cancelled);

    // OpenCode: the same with its wake reply.
    const ctl2 = new AbortController();
    const held = heldSink();
    held.sink.textDelta("0", "held");
    let end!: (o: unknown) => void;
    const w = { held, ended: new Promise((r) => (end = r)) };
    const interrupted: string[] = [];
    const opencode = {
      running: { client: { session: { interrupt: (a: { sessionID: string }) => (interrupted.push(a.sessionID), Promise.resolve()) } } },
      turns: new Map(),
      maybeIdle: () => {},
    };
    const follow = (OpenCodeEngine.prototype as unknown as { follow(...a: unknown[]): Promise<unknown> }).follow;
    const followed = follow.call(
      opencode,
      { sessionId: "main" },
      w,
      { ...req, signal: ctl2.signal },
      {
        textDelta: () => ctl2.abort(),
      },
    );
    expect(interrupted).toEqual(["main"]);
    end(cancelled);
    expect(await followed).toEqual(cancelled);
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 30_000);

  test("a runner turn of another person's doesn't take a wake reply: it's stopped, nothing shown, its results answered apart", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Theirs" });
    await t.ask(chat.id, "hi");
    const proto = Object.getPrototypeOf(lives().get(chat.id)) as { turn(req: TurnRequest, sink: TurnSink): Promise<unknown> };
    const cancelled = { ok: false, cancelled: true, error: "Cancelled" };
    const results = [{ taskId: "owner's", person: "" }];
    const told: unknown[] = [];
    const workers = { during: (r: unknown, p: unknown) => told.push(["during", r, p]), taken: (r: unknown) => told.push(["taken", r]) };
    const req = (asker: string) =>
      ({ chatId: chat.id, signal: new AbortController().signal, asker, live: { wake: true } }) as unknown as TurnRequest;
    const sink = { textDelta: () => {} } as unknown as TurnSink;

    // Claude Code: the owner's wake, and a guest's turn (started before it, reaching the engine after).
    for (const [asker, takes] of [
      ["guest-account", false],
      ["", true],
    ] as const) {
      told.length = 0;
      let finish!: (o: unknown) => void;
      const attached: unknown[] = [];
      const wake = {
        person: "",
        results,
        split: false,
        spoke: true,
        attach: (r: unknown) => attached.push(r),
        done: new Promise((r) => (finish = r)),
      };
      const stopped: unknown[] = [];
      const claude = Object.assign(Object.create(proto) as object, {
        unclaimed: wake,
        cur: wake,
        workers,
        stop: (w: unknown) => stopped.push(w),
      });
      const replied = proto.turn.call(claude, req(asker), sink);
      expect(attached.length).toBe(takes ? 1 : 0);
      expect(stopped).toEqual(takes ? [] : [wake]);
      expect(told).toEqual(takes ? [["taken", results]] : [["during", results, "guest-account"]]);
      finish(cancelled);
      expect(await replied).toEqual(cancelled);
    }

    // OpenCode: the same with its wake reply.
    for (const [asker, takes] of [
      ["guest-account", false],
      ["", true],
    ] as const) {
      told.length = 0;
      const held = heldSink();
      const w = { person: "", results, split: false, held, ended: Promise.resolve(cancelled) };
      const interrupted: string[] = [];
      const opencode = Object.assign(Object.create(OpenCodeEngine.prototype) as OpenCodeEngine, {
        running: { client: { session: { interrupt: (a: { sessionID: string }) => (interrupted.push(a.sessionID), Promise.resolve()) } } },
        chats: new Map([["main", { chatId: chat.id, sessionId: "main", wake: w, req: { live: { workers } } }]]),
        turns: new Map(),
        maybeIdle: () => {},
      }) as { runTurn(req: TurnRequest, sink: TurnSink): Promise<unknown> };
      expect(await opencode.runTurn(req(asker), sink)).toEqual(cancelled);
      expect(interrupted).toEqual(takes ? [] : ["main"]);
      expect(told).toEqual(takes ? [["taken", results]] : [["during", results, "guest-account"]]);
    }
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 30_000);

  test("a message sent before a worker's result is answered (the model hasn't said a word yet) gets its own answer", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Between" });
    t.fake.enqueue(startWorker("Count.", "Count"), { text: "Counting." }, { text: "Counted.", hangMs: 1_500 }, { text: "Mine." });
    t.fake.enqueueWorker({ text: "Three.", hangMs: 800 });
    await t.ask(chat.id, "count in the background");
    await until("the result reaching the model", () => t.fake.mainRequests.length === 3);
    await t.ask(chat.id, "and this?");
    expect(wordsOf(t.fake.mainRequests.at(-1)!)).toBe("and this?");
    expect((await messagesOf(chat.id)).filter((m) => m.author === "agent").map(textOf)).toEqual(["Counting.", "Counted.", "Mine."]);
  }, 30_000);

  test("another person's message sent before a worker's result is answered: that answer isn't in their reply", async () => {
    const { chats, turns } = t.app.services;
    const { chat } = await t.host.call("chats.create", { title: "Theirs between" });
    t.fake.enqueue(startWorker("Count.", "Count"), { text: "Counting." });
    t.fake.enqueueWorker({ text: "The owner's result.", hangMs: 800 });
    await t.ask(chat.id, "count in the background");
    const asked: Array<{ asker: string; result: boolean; theirs: boolean }> = [];
    // Which person's turn each reply's words went to.
    const live = lives().get(chat.id) as object;
    const proto = Object.getPrototypeOf(live) as { turn(req: TurnRequest, sink: TurnSink): Promise<unknown> };
    const real = proto.turn;
    const turnsSaid: Array<{ asker: string | undefined; wake: boolean; said: string }> = [];
    proto.turn = function (req, sink) {
      const at = { asker: req.asker, wake: !!req.live?.wake, said: "" };
      turnsSaid.push(at);
      const textDelta = sink.textDelta.bind(sink);
      return real.call(
        this,
        req,
        Object.assign(Object.create(sink) as TurnSink, { textDelta: (k: string, d: string) => ((at.said += d), textDelta(k, d)) }),
      );
    };
    t.fake.route = (req) => {
      const result = req.lastUser.includes("The owner's result.");
      asked.push({ asker: chats.askerOf(chat.id), result, theirs: req.lastUser.includes("and this?") });
      if (req.lastUser.includes("and this?") && !req.toolResults.length)
        return { tools: [{ name: "mcp__krewbot__list_schedules", input: {} }] };
      if (req.toolResults.length) return { text: "The guest's answer." };
      return { text: "The owner's answer.", hangMs: asked.length === 1 ? 1_500 : 0 };
    };
    await until("the result reaching the model", () => asked.length === 1);
    const theirs = turns.send(chat.id, "and this?", { asker: "guest-account" });
    await turns.idle(chat.id);
    await Bun.sleep(500);
    await turns.idle(chat.id);
    const replies = (await messagesOf(chat.id))
      .filter((m) => m.author === "agent")
      .map((m) => `${m.id > theirs.id ? "after" : "before"}: ${textOf(m)}`);
    proto.turn = real;
    const of = (who: string) =>
      turnsSaid
        .filter((x) => (x.asker ?? "") === who)
        .map((x) => x.said)
        .join("");
    expect(of("guest-account")).toBe("The guest's answer.");
    expect(of("")).toBe("The owner's answer.");
    // The guest's own request, tool call and all, runs as the guest.
    const guests = asked.filter((x) => x.theirs || !x.result);
    expect(guests.length).toBeGreaterThanOrEqual(2);
    expect(guests.map((x) => x.asker)).toEqual(guests.map(() => "guest-account"));
    expect(replies.some((r) => r.includes("The owner's answer.") && r.includes("The guest's answer."))).toBe(false);
    expect(replies.filter((r) => r.includes("The guest's answer."))).toHaveLength(1);
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 30_000);

  test("Stop on a worker's result being answered, a message behind it: the message gets its answer", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Stopped between" });
    t.fake.enqueue(startWorker("Count.", "Count"), { text: "Counting." }, { text: "Never said.", hangMs: 20_000 }, { text: "Mine." });
    t.fake.enqueueWorker({ text: "Three.", hangMs: 800 });
    await t.ask(chat.id, "count in the background");
    await until("the result reaching the model", () => t.fake.mainRequests.length === 3);
    await t.host.call("messages.send", { chatId: chat.id, text: "and this?" });
    await Bun.sleep(200);
    t.app.services.turns.cancel(chat.id);
    await t.app.services.turns.idle(chat.id);
    expect(t.fake.mainRequests).toHaveLength(4);
    expect(t.fake.mainRequests.at(-1)!.lastUser).toContain("and this?");
    const said = (await messagesOf(chat.id)).filter((m) => m.author === "agent").map(textOf);
    expect(said.at(-1)).toBe("Mine.");
    expect(said.join()).not.toContain("Never said.");
  }, 30_000);

  test("a split wake's results, answered apart as it woke, aren't answered apart again when a runner turn stops it", async () => {
    const { chat } = await t.host.call("chats.create", { title: "Split" });
    await t.ask(chat.id, "hi");
    const runner = t.app.services.turns as unknown as { workerHost(chatId: string, engine: string): object; apartEarly: Set<string> };
    const workers = runner.workerHost(chat.id, "claude");
    const results = [
      { taskId: "owner's", person: "" },
      { taskId: "guest's", person: "guest-account" },
    ];
    const cancelled = { ok: false, cancelled: true, error: "Cancelled" };
    const req = { chatId: chat.id, signal: new AbortController().signal, asker: "", live: { wake: true } } as unknown as TurnRequest;
    const sink = { textDelta: () => {} } as unknown as TurnSink;

    // Claude Code.
    const proto = Object.getPrototypeOf(lives().get(chat.id)) as { turn(req: TurnRequest, sink: TurnSink): Promise<unknown> };
    const wake = { person: undefined, results, split: true, spoke: true, done: Promise.resolve(cancelled) };
    const claude = Object.assign(Object.create(proto) as object, { unclaimed: wake, cur: wake, workers, stop: () => {} });
    expect(await proto.turn.call(claude, req, sink)).toEqual(cancelled);
    expect([...runner.apartEarly].filter((k) => k.startsWith(`${chat.id} `))).toEqual([]);

    // OpenCode.
    const w = { results, split: true, held: heldSink(), ended: Promise.resolve(cancelled) };
    const opencode = Object.assign(Object.create(OpenCodeEngine.prototype) as OpenCodeEngine, {
      running: { client: { session: { interrupt: () => Promise.resolve() } } },
      chats: new Map([["main", { chatId: chat.id, sessionId: "main", wake: w, req: { live: { workers } } }]]),
      turns: new Map(),
      maybeIdle: () => {},
    }) as { runTurn(req: TurnRequest, sink: TurnSink): Promise<unknown> };
    expect(await opencode.runTurn(req, sink)).toEqual(cancelled);
    expect([...runner.apartEarly].filter((k) => k.startsWith(`${chat.id} `))).toEqual([]);
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 30_000);
});
