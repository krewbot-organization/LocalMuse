// A summary's check in each provider API's format, streamed and whole: an answer that isn't one (cut off at the output
// limit, a tool call, no text, or none of the template's headings) is asked again in the API's own form, then used or
// replaced by KrewBot's checkpoint of the latest turns; any other is kept as it came. The end to end path (OpenCode, its plugin, a stand-in provider) is test/e2e/provider-summary.test.ts.
import { describe, expect, test } from "bun:test";
import { checkedSummary, SUMMARY_RETRY_NOTE, SUMMARY_RETRY_TOKENS, TRIMMED_NOTE } from "../../src/runtime/local/summary.ts";
import { withNote } from "../../src/runtime/stable-request.ts";
import { ANTHROPIC_MESSAGES, CHAT_COMPLETIONS, formatOf, GOOGLE_GENERATE, OPENAI_RESPONSES } from "../../src/runtime/summary-formats.ts";

// Seen with a local model: it answered the conversation instead of summarizing it.
const NO_HEADINGS = "The reference is Q2038. I haven't changed the file.";
const WITH_HEADING = "## Objective\n- Help Elena.\n\n## Important Context\n- The fee is 680.";

/** Each format: its path, a request with a few turns (the last one asks for the summary), and an answer's maker. */
const formats = [
  {
    name: "chat completions",
    path: "/v1/chat/completions",
    format: CHAT_COMPLETIONS,
    called: [
      { choices: [{ index: 0, delta: { content: "I'm reading it now." }, finish_reason: null }] },
      { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: "c1", function: { name: "mail_read", arguments: "{}" } }] } }] },
      { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
    ],
    cut: JSON.stringify({ choices: [{ index: 0, finish_reason: "length", message: { content: "I need" } }] }),
    retried: { max_tokens: SUMMARY_RETRY_TOKENS, reasoning_effort: "low" },
    request: {
      model: "m",
      max_tokens: 4096,
      reasoning_effort: "high",
      messages: [
        { role: "system", content: "You are KrewBot." },
        { role: "user", content: "Remember CITRUS-7279." },
        { role: "assistant", content: "OK", tool_calls: [{ function: { name: "memory_read", arguments: "{}" } }] },
        { role: "tool", content: "nothing saved" },
        { role: "user", content: "Summarize the conversation above." },
      ],
    },
  },
  {
    name: "Anthropic messages",
    path: "/v1/messages",
    format: ANTHROPIC_MESSAGES,
    called: [
      { type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "t2", name: "mail_read", input: {} } },
      { type: "message_delta", delta: { stop_reason: "tool_use" } },
    ],
    cut: JSON.stringify({ content: [{ type: "text", text: "I need" }], stop_reason: "max_tokens" }),
    retried: { max_tokens: 32_000, thinking: { type: "enabled", budget_tokens: 1024 } },
    request: {
      model: "m",
      max_tokens: 32_000,
      thinking: { type: "enabled", budget_tokens: 16_000 },
      system: [{ type: "text", text: "You are KrewBot." }],
      messages: [
        { role: "user", content: "Remember CITRUS-7279." },
        {
          role: "assistant",
          content: [
            { type: "text", text: "OK" },
            { type: "tool_use", id: "t1", name: "memory_read", input: {} },
          ],
        },
        { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "nothing saved" }] },
        { role: "user", content: [{ type: "text", text: "Summarize the conversation above." }] },
      ],
    },
  },
  {
    name: "OpenAI responses",
    path: "/v1/responses",
    format: OPENAI_RESPONSES,
    called: [
      { type: "response.output_item.done", item: { type: "function_call", name: "mail_read", arguments: "{}" } },
      { type: "response.completed", response: { status: "completed", output: [] } },
    ],
    cut: JSON.stringify({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] }),
    retried: { max_output_tokens: SUMMARY_RETRY_TOKENS, reasoning: { effort: "low", summary: "auto" } },
    request: {
      model: "m",
      max_output_tokens: 4096,
      reasoning: { effort: "high", summary: "auto" },
      instructions: "You are KrewBot.",
      input: [
        { role: "system", content: "You are KrewBot." },
        { role: "user", content: [{ type: "input_text", text: "Remember CITRUS-7279." }] },
        { type: "message", role: "assistant", content: [{ type: "output_text", text: "OK" }] },
        { type: "function_call", call_id: "c1", name: "memory_read", arguments: "{}" },
        { type: "function_call_output", call_id: "c1", output: "nothing saved" },
        { role: "user", content: [{ type: "input_text", text: "Summarize the conversation above." }] },
      ],
    },
  },
  {
    name: "Google generateContent",
    path: "/v1beta/models/gemini-x:streamGenerateContent",
    format: GOOGLE_GENERATE,
    called: [{ candidates: [{ content: { parts: [{ functionCall: { name: "mail_read", args: {} } }] }, finishReason: "STOP" }] }],
    cut: JSON.stringify({ candidates: [{ content: { parts: [{ text: "I need" }] }, finishReason: "MAX_TOKENS" }] }),
    retried: { generationConfig: { maxOutputTokens: SUMMARY_RETRY_TOKENS, thinkingConfig: { thinkingBudget: 1024 } } },
    request: {
      generationConfig: { maxOutputTokens: 4096, thinkingConfig: { thinkingBudget: 8000 } },
      systemInstruction: { parts: [{ text: "You are KrewBot." }] },
      contents: [
        { role: "user", parts: [{ text: "Remember CITRUS-7279." }] },
        { role: "model", parts: [{ text: "OK" }, { functionCall: { name: "memory_read", args: {} } }] },
        { role: "user", parts: [{ functionResponse: { name: "memory_read", response: { output: "nothing saved" } } }] },
        { role: "user", parts: [{ text: "Summarize the conversation above." }] },
      ],
    },
  },
];

