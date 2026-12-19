// A conversation summary without OpenCode's template headings, on each API-key provider: the real OpenCode, KrewBot's
// guard plugin and model proxy, and a stand-in provider that speaks each API's own format. Seen with cloud models: such
// a summary failed the compaction ("Compaction summary did not match the required template") and the chat's reply was
// empty. Each provider's summary is put under a heading, and the chat goes on with it.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { recentProblems } from "../../src/core/log.ts";
import type { ProviderId } from "../../src/runtime/providers.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

type Body = Record<string, any>;
const SUMMARY = "Elena wants the cover letter in English; the agreed fee is 680.";
const REPLY = "Read it all.";
const KEY = "sk-provider-summary-test-key-0123456789";

/** The calls the stand-in saw: each one's path, and whether it asked for the summary. */
let calls: Array<{ path: string; summary: boolean }> = [];
/** The last call that wasn't the summary: everything it sent. */
let lastBody = "";

const lastUser = (path: string, b: Body): string => {
  if (path.endsWith("/responses")) return JSON.stringify((b.input as Body[]).findLast((i) => i.role === "user") ?? "");
  if (/generateContent/i.test(path)) return JSON.stringify((b.contents as Body[]).findLast((c) => c.role === "user") ?? "");
  return JSON.stringify((b.messages as Body[]).at(-1)?.content ?? "");
};

const sse = (list: Array<{ event?: string; data: unknown }>, done = false) =>
  new Response(
    list.map((e) => `${e.event ? `event: ${e.event}\n` : ""}data: ${JSON.stringify(e.data)}\n\n`).join("") +
      (done ? "data: [DONE]\n\n" : ""),
    { headers: { "content-type": "text/event-stream" } },
  );

/** The answer `text` in the API's own format, streamed when the call asks for it. */
function answer(path: string, b: Body, text: string): Response {
  if (path.endsWith("/messages")) {
    const usage = { input_tokens: 100, output_tokens: 5 };
    const message = { id: "msg_fake", type: "message", role: "assistant", model: b.model, stop_sequence: null };
    if (!b.stream) return Response.json({ ...message, content: [{ type: "text", text }], stop_reason: "end_turn", usage });
    const e = (event: string, data: Body) => ({ event, data: { type: event, ...data } });
    return sse([
      e("message_start", { message: { ...message, content: [], stop_reason: null, usage } }),
      e("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      e("content_block_delta", { index: 0, delta: { type: "text_delta", text } }),
      e("content_block_stop", { index: 0 }),
      e("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 5 } }),
      e("message_stop", {}),
    ]);
  }
  if (path.endsWith("/responses")) {
    const part = { type: "output_text", text, annotations: [] };
    const item = { type: "message", id: "msg_fake", status: "completed", role: "assistant", content: [part] };
    const usage = {
      input_tokens: 100,
      input_tokens_details: { cached_tokens: 0 },
      output_tokens: 5,
      output_tokens_details: { reasoning_tokens: 0 },
      total_tokens: 105,
    };
    const response = { id: "resp_fake", object: "response", created_at: 1, status: "completed", model: b.model, output: [item], usage };
    if (!b.stream) return Response.json(response);
    let n = 0;
    const e = (event: string, data: Body) => ({ event, data: { type: event, sequence_number: n++, ...data } });
    const at = { item_id: item.id, output_index: 0, content_index: 0 };
    return sse([
      e("response.created", { response: { ...response, status: "in_progress", output: [] } }),
      e("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } }),
      e("response.content_part.added", { ...at, part: { ...part, text: "" } }),
      e("response.output_text.delta", { ...at, delta: text }),
      e("response.output_text.done", { ...at, text }),
      e("response.content_part.done", { ...at, part }),
      e("response.output_item.done", { output_index: 0, item }),
      e("response.completed", { response }),
    ]);
  }
  if (/generateContent/i.test(path)) {
    const body = {
      candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: "STOP", index: 0 }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 },
    };
    return path.includes(":stream") ? sse([{ data: body }]) : Response.json(body);
  }
  const base = { id: "chatcmpl-fake", created: 1, model: b.model };
  if (!b.stream)
    return Response.json({
      ...base,
      object: "chat.completion",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
    });
  const chunk = (delta: Body, finish: string | null, more: Body = {}) => ({
    data: { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }], ...more },
  });
  return sse(
    [
      chunk({ role: "assistant", content: text }, null),
      chunk({}, "stop"),
      {
        data: {
          ...base,
          object: "chat.completion.chunk",
          choices: [],
          usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 },
        },
      },
    ],
    true,
  );
}

const upstream = Bun.serve({
  port: 0,
  async fetch(req) {
    const path = new URL(req.url).pathname;
    if (req.method !== "POST") return new Response("not found", { status: 404 });
    const b = (await req.json()) as Body;
    const last = lastUser(path, b);
    const summary = last.includes("structured summary") || last.includes("summary template");
    calls.push({ path, summary });
    if (!summary) lastBody = JSON.stringify(b);
    // A summary in the model's own words, without OpenCode's template headings (seen with cloud models).
    return answer(path, b, summary ? SUMMARY : REPLY);
  },
});

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ configureModel: false, modelUpstream: `http://127.0.0.1:${upstream.port}` });
}, 60_000);
afterAll(async () => {
  await t?.stop();
  upstream.stop(true);
}, 30_000);

/** A chat on the provider, summarized, then asked again: the summary call's path and the next call's body. */
async function summarized(provider: ProviderId, model: string) {
  await t.host.call("settings.setModel", { provider, model, token: KEY });
  calls = [];
  const { chat } = await t.host.call("chats.create", { title: `Summary on ${provider}` });
  expect(textOf(await t.ask(chat.id, "remember the fee"))).toBe(REPLY);
  await t.app.services.turns.compact(chat.id);
  const reply = await t.ask(chat.id, "after the summary");
  expect(reply.status).toBe("complete");
  expect(textOf(reply)).toBe(REPLY);
  return { summaries: calls.filter((c) => c.summary).map((c) => c.path), next: lastBody };
}

for (const [provider, model, path] of [
  ["anthropic", "claude-opus-5-5", "/v1/messages"],
  ["openai", "gpt-5.5", "/v1/responses"],
  ["google", "gemini-2.5-pro", "/v1beta/models/gemini-2.5-pro:streamGenerateContent"],
  ["openrouter", "openai/gpt-5.5", "/v1/chat/completions"],
] as const) {
  test(`${provider} (${path.split(/[/:]/).at(-1)}): a summary without the template's headings is put under one, and the chat goes on with it`, async () => {
    const { summaries, next } = await summarized(provider, model);
    // Asked once: the first answer passed OpenCode's check.
    expect(summaries).toEqual([path]);
    expect(next).toContain("## Important Context");
    expect(next).toContain("the agreed fee is 680");
    // The key goes to the provider only, never into the log.
    expect(recentProblems(200).join("\n")).not.toContain(KEY);
  }, 120_000);
}
