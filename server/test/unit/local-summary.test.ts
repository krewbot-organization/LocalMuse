// A summary on a model on this Mac that reaches the output limit, or isn't one: asked again thinking least, then
// KrewBot's own checkpoint. Seen with a local model whose every summary overflowed: the compaction failed and the chat stayed stuck.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalGate } from "../../src/runtime/local/gate.ts";
import {
  SUMMARY_RETRY_NOTE,
  SUMMARY_RETRY_TOKENS,
  TRIMMED_NOTE,
  quarterTokens,
  hasHeading,
  leastThinking,
  summarize,
} from "../../src/runtime/local/summary.ts";
import { memoryText } from "../../src/runtime/stable-request.ts";

const messages = [
  { role: "system", content: "You are KrewBot." },
  { role: "user", content: "Remember CITRUS-7279." },
  { role: "assistant", content: "OK", tool_calls: [{ function: { name: "memory_read", arguments: "{}" } }] },
  { role: "tool", content: [{ type: "text", text: "nothing saved" }] },
  { role: "user", content: "x".repeat(400) },
  { role: "user", content: "Summarize the conversation above." },
];
const request = (stream: boolean) =>
  new Request("http://x/v1/chat/completions", {
    method: "POST",
    headers: { "x-opencode-session": "s1" },
    body: JSON.stringify({ model: "m", stream, messages }),
  });
// As an engine streams it: text, then how it ended.
const streamed = (finish: string, content: string) =>
  new Response(
    [{ choices: [{ index: 0, delta: { content }, finish_reason: null }] }, { choices: [{ index: 0, delta: {}, finish_reason: finish }] }]
      .map((e) => `data: ${JSON.stringify(e)}\n\n`)
      .join("") + "data: [DONE]\n\n",
    { headers: { "content-type": "text/event-stream" } },
  );
const whole = (finish: string, content: string) =>
  Response.json({ choices: [{ index: 0, finish_reason: finish, message: { role: "assistant", content } }] });
// A summary that follows OpenCode's template (it checks for one of its headings).
const SUMMARY = "## Objective\n- Help Elena.\n\n## Important Context\n- The code is CITRUS-7279.";
const engine = (answers: Response[]) => {
  const sent: Record<string, any>[] = [];
  const handle = async (req: Request, path: string) => {
    expect(path).toBe("/v1/chat/completions");
    expect(req.headers.get("x-opencode-session")).toBe("s1");
    sent.push((await req.json()) as Record<string, any>);
    return answers.shift()!;
  };
  return { sent, handle };
};
const content = async (res: Response) => {
  const text = await res.text();
  return text.startsWith("data:")
    ? text
        .split("\n\n")
        .filter((e) => e.startsWith("data: {"))
        .map((e) => JSON.parse(e.slice(6)).choices[0].delta.content ?? "")
        .join("")
    : JSON.parse(text).choices[0].message.content;
};

test("a summary that ends as usual: sent once as it was asked, and its answer passed on as it came", async () => {
  const e = engine([streamed("stop", SUMMARY)]);
  const res = await summarize(request(true), "/v1/chat/completions", e.handle, 65_536);
  expect(e.sent).toEqual([{ model: "m", stream: true, messages }]);
  expect(await res.text()).toBe(await streamed("stop", SUMMARY).text());
});

test("one at the output limit is asked again, thinking least with twice the room; its answer is the summary", async () => {
  const e = engine([streamed("length", "I need to"), streamed("stop", SUMMARY)]);
  const res = await summarize(request(true), "/v1/chat/completions", e.handle, 65_536);
  expect(e.sent[1]).toMatchObject({
    stream: true,
    max_tokens: SUMMARY_RETRY_TOKENS,
    // Thinking off, never a level with it: a template can refuse enable_thinking false with an effort (Qwen4 raises).
    reasoning_effort: "none",
    think: false,
    chat_template_kwargs: { enable_thinking: false },
  });
  // Nothing of the first answer reaches the caller.
  expect(await content(res)).toBe(SUMMARY);
});

