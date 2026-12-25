// A local model's reply that spends all its output on thinking (cut off at the limit, no text, no call) is asked once
// more, thinking least; OpenCode never sees the first one. Anything else arrives as it came.
import { expect, test } from "bun:test";
import { ModelProxy } from "../../src/runtime/model-proxy.ts";
import { UNREADABLE_ERROR } from "../../src/runtime/unreadable-calls.ts";
import { leastThinking } from "../../src/runtime/local/summary.ts";

const tools = [{ type: "function", function: { name: "grep" } }];
const USAGE = { prompt_tokens: 9000, completion_tokens: 8192, completion_tokens_details: { reasoning_tokens: 8192 } };
const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
  id: "c1",
  object: "chat.completion.chunk",
  choices: [{ index: 0, delta, finish_reason: finish }],
});
const MARKUP = '<invoke name="grep">\n<parameter=pattern>\nx\n</parameter>\n</invoke>';

/** A streamed answer: thinking, then text (or none), then how it ended, and its usage. */
function answer(o: { thinking?: string; text?: string; finish?: string; call?: boolean; hang?: boolean }): Response {
  const events: unknown[] = [chunk({ role: "assistant", content: "" })];
  for (const piece of (o.thinking ?? "").match(/.{1,9}/gs) ?? []) events.push(chunk({ reasoning_content: piece }));
  if (o.thinking) events.push(chunk({ content: "\n\n" }));
  for (const piece of (o.text ?? "").match(/.{1,7}/gs) ?? []) events.push(chunk({ content: piece }));
  if (o.call)
    events.push(chunk({ tool_calls: [{ index: 0, id: "call_1", type: "function", function: { name: "grep", arguments: "{}" } }] }));
  events.push(chunk({}, o.finish ?? "stop"), { id: "c1", object: "chat.completion.chunk", choices: [], usage: USAGE });
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
  return new Response(
    new ReadableStream({
      start(c) {
        // Split mid-event, as a socket does.
        for (let i = 0; i < body.length; i += 97) c.enqueue(new TextEncoder().encode(body.slice(i, i + 97)));
        if (!o.hang) c.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}
/** A whole (not streamed) answer. */
const whole = (content: string | null, finish: string, reasoning = "") =>
  Response.json({
    choices: [{ index: 0, message: { role: "assistant", content, reasoning_content: reasoning }, finish_reason: finish }],
    usage: USAGE,
  });
const CUT = { thinking: "Let me weigh every option at length. ".repeat(4), finish: "length" };

function proxy(answers: Array<Response | ((signal: AbortSignal) => Promise<Response>)>, o: { provider?: string; engine?: string } = {}) {
  const sent: Array<Record<string, unknown>> = [];
  const signals: AbortSignal[] = [];
  const counted: unknown[] = [];
  const alive: Array<string | undefined> = [];
  const settings = { model: { provider: o.provider ?? "mac-local" }, setModelStatus: () => {} } as never;
  const p = new ModelProxy(
    settings,
    () => "http://x",
    undefined,
    async (req) => {
      sent.push((await req.json()) as Record<string, unknown>);
      signals.push(req.signal);
      const next = answers.shift();
      if (!next) throw new Error("no more answers");
      return typeof next === "function" ? next(req.signal) : next;
    },
    (session) => alive.push(session),
    undefined,
    undefined,
    undefined,
    (_model, usage) => counted.push(usage),
    async (b) => (o.engine === "lamq" ? undefined : leastThinking(b, o.engine)),
  );
  const call = (body: Record<string, unknown> = {}, signal?: AbortSignal) => {
    const req = new Request("http://x/model/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${p.dummyToken}`, "content-type": "application/json", "x-opencode-session": "ses_1" },
      body: JSON.stringify({
        model: "m",
        stream: true,
        tools,
        messages: [{ role: "user", content: "Plan the week." }],
        chat_template_kwargs: { enable_thinking: true },
        ...body,
      }),
      signal,
    });
    return p.handle(req, new URL(req.url));
  };
  return { call, sent, signals, counted, alive };
}

/** What OpenCode reads from the stream: text, thinking, calls, how it ended, an error. */
async function read(res: Response) {
  let text = "";
  let thinking = "";
  let calls = 0;
  let error: string | undefined;
  const finishes: string[] = [];
  for (const line of (await res.text()).split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    const e = JSON.parse(line.slice(6));
    if (e.error) error = e.error.message;
    const c = e.choices?.[0];
    if (typeof c?.delta?.content === "string") text += c.delta.content;
    if (typeof c?.delta?.reasoning_content === "string") thinking += c.delta.reasoning_content;
    calls += c?.delta?.tool_calls?.length ?? 0;
    if (c?.finish_reason) finishes.push(c.finish_reason);
  }
  return { text, thinking, calls, error, finishes };
}

// Thinking off with no level (a template may refuse a level with thinking off: Qwen4's raises).
const LEAST = { reasoning_effort: "none", think: false, chat_template_kwargs: { enable_thinking: false } };

test("a reply that only thought until its limit is asked again at once, thinking least; OpenCode sees only the second", async () => {
  const m = proxy([answer(CUT), answer({ thinking: "Short.", text: "Monday: dentist." })]);
  const got = await read(await m.call());
  expect(got).toEqual({ text: "\n\nMonday: dentist.", thinking: "Short.", calls: 0, error: undefined, finishes: ["stop"] });
  // The first reply's thinking never reached OpenCode: it can't enter the history or a summary.
  expect(got.thinking).not.toContain("weigh every option");
  expect(m.sent).toHaveLength(2);
  expect(m.sent[0]).not.toHaveProperty("think");
  expect(m.sent[1]).toMatchObject(LEAST);
  expect(m.sent[1]!.messages).toEqual(m.sent[0]!.messages);
  // Its tokens were used: counted for the day.
  expect(m.counted).toEqual([USAGE]);
  // Held thinking still counts as a sign of life (the silence rule).
  expect(m.alive.length).toBeGreaterThan(0);
});

test("the call after the retry asks as before: only the retry thinks less", async () => {
  const m = proxy([answer(CUT), answer({ text: "Done." }), answer({ thinking: "Hm.", text: "Next." })]);
  await read(await m.call());
  await read(await m.call());
  expect(m.sent).toHaveLength(3);
  expect(m.sent[2]!.chat_template_kwargs).toEqual({ enable_thinking: true });
  expect(m.sent[2]).not.toHaveProperty("reasoning_effort");
});

test("a reply that thought and then wrote or called arrives as it came, thinking first", async () => {
  for (const reply of [
    { thinking: "Some thought.", text: "Partial ans", finish: "length" },
    { thinking: "Some thought.", text: "All done.", finish: "stop" },
    { thinking: "Some thought.", call: true, finish: "tool_calls" },
  ]) {
    const m = proxy([answer(reply)]);
    const got = await read(await m.call());
    expect(m.sent).toHaveLength(1);
    expect(got.thinking).toBe("Some thought.");
    expect(got.text).toBe(reply.text ? `\n\n${reply.text}` : "\n\n");
    expect(got.calls).toBe(reply.call ? 1 : 0);
    expect(got.finishes).toEqual([reply.finish]);
  }
});

test("thinking that ends at its own stop with no text is passed on, not asked again", async () => {
  const m = proxy([answer({ thinking: "Nothing to add.", finish: "stop" })]);
  const got = await read(await m.call());
  expect(m.sent).toHaveLength(1);
  expect(got.thinking).toBe("Nothing to add.");
  expect(got.finishes).toEqual(["stop"]);
});

test("cut off again: the second arrives as it came, no third request", async () => {
  const m = proxy([answer(CUT), answer({ thinking: "Still going on and on.", finish: "length" }), answer({ text: "never" })]);
  const got = await read(await m.call());
  expect(m.sent).toHaveLength(2);
  expect(got.thinking).toBe("Still going on and on.");
  expect(got.finishes).toEqual(["length"]);
  expect(got.error).toBeUndefined();
});

/** A provider reached over HTTP (a fake one here): the bodies it got. */
async function upstream(provider: string, replies: Response[]) {
  const bodies: Array<Record<string, unknown>> = [];
  const server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      bodies.push((await req.json()) as Record<string, unknown>);
      return replies.shift() ?? new Response("none", { status: 500 });
    },
  });
  const url = `http://127.0.0.1:${server.port}`;
  const settings = {
    model: { provider },
    file: { value: { localModel: { url } } },
    modelToken: async () => "key",
    modelServerKey: async () => "",
    setModelStatus: () => {},
  } as never;
  const p = new ModelProxy(settings, () => "http://x", provider === "model-server" ? undefined : url);
  const req = new Request("http://x/model/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${p.dummyToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "m", stream: true, tools, messages: [{ role: "user", content: "Plan the week." }] }),
  });
  const got = await read(await p.handle(req, new URL(req.url)));
  void server.stop(true);
  return { got, bodies };
}

