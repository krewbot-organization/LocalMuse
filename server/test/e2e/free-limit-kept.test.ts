// The free models' quota used up, end to end with the real OpenCode: a stand-in for OpenCode Zen refuses with its
// FreeUsageLimitError and a retry-after, as Zen does. OpenCode passes the time on (retryAfterMs), so the reply and its
// card say when the free messages come back; and the refused message isn't lost: the next message's call carries it
// too. (The free models' address can't be pointed at a stand-in; the model server's can, and the refusal is told by
// Zen's error type, whatever the provider.)
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "../support/harness.ts";

const enc = new TextEncoder();
const chunk = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 1, model: "free" };
let refuse = true;
/** Each chat call: the person's messages in it. */
const calls: string[] = [];

const server = Bun.serve({
  port: 0,
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "free" }] });
    if (url.pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
    const body = (await req.json()) as { messages: Array<{ role: string; content: unknown }> };
    calls.push(JSON.stringify(body.messages.filter((m) => m.role === "user").map((m) => m.content)));
    // Zen's refusal, as it sends it (HTTP 429, its error type, retry-after in seconds).
    if (refuse)
      return Response.json(
        { type: "error", error: { type: "FreeUsageLimitError", message: "Free usage limit reached." } },
        { status: 429, headers: { "retry-after": "3600" } },
      );
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(chunk({ ...base, choices: [{ index: 0, finish_reason: null, delta: { role: "assistant", content: "Answered." } }] }));
          c.enqueue(chunk({ ...base, choices: [{ index: 0, finish_reason: "stop", delta: {} }] }));
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  },
});

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ configureModel: false });
  await t.host.call("localModel.setServer", { url: `http://127.0.0.1:${server.port}` });
  await t.host.call("settings.setModel", { provider: "model-server", model: "free" });
}, 60_000);
afterAll(async () => {
  await t?.stop();
  server.stop(true);
}, 30_000);

test("used up: when it comes back, in the reply and the card; the refused message reaches the model with the next one", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Tomatoes" });
  const before = Date.now();
  await t.host.call("messages.send", { chatId: chat.id, text: "when do I plant tomatoes?" });
  const card = await t.host.waitFor(
    (e) => e.type === "message.upserted" && e.message.chatId === chat.id && e.message.parts.some((p) => p.type === "card"),
    60_000,
  );
  if (card.type !== "message.upserted") throw new Error("unreachable");
  const part = card.message.parts[0] as { card: string; limit?: { resetsAt?: number } };
  expect(part.card).toBe("free_limit");
  expect(part.limit!.resetsAt! - before).toBeGreaterThanOrEqual(3_590_000);
  expect(part.limit!.resetsAt! - Date.now()).toBeLessThanOrEqual(3_600_000);
  const reply = t.app.services.chats.listMessages(chat.id).messages.find((m) => m.author === "agent");
  expect(reply?.error).toMatch(
    /used up for now.+should come back around .+\(in about 1 hour\); if not, try again later\. Your message is kept: once they're back, send anything/,
  );
  expect(calls).toHaveLength(1); // no retries for an hour inside the turn

  refuse = false;
  await t.ask(chat.id, "go on");
  expect(calls.at(-1)).toContain("when do I plant tomatoes?");
  expect(calls.at(-1)).toContain("go on");
}, 120_000);
