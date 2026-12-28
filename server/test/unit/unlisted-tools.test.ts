// A model on a small tool list (the stable context, or only the core listed) that calls one of KrewBot's tools by name
// when it isn't listed has the call run through run_tool, the same checks and cards as a direct call, instead of being
// told the tool isn't there. A name KrewBot doesn't have, a pass-only tool or an alpha that's off is left alone.
import { expect, test } from "bun:test";
import { z } from "zod";
import { defineTool, McpEndpoint } from "../../src/mcp/endpoint.ts";
import { ModelProxy } from "../../src/runtime/model-proxy.ts";

const has = (name: string) => ["mail_send", "mail_draft"].includes(name);
const offered = [
  { type: "function", function: { name: "krewbot_run_tool" } },
  { type: "function", function: { name: "krewbot_find_tools" } },
  { type: "function", function: { name: "krewbot_web_search" } },
];

const sse = (...chunks: unknown[]) =>
  chunks.map((c) => `data: ${typeof c === "string" ? c : JSON.stringify(c)}\n\n`).join("") + "data: [DONE]\n\n";
const delta = (call: Record<string, unknown>, finish: string | null = null) => ({
  id: "c1",
  object: "chat.completion.chunk",
  choices: [{ index: 0, delta: { tool_calls: [call] }, finish_reason: finish }],
});

/** A proxy on Run on this Mac whose model answers `answer`; what OpenCode gets back for a request offering `tools`. */
async function through(answer: Response, tools = offered): Promise<Response> {
  const settings = { model: { provider: "mac-local" }, setModelStatus: () => {} } as never;
  const proxy = new ModelProxy(
    settings,
    () => "http://x",
    undefined,
    async () => answer,
    undefined,
    undefined,
    undefined,
    (n) => has(n),
  );
  const req = new Request("http://x/model/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${proxy.dummyToken}`, "content-type": "application/json" },
    body: JSON.stringify({ model: "m", stream: true, tools, messages: [] }),
  });
  return proxy.handle(req, new URL(req.url));
}

/** The streamed tool calls, put together as OpenCode does: by index, name from the first delta, arguments appended. */
async function calls(res: Response): Promise<Array<{ name: string; args: string }>> {
  const text = await res.text();
  const out: Array<{ name: string; args: string }> = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
    for (const call of JSON.parse(line.slice(6)).choices?.[0]?.delta?.tool_calls ?? []) {
      out[call.index] ??= { name: "", args: "" };
      if (call.function?.name) out[call.index]!.name = call.function.name;
      out[call.index]!.args += call.function?.arguments ?? "";
    }
  }
  return out;
}

