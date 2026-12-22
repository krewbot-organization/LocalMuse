// With thinking on, reasoning that came back as reply text (a bare `</think>`, the engine's split missed or a second
// stretch) is moved out of the reply on every engine, streamed or not; normal replies still stream as they come.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalGate, type GateTarget } from "../../src/runtime/local/gate.ts";
import { AFTER_REASONING_HOLD, splitAnswer, splitThinking, splitThinkingStream } from "../../src/runtime/local/think-split.ts";

const REASONING = "The person wants the order placed, but it's waiting for approval. I shouldn't retry.";
const REPLY = "The order is waiting for your approval: say **approve #1** and I'll place it.";

test("text before a bare </think> is reasoning; an opening tag is dropped; none: nothing to split", () => {
  expect(splitThinking(`${REASONING}</think>\n\n${REPLY}`)).toEqual({ reasoning: REASONING, content: REPLY });
  expect(splitThinking(`<think>\n${REASONING}\n</think>${REPLY}`)).toEqual({ reasoning: REASONING, content: REPLY });
  expect(splitThinking(`${REASONING}</think>`)).toEqual({ reasoning: REASONING, content: "" });
  expect(splitThinking(REPLY)).toBeUndefined();
});

test("a non-streamed answer: reasoning moved out, added to any the engine split itself", () => {
  const a = (content: string, reasoning_content?: string) =>
    JSON.stringify({
      choices: [{ index: 0, message: { role: "assistant", content, ...(reasoning_content ? { reasoning_content } : {}) } }],
    });
  expect(JSON.parse(splitAnswer(a(`${REASONING}</think>${REPLY}`))).choices[0].message).toEqual({
    role: "assistant",
    content: REPLY,
    reasoning_content: REASONING,
  });
  expect(JSON.parse(splitAnswer(a(`more</think>${REPLY}`, "first"))).choices[0].message.reasoning_content).toBe("first\n\nmore");
  expect(splitAnswer(a(REPLY))).toBe(a(REPLY));
});

const sse = (deltas: Array<Record<string, unknown>>, finish = "stop") =>
  [
    ...deltas.map((delta) => ({ id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta, finish_reason: null }] })),
    { id: "x", object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: finish }] },
  ]
    .map((c) => `data: ${JSON.stringify(c)}\n\n`)
    .join("") + "data: [DONE]\n\n";

/** What a stream says, as text and reasoning, and its events in order. */
async function read(input: string, cut = 7) {
  const enc = new TextEncoder();
  const src = new ReadableStream<Uint8Array>({
    start(c) {
      // Cut anywhere: events split across reads.
      for (let i = 0; i < input.length; i += cut) c.enqueue(enc.encode(input.slice(i, i + cut)));
      c.close();
    },
  });
  const out = await new Response(splitThinkingStream(src)).text();
  const events = out
    .split("\n\n")
    .filter((e) => e.startsWith("data:") && !e.includes("[DONE]"))
    .map((e) => JSON.parse(e.slice(5)));
  const deltas = events.map((e) => e.choices?.[0]?.delta ?? {});
  return {
    out,
    events,
    content: deltas.map((d) => d.content ?? "").join(""),
    reasoning: deltas.map((d) => d.reasoning_content ?? "").join(""),
  };
}

const words = (s: string) => s.split(/(?<= )/).map((w) => ({ content: w }));

test("streamed, the engine's split missed: the reasoning goes out as reasoning, the reply after it", async () => {
  const r = await read(sse([{ role: "assistant" }, ...words(REASONING), { content: "</th" }, { content: "ink>\n\n" }, ...words(REPLY)]));
  expect(r.reasoning).toBe(REASONING);
  expect(r.content).toBe(REPLY);
  expect(r.out).not.toContain("think>");
  expect(r.out.trimEnd().endsWith("data: [DONE]")).toBe(true);
});