describe.each(formats)("$name", ({ path, format, request: asked, cut, retried, called }) => {
  test("is found by its path", () => {
    expect(formatOf(path)).toBe(format);
    expect(formatOf(`${path}?alt=sse`)).toBe(format);
  });

  for (const stream of [true, false]) {
    // Streamed as asked: Google by its path, the others in the body.
    const at = format === GOOGLE_GENERATE && !stream ? path.replace(":streamGenerateContent", ":generateContent") : path;
    const request = format === GOOGLE_GENERATE ? asked : { ...asked, stream };
    const answer = async (text: string) => format.reply(request, text, stream).text();
    const use = async (check: ReturnType<typeof checkedSummary>) => {
      if (!check) return undefined;
      if (!("use" in check)) throw new Error("expected an answer to use");
      return { raw: await check.use.text(), type: check.use.headers.get("content-type") };
    };

    const toolCall = called.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");

    test(`${stream ? "streamed" : "whole"}: one that isn't a summary is asked again, thinking least with more room`, async () => {
      for (const raw of [cut, toolCall, await answer(NO_HEADINGS), await answer("")]) {
        const check = checkedSummary(at, JSON.stringify(request), raw, 200_000);
        expect(check && "retry" in check).toBe(true);
        expect(JSON.parse((check as { retry: string }).retry)).toEqual(withNote({ ...request, ...retried }, SUMMARY_RETRY_NOTE));
      }
    });

    test(`${stream ? "streamed" : "whole"}: the retry's answer is used as it came`, async () => {
      const kept = (await use(checkedSummary(at, JSON.stringify(request), await answer(WITH_HEADING), 200_000, {})))!;
      expect(format.text(kept.raw)).toBe(WITH_HEADING);
      expect(kept.type).toBe(stream ? "text/event-stream" : "application/json");
    });

    test(`${stream ? "streamed" : "whole"}: a retry that is no summary either, or failed, becomes the checkpoint, in the form asked`, async () => {
      for (const [raw, failed] of [
        [cut, false],
        [toolCall, false],
        [await answer(NO_HEADINGS), false],
        ["", true],
      ] as const) {
        const fixed = (await use(checkedSummary(at, JSON.stringify(request), raw, 200_000, { failed })))!;
        expect(format.text(fixed.raw)).toContain(TRIMMED_NOTE);
        expect(format.text(fixed.raw)).not.toContain("Q2038");
        expect(format.end(fixed.raw)).toBe("stop");
        expect(fixed.type).toStartWith(stream ? "text/event-stream" : "application/json");
      }
    });

    test(`${stream ? "streamed" : "whole"}: an answer reads back as its text, ended as usual`, async () => {
      const raw = await answer(NO_HEADINGS);
      expect(format.text(raw)).toBe(NO_HEADINGS);
      expect(format.end(raw)).toBe("stop");
    });

    test(`${stream ? "streamed" : "whole"}: the checkpoint is the latest turns`, async () => {
      const text = format.text((await use(checkedSummary(at, JSON.stringify(request), "", 200_000, { failed: true })))!.raw);
      expect(text).toStartWith("## Objective\n");
      expect(text.slice(text.indexOf(TRIMMED_NOTE))).toBe(
        [
          TRIMMED_NOTE,
          "User: Remember CITRUS-7279.",
          ...(format === OPENAI_RESPONSES
            ? ["Assistant: OK", "Assistant: [called memory_read({})]"]
            : [`Assistant: OK\n[called memory_read({})]`]),
          `Tool result: ${format === GOOGLE_GENERATE ? '{"output":"nothing saved"}' : "nothing saved"}`,
        ].join("\n\n"),
      );
    });

    test(`${stream ? "streamed" : "whole"}: one with a heading is kept as it came`, async () => {
      expect(checkedSummary(at, JSON.stringify(request), await answer(WITH_HEADING), 200_000)).toBeUndefined();
    });
  }
});

