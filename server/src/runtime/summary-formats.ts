// A conversation summary (OpenCode's compaction) in each provider API's own format, streamed or whole: how it ended,
// its text, the turns it summarizes, and an answer of KrewBot's in its place (runtime/local/summary.ts checks it).

type Body = Record<string, unknown>;

/** One turn of the conversation being summarized, as KrewBot's checkpoint shows it. */
export type Turn = { role: "user" | "assistant" | "tool"; text: string };

export type SummaryEnd = "stop" | "length" | "tool";

export interface SummaryFormat {
  /** How the answer ended: as usual (`stop`), at the output limit (`length`), calling a tool (`tool`), or none of these (an error). */
  end(raw: string): SummaryEnd | undefined;
  /** The answer's text, its reasoning left out (as OpenCode reads it). */
  text(raw: string): string;
  /** The conversation's turns, oldest first, without the instructions. */
  turns(body: Body): Turn[];
  /** An answer of `content` as the caller asked for it: streamed, or whole. */
  reply(body: Body, content: string, stream: boolean): Response;
  /**
   * The same request asked again after an answer that was no summary: thinking least, with at least
   * `tokens` of room (more if it had more). Only the fields the request already uses are changed, so no API sees a
   * field it doesn't take.
   */
  retry(body: Body, tokens: number): Body;
}

/** At least `tokens`: a limit the request already had, if bigger. */
const room = (had: unknown, tokens: number) => Math.max(typeof had === "number" ? had : 0, tokens);
const obj = (v: unknown): Body | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Body) : undefined);

/** A response streamed as server-sent events (rather than one JSON body); it may open with a comment (": processing"). */
export const isStream = (raw: string): boolean => /^\s*(data|event|id|retry)?:/.test(raw);

/** A streamed response's events, or a whole one's body: as JSON objects, in order. */
function events(raw: string): Body[] {
  if (!isStream(raw)) {
    try {
      const body = JSON.parse(raw) as unknown;
      return body && typeof body === "object" ? (Array.isArray(body) ? (body as Body[]) : [body as Body]) : [];
    } catch {
      return [];
    }
  }
  const out: Body[] = [];
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data.startsWith("{")) continue;
    try {
      out.push(JSON.parse(data) as Body);
    } catch {
      // not an event: skipped
    }
  }
  return out;
}

const sse = (list: Array<{ event?: string; data: unknown }>, done = false) =>
  new Response(
    list.map((e) => `${e.event ? `event: ${e.event}\n` : ""}data: ${JSON.stringify(e.data)}\n\n`).join("") +
      (done ? "data: [DONE]\n\n" : ""),
    { headers: { "content-type": "text/event-stream" } },
  );

const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined ? "" : JSON.stringify(v));
const arr = (v: unknown): Body[] => (Array.isArray(v) ? (v as Body[]) : []);
const ID = "krewbot-checkpoint";