const stream = (...parts: string[]) =>
  new Response(
    new ReadableStream({
      start(c) {
        for (const p of parts) c.enqueue(new TextEncoder().encode(p));
        c.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );

test("an unlisted KrewBot tool called by name, streamed in pieces, becomes a run_tool call with its input", async () => {
  const body = sse(
    delta({ index: 0, id: "call_1", type: "function", function: { name: "krewbot_mail_send", arguments: "" } }),
    delta({ index: 0, function: { arguments: '{"to":["a@b.example"],' } }),
    delta({ index: 0, function: { arguments: '"body":"Hi"}' } }),
    { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  );
  // Split mid-event: the proxy reads whole events across reads.
  const res = await through(stream(body.slice(0, 77), body.slice(77, 200), body.slice(200)));
  const [call] = await calls(res);
  expect(call!.name).toBe("krewbot_run_tool");
  expect(JSON.parse(call!.args)).toEqual({ name: "mail_send", input: { to: ["a@b.example"], body: "Hi" } });
});

test("the last event carrying both arguments and finish_reason still closes the call after its arguments", async () => {
  const res = await through(
    stream(
      sse(
        delta({ index: 0, id: "call_1", type: "function", function: { name: "mail_draft", arguments: '{"to":' } }),
        delta({ index: 0, function: { arguments: '["a@b.example"]}' } }, "tool_calls"),
      ),
    ),
  );
  const [call] = await calls(res);
  expect(call!.name).toBe("krewbot_run_tool");
  expect(JSON.parse(call!.args)).toEqual({ name: "mail_draft", input: { to: ["a@b.example"] } });
});

test("a call with no arguments gets an empty input", async () => {
  const res = await through(stream(sse(delta({ index: 0, id: "x", type: "function", function: { name: "krewbot_mail_send" } }))));
  expect(JSON.parse((await calls(res))[0]!.args)).toEqual({ name: "mail_send", input: {} });
});

test("listed tools, names KrewBot doesn't have, and a list without run_tool pass untouched", async () => {
  const body = sse(
    delta({ index: 0, id: "a", type: "function", function: { name: "krewbot_web_search", arguments: '{"q":"x"}' } }),
    delta({ index: 1, id: "b", type: "function", function: { name: "krewbot_restart_server", arguments: "{}" } }),
  );
  expect(await (await through(stream(body))).text()).toBe(body);
  const send = sse(delta({ index: 0, id: "a", type: "function", function: { name: "krewbot_mail_send", arguments: "{}" } }));
  expect(await (await through(stream(send), [{ type: "function", function: { name: "krewbot_web_search" } }])).text()).toBe(send);
});

test("a whole (not streamed) answer is rerouted too", async () => {
  const whole = {
    choices: [
      {
        message: {
          tool_calls: [{ id: "a", type: "function", function: { name: "krewbot_mail_send", arguments: '{"to":["a@b.example"]}' } }],
        },
      },
    ],
  };
  const res = await through(Response.json(whole));
  const call = (await res.json()).choices[0].message.tool_calls[0].function;
  expect(call.name).toBe("krewbot_run_tool");
  expect(JSON.parse(call.arguments)).toEqual({ name: "mail_send", input: { to: ["a@b.example"] } });
});

test("find_tools and run_tool called without their prefix are renamed to the listed name, their arguments as sent", async () => {
  const body = sse(
    delta({ index: 0, id: "a", type: "function", function: { name: "find_tools", arguments: '{"query":' } }),
    delta({ index: 0, function: { arguments: '"send an email"}' } }),
    delta({
      index: 1,
      id: "b",
      type: "function",
      function: { name: "mcp__krewbot__run_tool", arguments: '{"name":"mail_send","input":{}}' },
    }),
    { id: "c1", choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] },
  );
  const [find, run] = await calls(await through(stream(body)));
  expect(find).toEqual({ name: "krewbot_find_tools", args: '{"query":"send an email"}' });
  expect(run).toEqual({ name: "krewbot_run_tool", args: '{"name":"mail_send","input":{}}' });
  const whole = {
    choices: [{ message: { tool_calls: [{ id: "a", type: "function", function: { name: "find_tools", arguments: '{"query":"x y"}' } }] } }],
  };
  const call = (await (await through(Response.json(whole))).json()).choices[0].message.tool_calls[0];
  expect(call).toEqual({ id: "a", type: "function", function: { name: "krewbot_find_tools", arguments: '{"query":"x y"}' } });
  // Not listed: left as sent.
  const alone = sse(delta({ index: 0, id: "a", type: "function", function: { name: "find_tools", arguments: "{}" } }));
  const runOnly = [{ type: "function", function: { name: "krewbot_run_tool" } }];
  expect(await (await through(stream(alone), runOnly)).text()).toBe(alone);
});

test("hasTool: our tools and connected apps', never a pass-only tool, an alpha that's off, or a made-up name", () => {
  let alpha = false;
  const tool = (name: string, extra = {}) =>
    defineTool({ name, title: name, description: name, input: { text: z.string() }, handler: () => ({ text: "ran" }), ...extra });
  const mcp = new McpEndpoint();
  mcp.register(tool("mail_send"), tool("ideas_only", { passOnly: true }), tool("friend_ask", { alpha: () => alpha }));
  mcp.addSource({
    list: () => [{ name: "slack__send_message", description: "Send", inputSchema: { type: "object" }, readOnly: false }],
    call: async () => ({ text: "ok" }),
  });
  expect(mcp.hasTool("mail_send")).toBe(true);
  expect(mcp.hasTool("slack__send_message")).toBe(true);
  expect(mcp.hasTool("ideas_only")).toBe(false);
  expect(mcp.hasTool("friend_ask")).toBe(false);
  alpha = true;
  expect(mcp.hasTool("friend_ask")).toBe(true);
  expect(mcp.hasTool("restart_server")).toBe(false);
});
