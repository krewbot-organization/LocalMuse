// A model that writes a tool call as text its engine can't read: the markup never reaches the chat and never runs.
// The three replies below have the exact shape of ones saved from a local model (a call in another model's XML, left
// as text; values replaced): two came with a readable call, one with nothing else. An answer that explains such markup,
// or quotes it in code, arrives unchanged.
import { afterEach, expect, test } from "bun:test";
import { ModelProxy } from "../../src/runtime/model-proxy.ts";
import {
  holdFrom,
  isUnreadableCall,
  missingTools,
  RETRY_NOTE,
  retryNote,
  SKIPPED_NOTE,
  UNREADABLE_ERROR,
  usageOf,
} from "../../src/runtime/unreadable-calls.ts";

const tools = ["grep", "krewbot_mac_messages_search", "krewbot_search_chats"].map((name) => ({ type: "function", function: { name } }));
const offered = new Set(tools.map((t) => t.function.name));

// The saved replies' text, as the engine sent it (values replaced).
const SAVED = [
  '<invoke name="krewbot_mac_messages_search">\n<parameter=contact>\nSam Lee\n</parameter>\n<parameter=query>\nplumber\n</parameter>\n<parameter=limit>\n50\n</parameter>\n</function>\n</tool_call>',
  '<invoke name="krewbot_search_chats">\n<parameter=query>\nSam plumber\n</parameter>\n<parameter=limit>\n50\n</parameter>\n</function>\n</tool_call>',
  '<invoke name="krewbot_mac_messages_search">\n<parameter=query>\nSam\n</parameter>\n<parameter=limit>\n50\n</parameter>\n</function>\n</tool_call>',
];
const USAGE = {
  prompt_tokens: 15761,
  completion_tokens: 99,
  prompt_tokens_details: { cached_tokens: 556 },
  completion_tokens_details: { reasoning_tokens: 0 },
};

