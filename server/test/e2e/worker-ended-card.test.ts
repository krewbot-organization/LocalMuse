// A worker that has ended can still ask: its chat is woken by its own workers' results, and a turn there may raise a
// card. That card is answered as any chat's: the approval reaches the chat, which then takes the approved step. A
// card nobody can answer must not exist.
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { STOPPED } from "../../src/chats/chat-store.ts";
import { settle, startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ keepOpenMs: 1_000 });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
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
const startWorker = (brief: string, title: string) => ({
  tools: [{ name: "Agent", input: { description: title, prompt: brief, subagent_type: "worker", run_in_background: true } }],
});

/** A worker that ran and ended; its chat id. */
async function endedWorker(title: string) {
  const { chat } = await t.host.call("chats.create", { title });
  t.fake.enqueue(startWorker("Get the branch ready.", "Branch"), { text: "Started." });
  t.fake.enqueueWorker({ text: "The branch is ready." });
  await t.ask(chat.id, "get the branch ready in the background");
  const { chats, turns } = t.app.services;
  await until("the worker", () => chats.workers().some((w) => w.chatId === chat.id));
  const id = chats.workers().find((w) => w.chatId === chat.id)!.id;
  await until("its end", () => chats.worker(id).endedAt !== undefined);
  await turns.idle(chat.id);
  return { chatId: chat.id, id };
}

describe("a card asked in a worker's chat after the worker ended", () => {
  test("approved: the yes is taken and the chat takes the approved step", async () => {
    const { chats, turns, approvals } = t.app.services;
    const { chatId, id } = await endedWorker("Ended worker approve");
    const push = { name: "Bash", input: { command: "git push --dry-run . HEAD", description: "Push" } };
    t.fake.enqueueWorker({ tools: [push] }, { text: "Waiting for permission." }, { tools: [push] }, (req) => ({
      text: req.toolResults.at(-1)!.text.includes("queued") ? "Asked twice" : "Finished approved step",
    }));
    // What its own workers' results do: its chat wakes, and asks.
    turns.sendSystem(id, "Your helper is back: the branch is ready. Push it now.", { hidden: true });
    await until("the card", () => approvals.list(true).some((a) => a.chatId === id));
    await turns.idle(id);
    expect(chats.worker(id).endedAt).toBeDefined();
    const a = approvals.list(true).find((a) => a.chatId === id)!;

    // It was refused before ("This question is no longer available") and stayed pending for good.
    await t.host.call("approvals.decide", { id: a.id, decision: "approve" });
    await until("the approved step", () => approvals.get(a.id).status === "used");
    await until("the step's end", () =>
      t.fake.workerRequests.some(
        (r) => r.toolResults.at(-1)?.text.includes("Everything up-to-date") || r.lastUser.includes(`#${a.id} approved`),
      ),
    );
    await turns.idle(id);
    expect(t.fake.workerRequests.some((r) => r.lastUser.includes(`#${a.id} approved`))).toBe(true);
    // What it then said reaches the chat the person sees, as a running worker's report does.
    await until("the report in the chat", () => t.fake.mainRequests.some((r) => r.lastUser.includes("Finished approved step")));
    await turns.idle(chatId);
    await t.host.call("chats.delete", { chatId });
  }, 90_000);

  test("stopped by the person: a card its chat asks afterwards closes, and nothing more happens", async () => {
    const { chats, turns, approvals } = t.app.services;
    const { chat } = await t.host.call("chats.create", { title: "Stopped worker" });
    t.fake.enqueue(startWorker("Read every page slowly.", "Slow read"), { text: "Started." });
    t.fake.enqueueWorker({ text: "a b c d e f g h", chunkDelayMs: 1_000 });
    await t.ask(chat.id, "read in the background");
    await until("the worker", () => chats.workers().some((w) => w.chatId === chat.id));
    const id = chats.workers().find((w) => w.chatId === chat.id)!.id;
    await t.host.call("workers.stop", { id });
    await until("the stop", () => chats.worker(id).endedAt !== undefined);
    await turns.idle(id);
    // Its chat woken afterwards (its own workers' results) asks again.
    const push = { name: "Bash", input: { command: "git push --dry-run . HEAD", description: "Push" } };
    t.fake.enqueueWorker({ tools: [push] }, { text: "Waiting for permission." });
    turns.sendSystem(id, "Your helper is back. Push it now.", { hidden: true });
    await until("the card", () => approvals.list(true).some((a) => a.chatId === id));
    await turns.idle(id);
    const a = approvals.list(true).find((a) => a.chatId === id)!;
    const asked = t.fake.workerRequests.length;
    await expect(t.host.call("approvals.decide", { id: a.id, decision: "approve" })).rejects.toThrow(
      "This question is no longer available",
    );
    await until("the card to close", () => approvals.get(a.id).status === "expired");
    expect(approvals.get(a.id).expiredReason).toBe("The worker stopped");
    await Bun.sleep(500);
    await turns.idle(id);
    expect(t.fake.workerRequests.length).toBe(asked);
    await t.host.call("chats.delete", { chatId: chat.id });
  }, 90_000);

  test("rejected: the no is taken and the card closes, also after a turn there was stopped; a question from before the end still can't be answered", async () => {
    const { chats, turns, approvals } = t.app.services;
    const { chatId, id } = await endedWorker("Ended worker reject");
    const asked = t.fake.workerRequests.length;
    // A turn there stopped (or a restart's or an expiry's end): not the person stopping the worker, so it still answers.
    const cut = chats.addMessage(id, "agent", [], "complete");
    chats.updateMessage({ ...cut, error: STOPPED });
    const a = approvals.queue(id, "Bash", "push-after-end", "Push the branch");
    await t.host.call("approvals.decide", { id: a.id, decision: "reject" });
    expect(approvals.get(a.id).status).toBe("rejected");
    await turns.idle(id);
    expect(t.fake.workerRequests.length).toBe(asked); // a no wakes nothing

    // A question asked since the end is answered; one from before the end (the worker's brief) is not.
    const [brief] = chats.listMessages(id, { limit: 200 }).messages;
    expect(() => turns.checkWorkerAnswer(id, brief!.id, "")).toThrow("This question is no longer available");
    const since = chats.addHiddenMessage(id, "system", [{ type: "text", text: "Which branch?" }], "");
    expect(() => turns.checkWorkerAnswer(id, since.id, "")).not.toThrow();
    await t.host.call("chats.delete", { chatId });
  }, 90_000);
});