/** OpenAI's chat completions: local engines, your model server, OpenRouter, some of OpenCode's free models. */
export const CHAT_COMPLETIONS: SummaryFormat = {
  end(raw) {
    if (/"finish_reason"\s*:\s*"length"/.test(raw)) return "length";
    // Some servers end a tool call with "stop": the call itself says so.
    const key = isStream(raw) ? "delta" : "message";
    const called = events(raw).some((e) => arr((arr(e.choices)[0]?.[key] as Body | undefined)?.tool_calls).length > 0);
    if (called || /"finish_reason"\s*:\s*"(tool_calls|function_call)"/.test(raw)) return "tool";
    return /"finish_reason"\s*:\s*"(stop|end)"/.test(raw) ? "stop" : undefined;
  },
  text(raw) {
    const key = isStream(raw) ? "delta" : "message";
    return events(raw)
      .map((e) => str(((arr(e.choices)[0]?.[key] as Body | undefined)?.content as unknown) ?? ""))
      .join("");
  },
  turns(body) {
    return arr(body.messages)
      .filter((m) => m.role !== "system" && m.role !== "developer")
      .map((m) => {
        const calls = arr(m.tool_calls).map((c) => {
          const f = (c.function ?? {}) as Body;
          return `[called ${str(f.name)}(${str(f.arguments)})]`;
        });
        const role = m.role === "user" ? "user" : m.role === "tool" ? "tool" : "assistant";
        return { role, text: [contentText(m.content), ...calls].filter(Boolean).join("\n") };
      });
  },
  reply(body, content, stream) {
    const base = { id: ID, created: Math.floor(Date.now() / 1000), model: body.model };
    if (!stream)
      return Response.json({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
      });
    const chunk = (delta: Body, finish: string | null) => ({
      data: { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: finish }] },
    });
    return sse([chunk({ role: "assistant", content }, null), chunk({}, "stop")], true);
  },
  retry(body, tokens) {
    const out: Body = { ...body };
    if (out.max_completion_tokens !== undefined) out.max_completion_tokens = room(out.max_completion_tokens, tokens);
    else out.max_tokens = room(out.max_tokens, tokens);
    if (out.reasoning_effort !== undefined) out.reasoning_effort = "low";
    // OpenRouter's own field.
    const reasoning = obj(out.reasoning);
    if (reasoning) out.reasoning = { ...reasoning, effort: "low", ...(reasoning.max_tokens !== undefined ? { max_tokens: 1024 } : {}) };
    return out;
  },
};

/** Text of a chat-completions or Anthropic content: a string, or its text parts (an image as "[image]"). */
function contentText(content: unknown): string {
  if (typeof content === "string") return content;
  return arr(content)
    .map((p) =>
      p.type === "text" || p.type === "input_text" || p.type === "output_text" ? str(p.text) : /image/.test(str(p.type)) ? "[image]" : "",
    )
    .join("");
}

/** Anthropic's Messages API. */
export const ANTHROPIC_MESSAGES: SummaryFormat = {
  end(raw) {
    if (/"stop_reason"\s*:\s*"(max_tokens|model_context_window_exceeded)"/.test(raw)) return "length";
    if (/"stop_reason"\s*:\s*"tool_use"/.test(raw)) return "tool";
    return /"stop_reason"\s*:\s*"(end_turn|stop_sequence)"/.test(raw) ? "stop" : undefined;
  },
  text(raw) {
    if (!isStream(raw))
      return arr(events(raw)[0]?.content)
        .filter((b) => b.type === "text")
        .map((b) => str(b.text))
        .join("");
    return events(raw)
      .filter((e) => e.type === "content_block_delta" && (e.delta as Body | undefined)?.type === "text_delta")
      .map((e) => str((e.delta as Body).text))
      .join("");
  },
  turns(body) {
    return arr(body.messages).map((m) => {
      const blocks = typeof m.content === "string" ? [{ type: "text", text: m.content }] : arr(m.content);
      const results = blocks.filter((b) => b.type === "tool_result");
      const text = blocks
        .map((b) =>
          b.type === "text"
            ? str(b.text)
            : b.type === "tool_use"
              ? `[called ${str(b.name)}(${str(b.input)})]`
              : b.type === "tool_result"
                ? contentText(b.content)
                : b.type === "image" || b.type === "document"
                  ? "[image]"
                  : "",
        )
        .filter(Boolean)
        .join("\n");
      const role = m.role === "assistant" ? "assistant" : results.length && results.length === blocks.length ? "tool" : "user";
      return { role, text };
    });
  },
  reply(body, content, stream) {
    const usage = { input_tokens: 0, output_tokens: 0 };
    const message = { id: ID, type: "message", role: "assistant", model: body.model, stop_sequence: null };
    if (!stream) return Response.json({ ...message, content: [{ type: "text", text: content }], stop_reason: "end_turn", usage });
    const e = (event: string, data: Body) => ({ event, data: { type: event, ...data } });
    return sse([
      e("message_start", { message: { ...message, content: [], stop_reason: null, usage } }),
      e("content_block_start", { index: 0, content_block: { type: "text", text: "" } }),
      e("content_block_delta", { index: 0, delta: { type: "text_delta", text: content } }),
      e("content_block_stop", { index: 0 }),
      e("message_delta", { delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 0 } }),
      e("message_stop", {}),
    ]);
  },
  retry: anthropicRetry,
};