test("lamq, which takes its thinking only at start: no retry (it would be the same request)", async () => {
  const lamq = proxy([answer(CUT), answer({ text: "never" })], { engine: "lamq" });
  const got = await read(await lamq.call());
  expect(lamq.sent).toHaveLength(1);
  expect(got.finishes).toEqual(["length"]);
  expect(got.thinking).toContain("weigh every option");
});

test("your model server's replies get the same retry; a cloud provider's don't", async () => {
  const server = await upstream("model-server", [answer(CUT), answer({ text: "Fine." })]);
  expect(server.got.text).toBe("Fine.");
  expect(server.bodies).toHaveLength(2);
  expect(server.bodies[1]).toMatchObject(LEAST);
  const cloud = await upstream("openrouter", [answer(CUT), answer({ text: "never" })]);
  expect(cloud.bodies).toHaveLength(1);
  expect(cloud.got.finishes).toEqual(["length"]);
});

test("Stop during the retry stops the second request too", async () => {
  const stop = new AbortController();
  const m = proxy([
    answer(CUT),
    async (signal) => {
      stop.abort();
      void signal;
      return answer({ thinking: "x", hang: true });
    },
  ]);
  const res = await m.call({}, stop.signal);
  await res.text().catch(() => "");
  expect(m.sent).toHaveLength(2);
  expect(m.signals[1]!.aborted).toBe(true);
  // The dropped reply never reached OpenCode: its tokens count here, once.
  expect(m.counted).toEqual([USAGE]);
});

