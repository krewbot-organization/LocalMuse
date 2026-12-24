// A model's reasoning stays in the conversation while it works through tool calls: the real OpenCode on the
// model-server provider, through KrewBot's model proxy, to a stand-in OpenAI-compatible server. The model answers with
// reasoning and a tool call; the next request carries that reasoning on the assistant message, in the field it came
// in (reasoning_content, as llama-server and oMLX send it, or reasoning). Engines put it back into the prompt; a model
// that loses it sees an empty thought before each of its own calls and may stop thinking. An OpenCode update that
// dropped it would fail here.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const enc = new TextEncoder();
const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 1, model: "thinker" };
const chunk = (delta: object, finish: string | null = null) =>
  enc.encode(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
const stream = (parts: Uint8Array[]) =>
  new Response(
    new ReadableStream({
      start(c) {
        for (const p of parts) c.enqueue(p);
        c.enqueue(
          enc.encode(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 100, completion_tokens: 20 } })}\n\n`),
        );
        c.enqueue(enc.encode("data: [DONE]\n\n"));
        c.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );

type Message = { role: string; content?: unknown; tool_calls?: Array<{ id: string }>; [k: string]: unknown };
/** The requests that came after a tool result, by the word the user's message carried. */
const after = new Map<string, Message[]>();

const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "thinker" }] });
    if (url.pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
    const body = (await req.json()) as { messages: Message[]; tools?: unknown[]; stream?: boolean };
    if (!body.stream)
      return Response.json({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "Ok." } }],
      });
    const said = JSON.stringify(body.messages);
    const field = said.includes("field-reasoning-plain") ? "reasoning" : "reasoning_content";
    const word = field === "reasoning" ? "plain" : "content";
    if (!body.tools?.length || !said.includes(`field-reasoning-${word}`))
      return stream([chunk({ role: "assistant", content: "Ok." }), chunk({}, "stop")]);
    if (!body.messages.some((m) => m.role === "tool"))
      return stream([
        chunk({ role: "assistant", [field]: `Step one (${word}): list the workspace before answering.` }),
        chunk({ tool_calls: [{ index: 0, id: `call_${word}`, type: "function", function: { name: "read", arguments: '{"path":"."}' } }] }),
        chunk({}, "tool_calls"),
      ]);
    after.set(word, body.messages);
    return stream([chunk({ role: "assistant", [field]: "Done listing." }), chunk({ content: "Listed it." }), chunk({}, "stop")]);
  },
});

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ configureModel: false });
  await t.host.call("localModel.setServer", { url: `http://127.0.0.1:${server.port}` });
  await t.host.call("settings.setModel", { provider: "model-server", model: "thinker" });
}, 60_000);
afterAll(async () => {
  await t?.stop();
  server.stop(true);
}, 30_000);

for (const [word, field, other] of [
  ["content", "reasoning_content", "reasoning"],
  ["plain", "reasoning", "reasoning_content"],
] as const) {
  test(`reasoning before a tool call goes back with the next request (${field})`, async () => {
    const { chat } = await t.host.call("chats.create", { title: `Reasoning ${word}` });
    const reply = await t.ask(chat.id, `List the workspace, field-reasoning-${word}`);
    expect(reply.status).toBe("complete");
    expect(textOf(reply)).toContain("Listed it.");
    expect(after.has(word)).toBe(true);
    const messages = after.get(word)!;
    const call = messages.findIndex((m) => m.role === "assistant" && m.tool_calls?.some((c) => c.id === `call_${word}`));
    expect(call).toBeGreaterThanOrEqual(0);
    expect(messages[call]![field]).toBe(`Step one (${word}): list the workspace before answering.`);
    expect(messages[call]![other]).toBeUndefined();
    expect(messages[call + 1]).toMatchObject({ role: "tool", tool_call_id: `call_${word}` });
  }, 90_000);
}