test("on oMLX the retry turns thinking off through the template only (it would hand the template an effort as it is)", async () => {
  const e = engine([streamed("length", "I need to"), streamed("stop", SUMMARY)]);
  await summarize(request(true), "/v1/chat/completions", e.handle, 65_536, (b) => leastThinking(b, "omlx"));
  expect(e.sent[1]).toMatchObject({ think: false, chat_template_kwargs: { enable_thinking: false } });
  expect(e.sent[1]).not.toHaveProperty("reasoning_effort");
});

test("twice at the limit: KrewBot's checkpoint, the latest turns within about a quarter of the context, and the chat goes on", async () => {
  const e = engine([streamed("length", ""), streamed("length", "")]);
  const text = await content(await summarize(request(true), "/v1/chat/completions", e.handle, 65_536));
  // OpenCode's summary headings, the turns as the important context.
  expect(text).toStartWith("## Objective\n");
  expect(text.slice(text.indexOf("## Important Context"))).toBe(
    [
      "## Important Context",
      TRIMMED_NOTE,
      "User: Remember CITRUS-7279.",
      "Assistant: OK\n[called memory_read({})]",
      "Tool result: nothing saved",
      `User: ${"x".repeat(400)}`,
    ].join("\n\n"),
  );
  // A small context: only the latest turns that fit, the newest cut to the room when it alone is too long.
  const small = await summarize(request(false), "/v1/chat/completions", engine([whole("length", ""), whole("length", "")]).handle, 100);
  expect(await content(small)).toEndWith(`${TRIMMED_NOTE}\n\n${"x".repeat(100)}`);
  // Chinese counts a token a character (four quarters), not four characters a token: the room holds a quarter as many.
  const chinese = (n: number) => "预算和时间表".repeat(n).slice(0, n);
  const cjk = new Request("http://x/v1/chat/completions", {
    method: "POST",
    headers: { "x-opencode-session": "s1" },
    body: JSON.stringify({
      model: "m",
      messages: [
        { role: "user", content: chinese(300) },
        { role: "user", content: "Please summarize." },
      ],
    }),
  });
  const kept = await content(await summarize(cjk, "/v1/chat/completions", engine([whole("length", ""), whole("length", "")]).handle, 400));
  expect(kept).toEndWith(`${TRIMMED_NOTE}\n\n${chinese(300).slice(-100)}`);
  expect(quarterTokens("ab预")).toBe(6);
  // The retry failing outright ends the same way.
  const failed = await summarize(
    request(false),
    "/v1/chat/completions",
    engine([whole("length", ""), new Response("no", { status: 500 })]).handle,
    65_536,
  );
  expect(await content(failed)).toContain(TRIMMED_NOTE);
});

test("an error from the first ask reaches the caller as it was", async () => {
  const e = engine([Response.json({ error: { message: "The model on this Mac stopped again." } }, { status: 400 })]);
  const res = await summarize(request(true), "/v1/chat/completions", e.handle, 65_536);
  expect(res.status).toBe(400);
  expect(e.sent).toHaveLength(1);
});

// Seen with a local model in long chats: its answer to the summary request was a reply to the conversation, or a tool
// call, and it took the older turns' place.
test("a reply to the conversation, a tool call or no text isn't a summary: asked again, then the checkpoint", async () => {
  const reply = "The reference is Q2038. I haven't changed the file.";
  const called = (stream: boolean) => {
    const call = { content: "I'm reading it now.", tool_calls: [{ index: 0, function: { name: "mail_read", arguments: "{}" } }] };
    if (!stream) return Response.json({ choices: [{ index: 0, finish_reason: "tool_calls", message: call }] });
    const events = [{ choices: [{ index: 0, delta: call }] }, { choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] }];
    return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n");
  };
  for (const stream of [true, false]) {
    const answer = (text: string) => (stream ? streamed("stop", text) : whole("stop", text));
    for (const bad of [() => answer(reply), () => called(stream), () => answer("")]) {
      const e = engine([bad(), answer(SUMMARY)]);
      expect(await content(await summarize(request(stream), "/v1/chat/completions", e.handle, 65_536))).toBe(SUMMARY);
      // The same start (the engine's cache holds), with a reminder at the end.
      expect(e.sent[1]!.messages.slice(0, -1)).toEqual(messages.slice(0, -1));
      expect(e.sent[1]!.messages.at(-1).content).toBe(`${messages.at(-1)!.content}\n\n${SUMMARY_RETRY_NOTE}`);

      const twice = engine([bad(), bad()]);
      const checkpoint = await content(await summarize(request(stream), "/v1/chat/completions", twice.handle, 65_536));
      expect(twice.sent).toHaveLength(2);
      expect(hasHeading(checkpoint)).toBe(true);
      expect(checkpoint).toContain(`${TRIMMED_NOTE}\n\nUser: Remember CITRUS-7279.`);
      expect(checkpoint).not.toContain("Q2038");
      expect(checkpoint).not.toContain("reading it now");
    }
  }
  // OpenCode's check, as it reads a line: a heading inside a line doesn't count.
  expect(hasHeading("Notes: ## Objective")).toBe(false);
  expect(hasHeading("text\n  ## Next Move  \nmore")).toBe(true);
});