test("one retry per reply: cut off, then unreadable markup, ends in the plain error", async () => {
  const m = proxy([answer(CUT), answer({ text: MARKUP }), answer({ text: "never" })]);
  const got = await read(await m.call());
  expect(m.sent).toHaveLength(2);
  expect(got.text).toBe("");
  expect(got.error).toBe(UNREADABLE_ERROR);
  // Neither reached OpenCode as a reply: both count for the day.
  expect(m.counted).toEqual([USAGE, USAGE]);
});

test("one retry per reply: unreadable markup, then cut off, arrives as it came", async () => {
  const m = proxy([answer({ text: MARKUP }), answer(CUT), answer({ text: "never" })]);
  const got = await read(await m.call());
  expect(m.sent).toHaveLength(2);
  expect(m.sent[1]).not.toHaveProperty("think");
  expect(got.finishes).toEqual(["length"]);
});

test("a retry the engine refuses (or that can't be sent): the first reply goes on as it came, counted once (by OpenCode)", async () => {
  const refused = () =>
    Response.json({ error: { code: 400, message: "the template refused", type: "invalid_request_error" } }, { status: 400 });
  for (const second of [refused(), undefined]) {
    const m = proxy(second ? [answer(CUT), second] : [answer(CUT)]);
    const got = await read(await m.call());
    expect(m.sent).toHaveLength(2);
    expect(got.thinking).toBe(CUT.thinking);
    expect(got.finishes).toEqual(["length"]);
    expect(got.error).toBeUndefined();
    expect(m.counted).toEqual([]);
  }
});

test("thinking off as each engine takes it: oMLX only through the template; the request's own effort never stays", async () => {
  const m = proxy([answer(CUT), answer({ text: "Fine." })], { engine: "omlx" });
  await read(
    await m.call({ reasoning_effort: "high", chat_template_kwargs: { enable_thinking: true, reasoning_effort: "high", keep: 1 } }),
  );
  expect(m.sent[1]).toMatchObject({ think: false, chat_template_kwargs: { enable_thinking: false, keep: 1 } });
  expect(m.sent[1]).not.toHaveProperty("reasoning_effort");
  expect(m.sent[1]!.chat_template_kwargs).not.toHaveProperty("reasoning_effort");
  const ds4 = proxy([answer(CUT), answer({ text: "Fine." })], { engine: "ds4" });
  await read(await ds4.call({ reasoning_effort: "high" }));
  expect(ds4.sent[1]).toMatchObject(LEAST);
});

test("a whole (not streamed) answer that only thought is asked again the same way", async () => {
  const m = proxy([whole(null, "length", "Long weighing."), whole("Done.", "stop")]);
  const res = await m.call({ stream: false });
  const got = (await res.json()) as { choices: Array<{ message: { content: string } }> };
  expect(got.choices[0]!.message.content).toBe("Done.");
  expect(m.sent[1]).toMatchObject({ ...LEAST, stream: false });
  expect(m.counted).toEqual([USAGE]);
  // Refused: the first answer, as it came.
  const r = proxy([whole(null, "length", "Long weighing."), Response.json({ error: { message: "no" } }, { status: 400 })]);
  const first = (await (await r.call({ stream: false })).json()) as { choices: Array<{ finish_reason: string }> };
  expect(first.choices[0]!.finish_reason).toBe("length");
  expect(r.counted).toEqual([]);
});

test("Stop while the model's check runs: the reply isn't asked again, and its tokens count once", async () => {
  for (const stream of [true, false]) {
    const stop = new AbortController();
    const settings = { model: { provider: "mac-local" }, setModelStatus: () => {} } as never;
    const sent: unknown[] = [];
    const counted: unknown[] = [];
    const p = new ModelProxy(
      settings,
      () => "http://x",
      undefined,
      async (req) => (sent.push(await req.json()), stream ? answer(CUT) : whole(null, "length", "Long weighing.")),
      undefined,
      undefined,
      undefined,
      undefined,
      (_m, u) => counted.push(u),
      // A check that never ends: only Stop ends the wait.
      () => (stop.abort(), new Promise(() => {})),
    );
    const req = new Request("http://x/model/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${p.dummyToken}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "m", stream, tools, messages: [{ role: "user", content: "Plan the week." }] }),
      signal: stop.signal,
    });
    await p
      .handle(req, new URL(req.url))
      .then((r) => r.text())
      .catch(() => "");
    expect(sent).toHaveLength(1);
    expect(counted).toEqual([USAGE]);
  }
});