/** Anthropic's retry: thinking at its least (a budget of 1,024, the smallest; or low effort). */
function anthropicRetry(body: Body, tokens: number): Body {
  const out: Body = { ...body, max_tokens: room(body.max_tokens, tokens) };
  const thinking = obj(body.thinking);
  if (thinking?.type === "enabled") out.thinking = { ...thinking, budget_tokens: 1024 };
  const config = obj(body.output_config);
  if (config?.effort !== undefined) out.output_config = { ...config, effort: "low" };
  return out;
}

/** OpenAI's Responses API: OpenAI, and the ChatGPT plan. */
export const OPENAI_RESPONSES: SummaryFormat = {
  end(raw) {
    const list = events(raw);
    const last = isStream(raw)
      ? (list.findLast((e) => /^response\.(completed|incomplete|failed)$/.test(str(e.type)))?.response as Body | undefined)
      : list[0];
    // A tool call completes as text does. Streamed, it's also an item of its own (the last event may leave them out).
    const items = [...arr(last?.output), ...list.map((e) => obj(e.item))];
    if (last?.status === "completed") return items.some((i) => i?.type === "function_call") ? "tool" : "stop";
    const reason = (last?.incomplete_details as Body | undefined)?.reason;
    return last?.status === "incomplete" && reason === "max_output_tokens" ? "length" : undefined;
  },
  text(raw) {
    if (isStream(raw))
      return events(raw)
        .filter((e) => e.type === "response.output_text.delta")
        .map((e) => str(e.delta))
        .join("");
    return arr(events(raw)[0]?.output)
      .filter((o) => o.type === "message")
      .flatMap((o) => arr(o.content))
      .filter((c) => c.type === "output_text")
      .map((c) => str(c.text))
      .join("");
  },
  turns(body) {
    const input = typeof body.input === "string" ? [{ role: "user", content: body.input }] : arr(body.input);
    return input.flatMap((i): Turn[] => {
      if (i.type === "function_call") return [{ role: "assistant", text: `[called ${str(i.name)}(${str(i.arguments)})]` }];
      if (i.type === "function_call_output")
        return [{ role: "tool", text: typeof i.output === "string" ? i.output : contentText(i.output) }];
      if ((i.type === undefined || i.type === "message") && (i.role === "user" || i.role === "assistant"))
        return [{ role: i.role, text: contentText(i.content) }];
      return [];
    });
  },
  reply(body, content, stream) {
    const part = { type: "output_text", text: content, annotations: [] };
    const item = { type: "message", id: `msg_${ID}`, status: "completed", role: "assistant", content: [part] };
    const response = {
      id: `resp_${ID}`,
      object: "response",
      created_at: Math.floor(Date.now() / 1000),
      status: "completed",
      model: body.model,
      output: [item],
      incomplete_details: null,
      error: null,
      usage: {
        input_tokens: 0,
        input_tokens_details: { cached_tokens: 0 },
        output_tokens: 0,
        output_tokens_details: { reasoning_tokens: 0 },
        total_tokens: 0,
      },
    };
    if (!stream) return Response.json(response);
    let n = 0;
    const e = (event: string, data: Body) => ({ event, data: { type: event, sequence_number: n++, ...data } });
    const at = { item_id: item.id, output_index: 0, content_index: 0 };
    return sse([
      e("response.created", { response: { ...response, status: "in_progress", output: [] } }),
      e("response.output_item.added", { output_index: 0, item: { ...item, status: "in_progress", content: [] } }),
      e("response.content_part.added", { ...at, part: { ...part, text: "" } }),
      e("response.output_text.delta", { ...at, delta: content }),
      e("response.output_text.done", { ...at, text: content }),
      e("response.content_part.done", { ...at, part }),
      e("response.output_item.done", { output_index: 0, item }),
      e("response.completed", { response }),
    ]);
  },
  retry(body, tokens) {
    const out: Body = { ...body, max_output_tokens: room(body.max_output_tokens, tokens) };
    const reasoning = obj(body.reasoning);
    if (reasoning?.effort !== undefined) out.reasoning = { ...reasoning, effort: "low" };
    return out;
  },
};

