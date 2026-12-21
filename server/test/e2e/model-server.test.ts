// Your model server end to end: the real OpenCode on the model-server provider, through KrewBot's model proxy, to a
// stand-in OpenAI-compatible server. Seen with gpt-oss on llama-server: after a chat was summarized, the next call
// read about 32K tokens again before sending a byte, and the silence rule cut it at 90 seconds. A call waiting for
// its first bytes is waiting, not silence. The test shortens 90 seconds to 5.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { SILENT_CONTINUE } from "../../src/turns/stuck.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const enc = new TextEncoder();
const chunk = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 1, model: "slow" };
let reads = 0;
let retried = false;
/** The conversation summaries asked for, and the last call's messages. */
let summaries = 0;
let lastMessages = "";
const server = Bun.serve({
  port: 0,
  idleTimeout: 60,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "slow" }] });
    if (url.pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
    const body = (await req.json()) as { messages: Array<{ content: unknown }>; stream?: boolean };
    const last = JSON.stringify(body.messages.at(-1)?.content ?? "");
    const asksSummary = last.includes("structured summary") || last.includes("summary template");
    if (asksSummary) summaries++;
    else lastMessages = JSON.stringify(body.messages);
    // The first answer to a summary request isn't a summary (no headings of OpenCode's template); the next one is.
    const text = !asksSummary
      ? "Read it all."
      : summaries === 1
        ? "The reference is Q2038."
        : "## Important Context\n\n- The agreed fee is 680.";
    if (JSON.stringify(body.messages).includes(SILENT_CONTINUE.slice(0, 40))) retried = true;
    if (JSON.stringify(body.messages.at(-1)?.content ?? "").includes("long-read")) {
      reads++;
      // Reading the prompt: nothing at all, headers included, for longer than the silence limit.
      await Bun.sleep(9000);
    }
    if (!body.stream)
      return Response.json({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
      });
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(chunk({ ...base, choices: [{ index: 0, finish_reason: null, delta: { role: "assistant", content: text } }] }));
          c.enqueue(chunk({ ...base, choices: [{ index: 0, finish_reason: "stop", delta: {} }] }));
          c.enqueue(chunk({ ...base, choices: [], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } }));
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
  t = await startTestServer({ configureModel: false, stuck: { silentAfterMs: 5000, checkEveryMs: 250, silentRetries: 2 } });
  await t.host.call("localModel.setServer", { url: `http://127.0.0.1:${server.port}` });
  await t.host.call("settings.setModel", { provider: "model-server", model: "slow" });
}, 60_000);
afterAll(async () => {
  await t?.stop();
  server.stop(true);
}, 30_000);

test("a model server reading a long prompt in silence isn't cut off: the turn ends with its answer", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Long read" });
  const reply = await t.ask(chat.id, "long-read this");
  expect(reply.status).toBe("complete");
  expect(textOf(reply)).toBe("Read it all.");
  expect([reads, retried]).toEqual([1, false]);
}, 90_000);

// Seen behind a model server: a summary without the template's headings failed the compaction ("Compaction summary did
// not match the required template") and the chat's reply was empty. It's asked again, as on this Mac.
test("a model server's summary without the template's headings: asked again, and the chat goes on with that one", async () => {
  const { chat } = await t.host.call("chats.create", { title: "Summary" });
  await t.ask(chat.id, "remember the fee");
  await t.app.services.turns.compact(chat.id);
  expect(summaries).toBe(2);
  const reply = await t.ask(chat.id, "after the summary");
  expect(textOf(reply)).toBe("Read it all.");
  expect(lastMessages).toContain("## Important Context");
  expect(lastMessages).toContain("The agreed fee is 680");
  expect(lastMessages).not.toContain("Q2038");
}, 90_000);
