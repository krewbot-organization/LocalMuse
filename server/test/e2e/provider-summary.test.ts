// A conversation summary that isn't one, on each API-key provider: the real OpenCode, KrewBot's guard plugin and model
// proxy, and a stand-in provider that speaks each API's own format. Seen: one cut off at the output limit, or without
// OpenCode's template headings, failed the compaction and the chat's reply was empty; a reply to the conversation took the
// older turns' place. Each is asked again, then replaced by the latest turns, and the chat goes on.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { recentProblems } from "../../src/core/log.ts";
import { SUMMARY_RETRY_TOKENS, TRIMMED_NOTE } from "../../src/runtime/local/summary.ts";
import type { ProviderId } from "../../src/runtime/providers.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

type Body = Record<string, any>;
const SUMMARY = "## Important Context\n\n- Elena wants the cover letter in English; the agreed fee is 680.";
/** Not a summary: the model answered the conversation. */
const ANSWERED = "The reference is Q2038.";
const REPLY = "Read it all.";
const KEY = "sk-provider-summary-test-key-0123456789";

/** The calls the stand-in saw: each one's path, whether it asked for the summary, its output limit and its key. */
let calls: Array<{ path: string; summary: boolean; limit?: number; key?: string }> = [];
/** The first summary of each chat ends at the output limit (`cut`), or each is an answer to the conversation (`answered`). */
let bad: "cut" | "answered" = "cut";
/** The last call that wasn't the summary: everything it sent. */
let lastBody = "";

const lastUser = (path: string, b: Body): string => {
  if (path.endsWith("/responses")) return JSON.stringify((b.input as Body[]).findLast((i) => i.role === "user") ?? "");
  if (/generateContent/i.test(path)) {
    // KrewBot's summary note is a message of its own, after the summary request.
    const contents = b.contents as Body[];
    return JSON.stringify(contents.slice(contents.findLastIndex((c) => c.role === "model") + 1));
  }
  return JSON.stringify((b.messages as Body[]).at(-1)?.content ?? "");
};

const sse = (list: Array<{ event?: string; data: unknown }>, done = false) =>
  new Response(
    list.map((e) => `${e.event ? `event: ${e.event}\n` : ""}data: ${JSON.stringify(e.data)}\n\n`).join("") +
      (done ? "data: [DONE]\n\n" : ""),
    { headers: { "content-type": "text/event-stream" } },
  );

/** The answer `text` in the API's own format, streamed when the call asks for it; `cut`, ended at the output limit. */
function answer(path: string, b: Body, text: string, cut = false): Response {
  if (path.endsWith("/messages")) {
    const usage = { input_tokens: 100, output_tokens: 5 };
    const message = { id: "msg_fake", type: "message", role: "assistant", model: b.model, stop_sequence: null };
    const stop = cut ? "max_tokens" : "end_turn";
    if (!b.stream) return Response.json({ ...message, content: [{ type: "text", text }], stop_reason: stop, usage });
    const e = (event: string, data: Body) => ({ event, data: { type: event, ...data } });
    return sse([
      e("message_start", { message: { ...message, content: [], stop_reason: null, usage } }),
      e("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      e("content_block_delta", { index: 0, delta: { type: "text_delta", text } }),
      e("content_block_stop", { index: 0 }),
      e("message_delta", { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 5 } }),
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
    const response = {
      id: "resp_fake",
      object: "response",
      created_at: 1,
      status: cut ? "incomplete" : "completed",
      ...(cut ? { incomplete_details: { reason: "max_output_tokens" } } : {}),
      model: b.model,
      output: [item],
      usage,
    };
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
      e(cut ? "response.incomplete" : "response.completed", { response }),
    ]);
  }
  if (/generateContent/i.test(path)) {
    const body = {
      candidates: [{ content: { role: "model", parts: [{ text }] }, finishReason: cut ? "MAX_TOKENS" : "STOP", index: 0 }],
      usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 5, totalTokenCount: 105 },
    };
    return path.includes(":stream") ? sse([{ data: body }]) : Response.json(body);
  }
  const base = { id: "chatcmpl-fake", created: 1, model: b.model };
  if (!b.stream)
    return Response.json({
      ...base,
      object: "chat.completion",
      choices: [{ index: 0, finish_reason: cut ? "length" : "stop", message: { role: "assistant", content: text } }],
    });
  const chunk = (delta: Body, finish: string | null, more: Body = {}) => ({
    data: { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }], ...more },
  });
  return sse(
    [
      chunk({ role: "assistant", content: text }, null),
      chunk({}, cut ? "length" : "stop"),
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
    const limit = b.max_tokens ?? b.max_completion_tokens ?? b.max_output_tokens ?? b.generationConfig?.maxOutputTokens;
    const key = req.headers.get("x-api-key") ?? req.headers.get("x-goog-api-key") ?? req.headers.get("authorization") ?? undefined;
    calls.push({ path, summary, limit, key });
    if (!summary) lastBody = JSON.stringify(b);
    // Cut off: the model ran out of room mid-summary (seen with reasoning models that think at length first).
    if (summary && bad === "cut" && calls.filter((c) => c.summary).length === 1) return answer(path, b, "I need to", true);
    return answer(path, b, !summary ? REPLY : bad === "answered" ? ANSWERED : SUMMARY);
  },
});