/** Google's Gemini API (generateContent, streamed or whole). */
export const GOOGLE_GENERATE: SummaryFormat = {
  end(raw) {
    const finish = events(raw)
      .map((e) => str(arr(e.candidates)[0]?.finishReason))
      .findLast(Boolean);
    if (finish === "MAX_TOKENS") return "length";
    // A tool call ends with STOP too.
    const parts = events(raw).flatMap((e) => arr((arr(e.candidates)[0]?.content as Body | undefined)?.parts));
    return finish !== "STOP" ? undefined : parts.some((p) => p.functionCall) ? "tool" : "stop";
  },
  text(raw) {
    return events(raw)
      .flatMap((e) => arr((arr(e.candidates)[0]?.content as Body | undefined)?.parts))
      .filter((p) => typeof p.text === "string" && !p.thought)
      .map((p) => str(p.text))
      .join("");
  },
  turns(body) {
    return arr(body.contents).map((c) => {
      const parts = arr(c.parts);
      const text = parts
        .map((p) =>
          typeof p.text === "string"
            ? p.thought
              ? ""
              : p.text
            : p.functionCall
              ? `[called ${str((p.functionCall as Body).name)}(${str((p.functionCall as Body).args)})]`
              : p.functionResponse
                ? str((p.functionResponse as Body).response)
                : p.inlineData || p.fileData
                  ? "[image]"
                  : "",
        )
        .filter(Boolean)
        .join("\n");
      const tool = parts.length > 0 && parts.every((p) => p.functionResponse);
      return { role: c.role === "model" ? "assistant" : tool ? "tool" : "user", text };
    });
  },
  reply(_body, content, stream) {
    const answer = {
      candidates: [{ content: { role: "model", parts: [{ text: content }] }, finishReason: "STOP", index: 0 }],
      usageMetadata: { promptTokenCount: 0, candidatesTokenCount: 0, totalTokenCount: 0 },
    };
    return stream ? sse([{ data: answer }]) : Response.json(answer);
  },
  retry(body, tokens) {
    const config = obj(body.generationConfig) ?? {};
    const thinking = obj(config.thinkingConfig);
    return {
      ...body,
      generationConfig: {
        ...config,
        maxOutputTokens: room(config.maxOutputTokens, tokens),
        ...(thinking
          ? {
              thinkingConfig: {
                ...thinking,
                ...(thinking.thinkingLevel !== undefined ? { thinkingLevel: "low" } : {}),
                ...(typeof thinking.thinkingBudget === "number" && thinking.thinkingBudget > 1024 ? { thinkingBudget: 1024 } : {}),
              },
            }
          : {}),
      },
    };
  },
};

/** Whether a call asks for its answer streamed: Google says so in its path, the others in the body. */
export const streamed = (path: string, body: Body): boolean => /:streamGenerateContent/.test(path) || body.stream === true;

/** The format of a model call, by its path (whatever the provider's address); undefined for any other call. */
export function formatOf(path: string): SummaryFormat | undefined {
  const p = path.split("?")[0]!;
  if (p.endsWith("/chat/completions")) return CHAT_COMPLETIONS;
  if (p.endsWith("/messages")) return ANTHROPIC_MESSAGES;
  if (p.endsWith("/responses")) return OPENAI_RESPONSES;
  if (/:(stream)?[gG]enerateContent$/.test(p)) return GOOGLE_GENERATE;
  return undefined;
}
