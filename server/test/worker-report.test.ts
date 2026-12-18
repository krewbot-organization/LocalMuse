import { expect, test } from "bun:test";
import { startTestServer } from "./support/harness.ts";
test("failed handoff rolls back, retry publishes once, duplicate is silent", async () => {
  const t = await startTestServer();
  try {
    const { chats, events } = t.app.services;
    const parent = t.mainChatId;
    const worker = chats.createWorker(parent, "Flight search", { asker: "guest-account" });
    chats.setAsker(parent, "");
    const owner = () => chats.unansweredMessages(parent).map((m) => m.sender);
    const seen: unknown[] = [];
    const off = events.subscribe((e) => {
      if (e.type === "worker.upserted" && e.worker.id === worker.id && e.worker.state === "done") seen.push(owner());
    });
    const result = chats.addMessage(worker.id, "agent", [{ type: "text", text: "finished" }], "complete");
    expect(result.status).toBe("complete");
    expect(() =>
      chats.finishWithReport(worker.id, () => {
        throw new Error("simulate failure");
      }),
    ).toThrow("simulate failure");
    expect(chats.worker(worker.id).state).toBe("running");
    expect(owner()).toEqual([]);
    expect(seen).toEqual([]);
    expect(chats.finishWithReport(worker.id, () => "guest result")?.asker).toBe("guest-account");
    expect(chats.finishWithReport(worker.id, () => "duplicate")).toBeUndefined();
    expect(owner()).toEqual(["guest-account"]);
    expect(seen).toEqual([["guest-account"]]);
    off();
  } finally {
    await t.stop();
  }
}, 20000);

test("overlapping returns follow the first terminal event for each worker", async () => {
  const t = await startTestServer();
  try {
    const { chats } = t.app.services;
    // Every ordering of two returns, a duplicate, cancellation and a speaker change.
    function* orders(left: string): Generator<string> {
      if (!left) yield "";
      for (const event of new Set(left)) for (const tail of orders(left.replace(event, ""))) yield event + tail;
    }
    for (const second of ["guest", "host"])
      for (const order of orders("aabcs")) {
        const parent = chats.create().id;
        const owners = { a: "guest", b: second };
        const workers = {
          a: chats.createWorker(parent, "a", { asker: owners.a }),
          b: chats.createWorker(parent, "b", { asker: owners.b }),
        };
        const expected = new Map<string, string>();
        let cancelled = false;
        for (const event of order) {
          if (event === "s") chats.setAsker(parent, "host");
          else if (event === "c") {
            if (!expected.has("b")) {
              cancelled = true;
              chats.endStopped(workers.b.id);
            }
          } else if (event === "a" || event === "b") {
            chats.finishWithReport(workers[event].id, () => event);
            if (event === "a" || !cancelled) expected.set(event, owners[event]);
          }
          expect(chats.unansweredMessages(parent).map(({ message, sender }) => [message.parts[0], sender])).toEqual(
            [...expected].map(([text, owner]) => [{ type: "text", text }, owner]),
          );
        }
      }
  } finally {
    await t.stop();
  }
}, 30000);