test("an error, or a call of another kind, is kept as it came", () => {
  expect(
    checkedSummary("/v1/messages", "{}", JSON.stringify({ type: "error", error: { type: "overloaded_error" } }), 1000),
  ).toBeUndefined();
  expect(checkedSummary("/v1/embeddings", "{}", "{}", 1000)).toBeUndefined();
  const incomplete = JSON.stringify({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" }, output: [] });
  expect(OPENAI_RESPONSES.end(incomplete)).toBe("length");
  expect(GOOGLE_GENERATE.end(JSON.stringify({ candidates: [{ finishReason: "MAX_TOKENS" }] }))).toBe("length");
  expect(ANTHROPIC_MESSAGES.end(JSON.stringify({ stop_reason: "max_tokens" }))).toBe("length");
});

test("a stream that opens with a comment, as some providers keep a call alive, is read as one", async () => {
  for (const { path, format, request, called } of formats) {
    const body = JSON.stringify({ ...request, stream: true });
    const events = await format.reply(request, WITH_HEADING, true).text();
    const calls = called.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
    for (const opening of [": PROCESSING\n\n", ":\n\n", "id: 1\n", "retry: 1000\n\n"]) {
      expect(checkedSummary(path, body, opening + events, 1000)).toBeUndefined();
      expect(checkedSummary(path, body, opening + calls, 1000)).toHaveProperty("retry");
    }
  }
});

test("the other ways an API names an answer's end", () => {
  const chat = (finish_reason: string) => CHAT_COMPLETIONS.end(JSON.stringify({ choices: [{ finish_reason, message: { content: "x" } }] }));
  expect([chat("end"), chat("function_call")]).toEqual(["stop", "tool"]);
  expect(ANTHROPIC_MESSAGES.end(JSON.stringify({ stop_reason: "model_context_window_exceeded" }))).toBe("length");
});

test("a tool call in a whole answer is no summary, whatever text comes with it", () => {
  const text = WITH_HEADING;
  const chat = { finish_reason: "stop", message: { content: text, tool_calls: [{ function: { name: "mail_read", arguments: "{}" } }] } };
  expect(CHAT_COMPLETIONS.end(JSON.stringify({ choices: [chat] }))).toBe("tool");
  expect(ANTHROPIC_MESSAGES.end(JSON.stringify({ content: [{ type: "text", text }], stop_reason: "tool_use" }))).toBe("tool");
  expect(OPENAI_RESPONSES.end(JSON.stringify({ status: "completed", output: [{ type: "function_call", name: "mail_read" }] }))).toBe(
    "tool",
  );
});

test("reasoning is left out of the text, as OpenCode reads it", () => {
  const google = JSON.stringify({
    candidates: [{ content: { parts: [{ text: "thinking…", thought: true }, { text: "Done." }] }, finishReason: "STOP" }],
  });
  expect(GOOGLE_GENERATE.text(google)).toBe("Done.");
  const anthropic = JSON.stringify({
    content: [
      { type: "thinking", thinking: "hmm" },
      { type: "text", text: "Done." },
    ],
    stop_reason: "end_turn",
  });
  expect(ANTHROPIC_MESSAGES.text(anthropic)).toBe("Done.");
  const responses = JSON.stringify({
    status: "completed",
    output: [
      { type: "reasoning", summary: [] },
      { type: "message", content: [{ type: "output_text", text: "Done." }] },
    ],
  });
  expect(OPENAI_RESPONSES.text(responses)).toBe("Done.");
});
