// A reasoning model's thinking that comes back as reply text. With thinking on, a chat template can open the
// reasoning in the prompt (Nemotron Cascade 3's ends with `<think>`), so the model only ever writes the closing tag;
// the engine adds the opening one and splits the reasoning out. When that split misses, or the model writes a second
// stretch of reasoning after the engine's split, the reply text carries the reasoning and a bare `</think>`, and the
// person would read it as the answer. With thinking on, reply text before a bare `</think>` is reasoning: every
// engine's answer goes through this on its way out of the gate.

const OPEN = "<think>";
const CLOSE = "</think>";

/** Reply text split at a bare `</think>`: what's before it (without an opening tag) is reasoning. */
export function splitThinking(text: string): { reasoning: string; content: string } | undefined {
  const at = text.indexOf(CLOSE);
  if (at < 0) return undefined;
  const before = text.slice(0, at);
  const open = before.lastIndexOf(OPEN);
  return {
    reasoning: (open >= 0 ? before.slice(open + OPEN.length) : before).trim(),
    content: (open >= 0 ? before.slice(0, open) : "") + text.slice(at + CLOSE.length).replace(/^\s+/, ""),
  };
}

type Delta = { content?: unknown; reasoning_content?: unknown; tool_calls?: unknown[]; [k: string]: unknown };
type Chunk = { choices?: Array<{ index?: number; delta?: Delta; finish_reason?: unknown }>; [k: string]: unknown };

/** A non-streamed answer with its reasoning moved out of the reply text. */
export function splitAnswer(json: string): string {
  let d: { choices?: Array<{ message?: { content?: unknown; reasoning_content?: unknown } }> };
  try {
    d = JSON.parse(json);
  } catch {
    return json;
  }
  let changed = false;
  for (const c of d.choices ?? []) {
    const m = c.message;
    if (!m || typeof m.content !== "string") continue;
    const s = splitThinking(m.content);
    if (!s) continue;
    const had = typeof m.reasoning_content === "string" && m.reasoning_content ? `${m.reasoning_content}\n\n` : "";
    m.reasoning_content = had + s.reasoning;
    m.content = s.content;
    changed = true;
  }
  return changed ? JSON.stringify(d) : json;
}

/** After reasoning came back on its own, how much reply text is held in case more reasoning follows (~250 tokens). */
export const AFTER_REASONING_HOLD = 1000;

/**
 * A streamed answer (server-sent events) with its reasoning moved out of the reply text.
 * - No reasoning came back before the reply text: with thinking on, the engine's split missed (a working one always
 *   sends reasoning first), so the text is held until it can no longer be reasoning: a bare `</think>` (what's before
 *   it goes out as reasoning), a tool call, the end of the answer or of the stream.
 * - Reasoning came back first: only its first AFTER_REASONING_HOLD characters are held (a second stretch of reasoning
 *   closed by a bare `</think>`); then the reply streams as it comes, a stray `</think>` left out.
 * Everything else (reasoning, prompt progress, usage, tool calls) passes at once.
 */
export function splitThinkingStream(): TransformStream<Uint8Array, Uint8Array> {
  const decoder = new TextDecoder();
  const encoder = new TextEncoder();
  let pending = "";
  let held = "";
  let decided = false;
  let reasoned = false;
  let template: Record<string, unknown> | undefined;
  const event = (c: unknown) => `data: ${JSON.stringify(c)}\n\n`;
  const chunkWith = (delta: Delta) => ({
    ...(template ?? { object: "chat.completion.chunk" }),
    choices: [{ index: 0, delta, finish_reason: null }],
  });
  /** The held text as it turned out to be (reasoning then reply, or all reply); after it, everything passes. */
  const release = (): string => {
    decided = true;
    const text = held;
    held = "";
    if (!text) return "";
    const s = splitThinking(text);
    if (!s) return event(chunkWith({ content: text }));
    return (
      (s.reasoning ? event(chunkWith({ reasoning_content: s.reasoning })) : "") +
      (s.content ? event(chunkWith({ content: s.content })) : "")
    );
  };
  const one = (raw: string): string => {
    const data = raw
      .split(/\r?\n/)
      .find((l) => l.startsWith("data:"))
      ?.slice(5)
      .trim();
    if (data === undefined) return `${raw}\n\n`;
    if (data === "[DONE]") return `${decided ? "" : release()}${raw}\n\n`;
    let c: Chunk;
    try {
      c = JSON.parse(data);
    } catch {
      return `${raw}\n\n`;
    }
    const choice = c.choices?.[0];
    const delta = choice?.delta;
    if (!choice || !delta) return `${raw}\n\n`;
    if (decided) {
      // A stray closing tag after the reply started streaming: never shown.
      if (typeof delta.content === "string" && delta.content.includes(CLOSE)) {
        delta.content = delta.content.split(CLOSE).join("");
        return event(c);
      }
      return `${raw}\n\n`;
    }
    if (!template) {
      const { choices: _c, usage: _u, prompt_progress: _p, timings: _t, ...rest } = c;
      template = rest;
    }
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content) reasoned = true;
    let before = "";
    if (typeof delta.content === "string" && delta.content) {
      held += delta.content;
      delete delta.content;
      if (held.includes(CLOSE) || (reasoned && held.length >= AFTER_REASONING_HOLD)) before = release();
    }
    if (!decided && (delta.tool_calls?.length || choice.finish_reason)) before = release();
    const rest =
      Object.entries(delta).some(([k, v]) => k !== "role" && v != null && v !== "") ||
      !!choice.finish_reason ||
      "usage" in c ||
      "prompt_progress" in c ||
      "timings" in c;
    return before + (rest || !before ? event(c) : "");
  };
  return new TransformStream({
    transform(bytes, ctl) {
      pending += decoder.decode(bytes, { stream: true });
      const events = pending.split(/\r?\n\r?\n/);
      pending = events.pop() ?? "";
      const text = events.map(one).join("");
      if (text) ctl.enqueue(encoder.encode(text));
    },
    flush(ctl) {
      pending += decoder.decode();
      const text = (pending.trim() ? one(pending.trim()) : "") + (decided ? "" : release());
      if (text) ctl.enqueue(encoder.encode(text));
    },
  });
}

/** A non-streamed answer, read whole, with its reasoning moved out of the reply text. */
export function splitAnswerStream(): TransformStream<Uint8Array, Uint8Array> {
  const parts: Uint8Array[] = [];
  return new TransformStream({
    transform(bytes) {
      parts.push(bytes);
    },
    flush(ctl) {
      ctl.enqueue(new TextEncoder().encode(splitAnswer(Buffer.concat(parts).toString("utf8"))));
    },
  });
}