test("streamed: reasoning that ends in a tool call with no reply", async () => {
  const call = { tool_calls: [{ index: 0, id: "c1", type: "function", function: { name: "open", arguments: "{}" } }] };
  const r = await read(sse([...words(REASONING), { content: "</think>" }, call], "tool_calls"));
  expect(r.reasoning).toBe(REASONING);
  expect(r.content).toBe("");
  expect(r.events.some((e) => e.choices[0].delta.tool_calls)).toBe(true);
});

test("streamed: a second stretch of reasoning after the engine's own, closed by a bare </think>", async () => {
  const r = await read(sse([{ reasoning_content: "First thoughts." }, ...words(REASONING), { content: "</think>" }, ...words(REPLY)]));
  expect(r.reasoning).toBe(`First thoughts.${REASONING}`);
  expect(r.content).toBe(REPLY);
});

test("streamed, a normal reply after reasoning: unchanged, and it streams once past the short hold", async () => {
  const long = "word ".repeat(AFTER_REASONING_HOLD / 5 + 100);
  const input = sse([{ reasoning_content: "Thinking." }, ...words(long)]);
  const r = await read(input);
  expect(r.content).toBe(long);
  expect(r.reasoning).toBe("Thinking.");
  // Past the hold the words go out one event each, as they came.
  expect(r.events.filter((e) => e.choices[0].delta.content).length).toBeGreaterThan(90);
  // A reply that never had reasoning or a tag, short: the same text in the end.
  expect((await read(sse(words(REPLY)))).content).toBe(REPLY);
});

test("streamed: progress, usage and the end pass; a stray </think> after the reply started is left out", async () => {
  const progress = `data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: null } }], prompt_progress: { processed: 10 } })}\n\n`;
  const long = "word ".repeat(AFTER_REASONING_HOLD / 5 + 1);
  const r = await read(progress + sse([{ reasoning_content: "Hm." }, ...words(long), { content: "</think>tail" }]));
  expect(r.out).toContain('"prompt_progress"');
  expect(r.content).toBe(`${long}tail`);
});

test("a </think> the reply quotes stays: in backticks, quotes or a code block", async () => {
  for (const reply of [
    "The closing tag is `</think>`: everything before it is the model's reasoning.",
    'Split on "</think>" and keep the rest.',
    "Like this:\n```python\ntext.split('<think>')[-1].split('</think>')\n```\nThat's it.",
  ]) {
    expect(splitThinking(reply)).toBeUndefined();
    expect((await read(sse(words(reply)))).content).toBe(reply);
    const long = "word ".repeat(AFTER_REASONING_HOLD / 5 + 1);
    expect((await read(sse([{ reasoning_content: "Hm." }, ...words(long + reply)]))).content).toBe(long + reply);
  }
});

test("streamed: a stray </think> cut between two pieces after the reply started is left out too", async () => {
  const long = "word ".repeat(AFTER_REASONING_HOLD / 5 + 1);
  const r = await read(sse([{ reasoning_content: "Hm." }, ...words(long), { content: "end</th" }, { content: "ink> tail" }]));
  expect(r.content).toBe(`${long}end tail`);
  // A piece that only looks like a tag's start goes out with the next one, or at the end.
  expect((await read(sse([{ reasoning_content: "Hm." }, ...words(long), { content: "a </" }]))).content).toBe(`${long}a </`);
});

test("streamed: an engine's `reasoning` field counts as reasoning; the first event keeps its role", async () => {
  const long = "word ".repeat(AFTER_REASONING_HOLD / 5 + 50);
  const r = await read(sse([{ reasoning: "Hm." }, ...words(long)]));
  expect(r.events.filter((e) => e.choices[0].delta.content).length).toBeGreaterThan(40);
  const first = await read(sse([{ role: "assistant", content: `${REASONING}</think>${REPLY}` }]));
  expect(first.events.some((e) => e.choices[0].delta.role === "assistant")).toBe(true);
  expect(first.content).toBe(REPLY);
});

