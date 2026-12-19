// A summary's check in each provider API's format, streamed and whole: one without the template's headings is put under
// one, an empty one becomes KrewBot's checkpoint of the latest turns, one cut off at the output limit is asked again in
// the API's own form (then used, put right, or replaced by the checkpoint), and any other is kept as it came. The end to end
// path (OpenCode, its plugin, a stand-in provider) is test/e2e/provider-summary.test.ts.
import { describe, expect, test } from "bun:test";
import { checkedSummary, SUMMARY_RETRY_TOKENS, TRIMMED_NOTE } from "../../src/runtime/local/summary.ts";
import { ANTHROPIC_MESSAGES, CHAT_COMPLETIONS, formatOf, GOOGLE_GENERATE, OPENAI_RESPONSES } from "../../src/runtime/summary-formats.ts";

const NO_HEADINGS = "Elena wants the cover letter in English; the agreed fee is 680.";
const WITH_HEADING = "## Objective\n- Help Elena.\n\n## Important Context\n- The fee is 680.";

/** Each format: its path, a request with a few turns (the last one asks for the summary), and an answer's maker. */
const formats = [
  {
    name: "chat completions",
    path: "/v1/chat/completions",
    format: CHAT_COMPLETIONS,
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

describe.each(formats)("$name", ({ path, format, request: asked, cut, retried }) => {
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
    const checked = async (text: string) => use(checkedSummary(at, JSON.stringify(request), await answer(text), 200_000));

    test(`${stream ? "streamed" : "whole"}: one cut off at the output limit is asked again, thinking least with more room`, async () => {
      const check = checkedSummary(at, JSON.stringify(request), cut, 200_000);
      expect(check && "retry" in check).toBe(true);
      expect(JSON.parse((check as { retry: string }).retry)).toEqual({ ...request, ...retried });
    });

    test(`${stream ? "streamed" : "whole"}: the retry's answer is used, put under a heading when it has none`, async () => {
      const again = (text: string) => answer(text).then((raw) => use(checkedSummary(at, JSON.stringify(request), raw, 200_000, {})));
      const kept = (await again(WITH_HEADING))!;
      expect(format.text(kept.raw)).toBe(WITH_HEADING);
      expect(kept.type).toBe(stream ? "text/event-stream" : "application/json");
      expect(format.text((await again(NO_HEADINGS))!.raw)).toBe(`## Important Context\n\n${NO_HEADINGS}`);
    });

    test(`${stream ? "streamed" : "whole"}: a retry cut off again, or failed, becomes the checkpoint, in the form asked`, async () => {
      for (const [raw, failed] of [
        [cut, false],
        ["", true],
      ] as const) {
        const fixed = (await use(checkedSummary(at, JSON.stringify(request), raw, 200_000, { failed })))!;
        expect(format.text(fixed.raw)).toContain(TRIMMED_NOTE);
        expect(fixed.type).toStartWith(stream ? "text/event-stream" : "application/json");
      }
    });

    test(`${stream ? "streamed" : "whole"}: an answer reads back as its text, ended as usual`, async () => {
      const raw = await answer(NO_HEADINGS);
      expect(format.text(raw)).toBe(NO_HEADINGS);
      expect(format.end(raw)).toBe("stop");
    });

    test(`${stream ? "streamed" : "whole"}: one without the template's headings is put under one, in the same form`, async () => {
      const fixed = (await checked(NO_HEADINGS))!;
      expect(format.text(fixed.raw)).toBe(`## Important Context\n\n${NO_HEADINGS}`);
      expect(format.end(fixed.raw)).toBe("stop");
      expect(fixed.type).toBe(stream ? "text/event-stream" : "application/json;charset=utf-8");
    });

    test(`${stream ? "streamed" : "whole"}: an empty one becomes the checkpoint of the latest turns`, async () => {
      const text = format.text((await checked(""))!.raw);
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
      expect(await checked(WITH_HEADING)).toBeUndefined();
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