const chunk = (delta: Record<string, unknown>, finish: string | null = null) => ({
  id: "c1",
  object: "chat.completion.chunk",
  choices: [{ index: 0, delta, finish_reason: finish }],
});
const usageChunk = { id: "c1", object: "chat.completion.chunk", choices: [], usage: USAGE };
/** A streamed answer: its text in pieces of `size`, then its calls, its finish and its usage. */
function answer(text: string, calls: Array<{ id: string; name: string; args: string }> = [], size = 7): Response {
  const events: unknown[] = [chunk({ role: "assistant", content: "" })];
  for (let i = 0; i < text.length; i += size) events.push(chunk({ content: text.slice(i, i + size) }));
  calls.forEach((c, index) =>
    events.push(chunk({ tool_calls: [{ index, id: c.id, type: "function", function: { name: c.name, arguments: c.args } }] })),
  );
  events.push(chunk({}, calls.length ? "tool_calls" : "stop"), usageChunk);
  const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n";
  // Split mid-event, as a socket does.
  const parts = [body.slice(0, 101), body.slice(101, 333), body.slice(333)];
  return new Response(
    new ReadableStream({
      start(c) {
        for (const p of parts) c.enqueue(new TextEncoder().encode(p));
        c.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}
const GREP = { id: "call_1", name: "grep", args: '{"pattern":"plumber","path":"/tmp/work"}' };

/** A proxy on Run on this Mac whose model gives `answers` in turn; the requests it got, and what it counted. */
function proxy(answers: Array<Response | ((signal: AbortSignal) => Promise<Response>)>) {
  const sent: Array<Record<string, unknown>> = [];
  const signals: AbortSignal[] = [];
  const counted: Array<Record<string, unknown>> = [];
  const settings = { model: { provider: "mac-local" }, setModelStatus: () => {} } as never;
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
    undefined,
    undefined,
    undefined,
    undefined,
    (_model, usage) => counted.push(usage),
  );
  const call = (body: Record<string, unknown>, session = "ses_1") => {
    const req = new Request("http://x/model/v1/chat/completions", {
      method: "POST",
      headers: { authorization: `Bearer ${p.dummyToken}`, "content-type": "application/json", "x-opencode-session": session },
      body: JSON.stringify({ model: "m", stream: true, tools, ...body }),
    });
    return p.handle(req, new URL(req.url));
  };
  return { call, sent, signals, counted };
}

/** What OpenCode puts together from the stream: the text, the calls, an error. */
async function read(res: Response) {
  let text = "";
  let error: string | undefined;
  const calls: Array<{ id?: string; name: string; args: string }> = [];
  for (const line of (await res.text()).split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    const e = JSON.parse(line.slice(6));
    if (e.error) error = e.error.message;
    const d = e.choices?.[0]?.delta ?? {};
    if (typeof d.content === "string") text += d.content;
    for (const c of d.tool_calls ?? []) {
      calls[c.index] ??= { name: "", args: "" };
      if (c.id) calls[c.index]!.id = c.id;
      if (c.function?.name) calls[c.index]!.name = c.function.name;
      calls[c.index]!.args += c.function?.arguments ?? "";
    }
  }
  return { text, calls, error };
}

const user = { role: "user", content: "Find what Sam said about the plumber." };

for (const [i, saved] of SAVED.slice(0, 2).entries())
  test(`saved reply ${i + 1}: a readable call and an unreadable one: the call runs, the markup never shows, its result says the other didn't run`, async () => {
    const m = proxy([answer(saved, [GREP]), answer("Nothing about a plumber."), answer("Still nothing.")]);
    const got = await read(await m.call({ messages: [user] }));
    expect(got.text).toBe("");
    expect(got.calls).toEqual([{ id: "call_1", name: "grep", args: GREP.args }]);
    expect(got.error).toBeUndefined();
    // No retry: one call to the model.
    expect(m.sent).toHaveLength(1);
    // OpenCode sends the call's result back (its history has no markup: it never got any).
    await read(
      await m.call({
        messages: [
          user,
          {
            role: "assistant",
            content: "",
            tool_calls: [{ id: "call_1", type: "function", function: { name: "grep", arguments: GREP.args } }],
          },
          { role: "tool", tool_call_id: "call_1", content: "No matches found" },
        ],
      }),
    );
    const last = (m.sent[1]!.messages as Array<{ content: string }>).at(-1)!;
    expect(last.content).toBe(`No matches found\n\n${SKIPPED_NOTE}`);
    expect(JSON.stringify(m.sent[1])).not.toContain("<invoke");
    // The note stays on that result in the chat's later requests (its history doesn't change under the model).
    await read(await m.call({ messages: [{ role: "tool", tool_call_id: "call_1", content: "No matches found" }] }));
    expect((m.sent[2]!.messages as Array<{ content: string }>)[0]!.content).toBe(`No matches found\n\n${SKIPPED_NOTE}`);
  });

test("saved reply 3: only an unreadable call: asked once more with a note, never with the markup; the second answer goes on", async () => {
  const m = proxy([answer(SAVED[2]!), answer("", [GREP])]);
  const got = await read(await m.call({ messages: [user] }));
  expect(got.text).toBe("");
  expect(got.calls).toEqual([{ id: "call_1", name: "grep", args: GREP.args }]);
  expect(m.sent).toHaveLength(2);
  const notes = m.sent[1]!.messages as Array<{ role: string; content: string }>;
  expect(notes).toHaveLength(1);
  expect(notes[0]!.content).toBe(`${user.content}\n\n${RETRY_NOTE}`);
  expect(JSON.stringify(m.sent[1])).not.toContain("<invoke");
  // The dropped answer's tokens count for the day.
  expect(m.counted).toEqual([USAGE]);
});

test("two unreadable answers in a row end in a plain error, without markup", async () => {
  const m = proxy([answer(SAVED[2]!), answer(SAVED[0]!)]);
  const got = await read(await m.call({ messages: [user] }));
  expect(got.text).toBe("");
  expect(got.calls).toEqual([]);
  expect(got.error).toBe(UNREADABLE_ERROR);
  expect(m.sent).toHaveLength(2);
  expect(m.counted).toHaveLength(2);
});

test("text before the markup is shown; the markup isn't", async () => {
  const m = proxy([answer(`Let me look.\n\n${SAVED[1]}`, [GREP])]);
  const got = await read(await m.call({ messages: [user] }));
  expect(got.text).toBe("Let me look.\n\n");
  expect(got.calls).toHaveLength(1);
});

const EXPLAINED = `Your model writes calls like <function=grep>\n<parameter=pattern>\nplumber\n</parameter>\n</function> and the engine reads them as calls. That's all.`;
const QUOTED = "Here's the format:\n\n```xml\n" + SAVED[0] + "\n```";
const INLINE = "The model wrote `<function=grep></function>` as text.";
for (const [name, text] of [
  ["explained in prose, outside code", EXPLAINED],
  ["quoted in a code block, at the end", QUOTED],
  ["inline code", INLINE],
  [
    "after text, naming a made-up tool that isn't KrewBot's",
    `A call looks like this: ${SAVED[0]!.replace("krewbot_mac_messages_search", "mail_send")}`,
  ],
  ["cut off (no closing tag)", '<invoke name="grep">\n<parameter=pattern>\nplumber'],
  ["other markup", "Use <b>bold</b> and <function>x</function> sparingly."],
  ["quoted in a ~~~ block", "Like this:\n~~~\n" + SAVED[1] + "\n~~~"],
  ["mentioned as a tag in prose", "Qwen wraps each call in a <tool_call> tag, and <function=grep> names the tool."],
] as const)
  test(`an answer with call-like markup ${name} arrives unchanged, asked once`, async () => {
    for (const size of [1, 7, 1000]) {
      const m = proxy([answer(text, [], size)]);
      const got = await read(await m.call({ messages: [user] }));
      expect(got.text).toBe(text);
      expect(got.error).toBeUndefined();
      expect(m.sent).toHaveLength(1);
    }
  });

// A reply of this shape came from a local model in a replay: the whole reply was call markup for a tool that request
// doesn't offer (values replaced).
const MADE_UP = '<invoke name="krewbot_browser_search">\n<parameter=query>\nSam plumber\n</parameter>\n</function>\n</tool_call>\n';

test("a whole reply of call markup for a tool that isn't offered: held back, asked again saying the tool doesn't exist", async () => {
  for (const size of [1, 7, 1000]) {
    const m = proxy([answer(MADE_UP, [], size), answer("", [GREP])]);
    const got = await read(await m.call({ messages: [user] }));
    expect(got.text).toBe("");
    expect(got.calls).toEqual([{ id: "call_1", name: "grep", args: GREP.args }]);
    expect(m.sent).toHaveLength(2);
    const note = (m.sent[1]!.messages as Array<{ content: string }>)[0]!.content;
    expect(note).toBe(`${user.content}\n\n${retryNote(["krewbot_browser_search"])}`);
    expect(note).toContain(`There's no tool named "krewbot_browser_search"`);
    expect(JSON.stringify(m.sent[1])).not.toContain("<invoke");
  }
});

test("a whole reply of call markup counts whatever the name; after text, only a KrewBot-style name does", async () => {
  const other = SAVED[0]!.replace("krewbot_mac_messages_search", "mail_send");
  // Nothing but markup: unreadable, any name.
  for (const size of [1, 7, 1000]) {
    const m = proxy([answer(`\n${other}`, [], size), answer("Nothing about a plumber.")]);
    const got = await read(await m.call({ messages: [user] }));
    // Whitespace before the markup may go out as it came; nothing else of the first reply does.
    expect(got.text.trim()).toBe("Nothing about a plumber.");
    expect(got.text).not.toContain("<");
    expect(m.sent).toHaveLength(2);
    expect((m.sent[1]!.messages as Array<{ content: string }>)[0]!.content).toContain(`There's no tool named "mail_send"`);
  }
  // After text: a made-up name in KrewBot's form is held back; the text before it is shown.
  for (const size of [1, 7, 1000]) {
    const m = proxy([answer(`Let me look.\n\n${MADE_UP}`, [], size), answer("", [GREP])]);
    const got = await read(await m.call({ messages: [user] }));
    expect(got.text).toBe("Let me look.\n\n");
    expect(got.calls).toHaveLength(1);
    expect(m.sent).toHaveLength(2);
    expect((m.sent[1]!.messages as Array<{ content: string }>)[0]!.content).toContain(`There's no tool named "krewbot_browser_search"`);
  }
  // A whole (not streamed) answer gets the same note.
  const whole = Response.json({ choices: [{ index: 0, message: { role: "assistant", content: MADE_UP }, finish_reason: "stop" }] });
  const w = proxy([
    whole,
    Response.json({ choices: [{ index: 0, message: { role: "assistant", content: "Done." }, finish_reason: "stop" }] }),
  ]);
  await (await w.call({ stream: false, messages: [user] })).json();
  expect((w.sent[1]!.messages as Array<{ content: string }>)[0]!.content).toContain(`There's no tool named "krewbot_browser_search"`);
  // An offered tool's note stays as it was.
  expect(retryNote([])).toBe(RETRY_NOTE);
  expect(isUnreadableCall(other, offered)).toBe(false);
  expect(isUnreadableCall(other, offered, true)).toBe(true);
  expect(isUnreadableCall(MADE_UP, offered)).toBe(true);
});

test("several markup blocks for tools that aren't offered, streamed in small pieces: none of it shows", async () => {
  const block = (n: string) => `<invoke name="${n}">\n<parameter name="q">x</parameter>\n</invoke>\n`;
  for (const text of [`<function_calls>\n${block("lookup")}${block("fetch_page")}</function_calls>`, block("lookup") + block("fetch_page")])
    for (const size of [1, 3, 7]) {
      const m = proxy([answer(text, [], size), answer("", [GREP])]);
      const got = await read(await m.call({ messages: [user] }));
      expect(got.text).not.toContain("<");
      expect(got.calls).toHaveLength(1);
      expect(m.sent).toHaveLength(2);
      expect((m.sent[1]!.messages as Array<{ content: string }>)[0]!.content).toContain(`There's no tool named "lookup", "fetch_page"`);
    }
});

test("the retry's note names each missing tool once, and none it can't spell", () => {
  expect(retryNote(missingTools('<invoke name="a b">\n</invoke><invoke name="ab">\n</invoke>', offered))).toContain(`named "ab":`);
  expect(retryNote(missingTools('<invoke name="搜索">\n</invoke>', offered))).toBe(RETRY_NOTE);
});

test("a request that offers no tools is passed through untouched", async () => {
  const m = proxy([answer(SAVED[2]!)]);
  const req = { messages: [user], tools: undefined };
  const got = await read(await m.call(req));
  expect(got.text).toBe(SAVED[2]!);
  expect(m.sent).toHaveLength(1);
});

test("Stop while asking again: the second call is cancelled and nothing more is asked", async () => {
  let cancelled = false;
  let release!: () => void;
  const waiting = new Promise<void>((r) => (release = r));
  const m = proxy([
    answer(SAVED[2]!),
    async (signal) => {
      release();
      await new Promise((r) => signal.addEventListener("abort", r, { once: true }));
      return new Response(
        new ReadableStream({
          pull: () => new Promise(() => {}),
          cancel: () => {
            cancelled = true;
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    },
  ]);
  const res = await m.call({ messages: [user] });
  const reader = res.body!.getReader();
  const reading = reader.read();
  await waiting;
  await reader.cancel("stopped");
  await reading.catch(() => {});
  await Bun.sleep(10);
  expect(m.signals[1]!.aborted).toBe(true);
  expect(cancelled).toBe(true);
  expect(m.sent).toHaveLength(2);
});

test("a whole (not streamed) answer: retried once, then a plain error", async () => {
  const whole = (content: string) =>
    Response.json({ choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: USAGE });
  const m = proxy([whole(SAVED[2]!), whole("Done.")]);
  const ok = (await (await m.call({ stream: false, messages: [user] })).json()) as { choices: Array<{ message: { content: string } }> };
  expect(ok.choices[0]!.message.content).toBe("Done.");
  const twice = proxy([whole(SAVED[2]!), whole(SAVED[0]!)]);
  const res = await twice.call({ stream: false, messages: [user] });
  expect(res.status).toBe(502);
  expect(((await res.json()) as { error: { message: string } }).error.message).toBe(UNREADABLE_ERROR);
});

let server: ReturnType<typeof Bun.serve> | undefined;
afterEach(() => server?.stop(true));

test("a hosted provider's answer gets the same: asked again through the same provider", async () => {
  const bodies: Array<Record<string, unknown>> = [];
  const replies = [answer(SAVED[2]!), answer("Found it.")];
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      bodies.push((await req.json()) as Record<string, unknown>);
      return replies.shift()!;
    },
  });
  const settings = { model: { provider: "openrouter" }, modelToken: async () => "key", setModelStatus: () => {} } as never;
  const p = new ModelProxy(settings, () => "http://x", `http://127.0.0.1:${server.port}`);
  const req = new Request("http://x/model/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${p.dummyToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "m", stream: true, tools, messages: [user] }),
  });
  const got = await read(await p.handle(req, new URL(req.url)));
  expect(got.text).toBe("Found it.");
  expect(bodies).toHaveLength(2);
  expect(JSON.stringify(bodies[1])).toContain(RETRY_NOTE);
});

test("holding back: only from a real opening tag; a lone '<' or a tag that isn't a call is shown at once", () => {
  expect(holdFrom("a < b", 0, offered)).toBe(5);
  expect(holdFrom("see <inv", 0, offered)).toBe(4);
  expect(holdFrom("see <b>", 0, offered)).toBe(7);
  expect(holdFrom('x <invoke name="grep">\n', 0, offered)).toBe(2);
  expect(isUnreadableCall(SAVED[0]!, offered)).toBe(true);
  expect(isUnreadableCall(`${SAVED[0]} and more`, offered)).toBe(false);
  expect(isUnreadableCall('<tool_call>\n{"name": "grep", "arguments": {"pattern": "x"}}\n</tool_call>', offered)).toBe(true);
  expect(isUnreadableCall("<tool_call>\n<function=grep>\n<parameter=pattern>\nx\n</parameter>\n</function>\n</tool_call>", offered)).toBe(
    true,
  );
});

test("a dropped answer's usage is counted as OpenCode counts a call's", () => {
  expect(
    usageOf({
      prompt_tokens: 100,
      completion_tokens: 30,
      prompt_tokens_details: { cached_tokens: 60 },
      completion_tokens_details: { reasoning_tokens: 10 },
    }),
  ).toEqual({
    input: 40,
    output: 20,
    reasoning: 10,
    cache_read_input_tokens: 60,
  });
});

test("another chat's result with the same call id gets no note", async () => {
  const m = proxy([answer(SAVED[0]!, [GREP]), answer("ok")]);
  await read(await m.call({ messages: [user] }, "ses_1"));
  await read(await m.call({ messages: [{ role: "tool", tool_call_id: "call_1", content: "No matches found" }] }, "ses_2"));
  expect((m.sent[1]!.messages as Array<{ content: string }>)[0]!.content).toBe("No matches found");
});

test("a readable call without an id still counts: no retry, the markup dropped", async () => {
  const m = proxy([answer(SAVED[1]!, [{ id: "", name: "grep", args: "{}" }])]);
  const got = await read(await m.call({ messages: [user] }));
  expect(got.text).toBe("");
  expect(got.calls.map((c) => c.name)).toEqual(["grep"]);
  expect(m.sent).toHaveLength(1);
});

test("a tool named with or without KrewBot's prefix counts, either way round", () => {
  const prefixed = new Set(["krewbot_mac_messages_search"]);
  const bare = new Set(["mac_messages_search"]);
  const call = (name: string) => `<invoke name="${name}">\n<parameter=query>\nx\n</parameter>\n</function>\n</tool_call>`;
  for (const set of [prefixed, bare])
    for (const name of ["krewbot_mac_messages_search", "mac_messages_search", "mcp__krewbot__mac_messages_search"])
      expect(isUnreadableCall(call(name), set)).toBe(true);
  expect(isUnreadableCall(call("mail_send"), prefixed)).toBe(false);
});

test("prose that mentions a tag streams on at once instead of waiting for the end", () => {
  const text = "Qwen wraps each call in a <tool_call> tag. And more";
  expect(holdFrom(text, 0, offered)).toBe(text.length);
  expect(holdFrom("Try <function=mail_send> here", 0, offered)).toBe(29);
  for (const prose of ["Qwen writes <function=grep> then the params. More text.", 'Use <invoke name="grep"> to run it.'])
    expect(holdFrom(prose, 0, offered)).toBe(prose.length);
  expect(holdFrom('<invoke name="grep">\n<param', 0, offered)).toBe(0);
  expect(holdFrom("<tool_call>\n<func", 0, offered)).toBe(0);
  expect(holdFrom('<tool_call>\n{"name": "gr', 0, offered)).toBe(0);
});

test("asking again fails outright: the plain error, not a broken stream", async () => {
  const m = proxy([answer(SAVED[2]!), async () => Promise.reject(new Error("socket closed"))]);
  const got = await read(await m.call({ messages: [user] }));
  expect(got.error).toBe(UNREADABLE_ERROR);
});

test("Stop while a hosted provider is asked again ends that call too", async () => {
  let aborted = false;
  let asked!: () => void;
  const second = new Promise<void>((r) => (asked = r));
  let n = 0;
  server = Bun.serve({
    port: 0,
    fetch: async (req) => {
      if (n++ === 0) return answer(SAVED[2]!);
      asked();
      await new Promise((r) => req.signal.addEventListener("abort", r, { once: true }));
      aborted = true;
      return new Response("");
    },
  });
  const settings = { model: { provider: "openrouter" }, modelToken: async () => "key", setModelStatus: () => {} } as never;
  const p = new ModelProxy(settings, () => "http://x", `http://127.0.0.1:${server.port}`);
  const stop = new AbortController();
  const req = new Request("http://x/model/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${p.dummyToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "m", stream: true, tools, messages: [user] }),
    signal: stop.signal,
  });
  const res = await p.handle(req, new URL(req.url));
  const reader = res.body!.getReader();
  const reading = reader.read();
  await second;
  stop.abort();
  await reader.cancel("stopped");
  await reading.catch(() => {});
  for (let i = 0; i < 50 && !aborted; i++) await Bun.sleep(10);
  expect(aborted).toBe(true);
});