test("streamed: broken partway, what was held goes out before the error", async () => {
  const enc = new TextEncoder();
  let n = 0;
  const src = new ReadableStream<Uint8Array>({
    pull(c) {
      if (n++ === 0)
        c.enqueue(enc.encode(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Partial answer" } }] })}\n\n`));
      else c.error(new Error("engine gone"));
    },
  });
  const reader = splitThinkingStream(src).getReader();
  let text = "";
  const dec = new TextDecoder();
  await expect(
    (async () => {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) return;
        text += dec.decode(value);
      }
    })(),
  ).rejects.toThrow("engine gone");
  expect(text).toContain("Partial answer");
});

/** An engine that writes `deltas` one per `ms`, streamed or as one answer. */
function engine(deltas: Array<Record<string, unknown>>, ms = 0) {
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      const body = (await req.json()) as { stream?: boolean };
      if (!body.stream) {
        const content = deltas.map((d) => d.content ?? "").join("");
        return Response.json({
          id: "x",
          object: "chat.completion",
          choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
        });
      }
      const enc = new TextEncoder();
      return new Response(
        new ReadableStream({
          async start(c) {
            for (const e of sse(deltas).split(/(?<=\n\n)/)) {
              c.enqueue(enc.encode(e));
              if (ms) await Bun.sleep(ms);
            }
            c.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  });
  return { server, url: `http://127.0.0.1:${server.port}` };
}

function gate(url: string, thinks: boolean) {
  const target: GateTarget = { url, key: "k", slots: 1, ...(thinks ? { thinks: true } : {}) };
  const g = new LocalGate({
    ready: async () => target,
    current: () => target,
    crashed: async () => {},
    first: () => true,
    activity() {},
    slotsDir: mkdtempSync(join(tmpdir(), "lm-think-")),
    used() {},
  });
  return (extra: Record<string, unknown>) =>
    g.handle(
      new Request("http://x/v1/chat/completions", {
        method: "POST",
        headers: { "x-opencode-session": "s" },
        body: JSON.stringify({ messages: [{ role: "user", content: "hi" }], ...extra }),
      }),
      "/v1/chat/completions",
    );
}

test("through the gate: split for a thinking model, streamed and not; a model without thinking untouched", async () => {
  const e = engine([...words(REASONING), { content: "</think>" }, ...words(REPLY)]);
  try {
    const streamed = await (await gate(e.url, true)({ stream: true })).text();
    expect(streamed).toContain(JSON.stringify(REASONING).slice(1, 30));
    expect(streamed).not.toContain("</think>");
    const whole = await (await gate(e.url, true)({ stream: false })).json();
    expect(whole.choices[0].message).toMatchObject({ content: REPLY, reasoning_content: REASONING });
    // The call turns thinking off, or the model doesn't think: passed as it came.
    expect(await (await gate(e.url, true)({ stream: false, chat_template_kwargs: { enable_thinking: false } })).text()).toContain(
      "</think>",
    );
    expect(await (await gate(e.url, false)({ stream: true })).text()).toContain("</think>");
  } finally {
    e.server.stop(true);
  }
});

test("through the gate: after reasoning, a reply's first words arrive long before its end", async () => {
  const e = engine([{ reasoning_content: "Thinking." }, ...words("word ".repeat(AFTER_REASONING_HOLD / 5 + 200))], 2);
  try {
    const res = await gate(e.url, true)({ stream: true });
    const reader = res.body!.getReader();
    const dec = new TextDecoder();
    const t0 = Date.now();
    let text = "";
    let firstWords = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      text += dec.decode(value, { stream: true });
      if (!firstWords && text.includes('"content":"word ')) firstWords = Date.now() - t0;
    }
    const total = Date.now() - t0;
    expect(firstWords).toBeGreaterThan(0);
    expect(firstWords).toBeLessThan(total * 0.75);
  } finally {
    e.server.stop(true);
  }
});