/** Each provider, a model of it, and the call its summary is. */
const PROVIDERS = [
  ["anthropic", "claude-opus-5-5", "/v1/messages"],
  ["openai", "gpt-5.5", "/v1/responses"],
  ["google", "gemini-2.5-pro", "/v1beta/models/gemini-2.5-pro:streamGenerateContent"],
  ["openrouter", "openai/gpt-5.5", "/v1/chat/completions"],
] as const;

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ configureModel: false, modelUpstream: `http://127.0.0.1:${upstream.port}` });
}, 60_000);
afterAll(async () => {
  await t?.stop();
  upstream.stop(true);
}, 30_000);

/** A chat on the provider, summarized, then asked again: the summary call's path and the next call's body. */
async function summarized(provider: ProviderId, model: string, how: typeof bad) {
  await t.host.call("settings.setModel", { provider, model, token: KEY });
  calls = [];
  bad = how;
  const { chat } = await t.host.call("chats.create", { title: `Summary on ${provider}` });
  expect(textOf(await t.ask(chat.id, "remember the fee"))).toBe(REPLY);
  await t.app.services.turns.compact(chat.id);
  const reply = await t.ask(chat.id, "after the summary");
  expect(reply.status).toBe("complete");
  expect(textOf(reply)).toBe(REPLY);
  return { summaries: calls.filter((c) => c.summary), next: lastBody };
}

for (const [provider, model, path] of PROVIDERS) {
  test(`${provider} (${path.split(/[/:]/).at(-1)}): an answer to the conversation in a summary's place is asked again, then the latest turns are kept`, async () => {
    const { summaries, next } = await summarized(provider, model, "answered");
    // Asked twice, no more: the checkpoint passed OpenCode's check.
    expect(summaries.map((c) => c.path)).toEqual([path, path]);
    expect(next).toContain(TRIMMED_NOTE);
    expect(next).toContain("remember the fee");
    expect(next).not.toContain("Q2038");
    // The key goes to the provider only, never into the log.
    expect(recentProblems(200).join("\n")).not.toContain(KEY);
  }, 120_000);
}

for (const [provider, model, path] of PROVIDERS) {
  test(`${provider} (${path.split(/[/:]/).at(-1)}): a summary cut off at the output limit is asked again with more room, and the chat goes on`, async () => {
    const { summaries, next } = await summarized(provider, model, "cut");
    // Asked again, in the provider's own format and with its own key (the proxy's), with at least 16K of room.
    expect(summaries.map((c) => c.path)).toEqual([path, path]);
    expect(summaries[1]!.limit).toBeGreaterThanOrEqual(SUMMARY_RETRY_TOKENS);
    expect(summaries[1]!.key).toContain(KEY);
    // The retry's answer; nothing of the cut-off one.
    expect(next).toContain("## Important Context");
    expect(next).toContain("the agreed fee is 680");
    expect(next).not.toContain("I need to");
    expect(recentProblems(200).join("\n")).not.toContain(KEY);
  }, 120_000);
}