test("stopped during the first ask: no second one", async () => {
  const stop = new AbortController();
  let asks = 0;
  const handle = async () => (asks++, stop.abort(), streamed("stop", "Not a summary."));
  await summarize(new Request(request(true), { signal: stop.signal }), "/v1/chat/completions", handle, 65_536);
  expect(asks).toBe(1);
});

test("the checkpoint leaves out the memory message, which every request gets anew", async () => {
  const memory = { role: "user", content: memoryText("- Likes tea") };
  const req = new Request("http://x/v1/chat/completions", {
    method: "POST",
    headers: { "x-opencode-session": "s1" },
    body: JSON.stringify({ model: "m", messages: [messages[0], memory, ...messages.slice(1)] }),
  });
  const e = engine([whole("stop", "No."), whole("stop", "No.")]);
  const text = await content(await summarize(req, "/v1/chat/completions", e.handle, 65_536));
  expect(text).toContain("CITRUS-7279");
  expect(text).not.toContain("Likes tea");
});

test("on oMLX the retry gets its longer answer, within the context; everything else keeps a reply's limit", async () => {
  const limits: unknown[] = [];
  let count = 100;
  const server = Bun.serve({
    port: 0,
    async fetch(req) {
      if (new URL(req.url).pathname === "/v1/tokenize") return Response.json({ count });
      limits.push(((await req.json()) as { max_tokens: number }).max_tokens);
      return limits.length === 1 ? streamed("length", "I need to") : streamed("stop", SUMMARY);
    },
  });
  try {
    const target = { url: `http://127.0.0.1:${server.port}`, key: "k", slots: 1, omlx: { id: "q", publicId: "m", context: 65_536 } };
    const gate = new LocalGate({
      ready: async () => target,
      current: () => target,
      crashed: async () => {},
      first: () => false,
      activity() {},
      slotsDir: mkdtempSync(join(tmpdir(), "lm-summary-")),
      used() {},
    });
    const handle = (req: Request, path: string) => gate.handle(req, path);
    const res = await summarize(request(true), "/v1/chat/completions", handle, 65_536);
    expect(await content(res)).toBe(SUMMARY);
    expect(limits).toEqual([8192, SUMMARY_RETRY_TOKENS]);
    const ask = async (max_tokens: number) => {
      const body = JSON.stringify({ messages, stream: true, max_tokens });
      const headers = { "x-opencode-session": "s1" };
      await (await handle(new Request("http://x/v1/chat/completions", { method: "POST", headers, body }), "/v1/chat/completions")).text();
      return limits.at(-1);
    };
    expect(await ask(32_000)).toBe(8192);
    count = 60_000;
    expect(await ask(SUMMARY_RETRY_TOKENS)).toBe(5536);
  } finally {
    await server.stop(true);
  }
});

test("one refused for an image in the chat: passed on as it came (the guard plugin sends it again with a note)", async () => {
  const withImage = [
    ...messages.slice(0, -1),
    { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AA" } }] },
    messages.at(-1),
  ];
  const refused = () => Response.json({ error: { message: "image input is not supported" } }, { status: 500 });
  const e = engine([refused()]);
  const req = new Request("http://x/v1/chat/completions", {
    method: "POST",
    headers: { "x-opencode-session": "s1" },
    body: JSON.stringify({ model: "m", stream: true, messages: withImage }),
  });
  const res = await summarize(req, "/v1/chat/completions", e.handle, 65_536);
  expect(e.sent).toHaveLength(1);
  expect(res.status).toBe(500);
  expect(await res.text()).toContain("image input is not supported");
});
