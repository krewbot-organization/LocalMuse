#!/usr/bin/env bun
// A stand-in for llama.cpp's llama-server in tests, with the parts KrewBot uses, shaped as the real one (b13024)
// answers: --port, the key from LLAMA_API_KEY, /health, streamed /v1/chat/completions with prompt_progress chunks
// (return_progress), and /slots/<id>?action=save|restore into --slot-save-path; for reading a start ahead, /props,
// /apply-template (a made-up template: each message in role tags, the tools after the system messages), /tokenize (one
// token per character; with real-tokens, as a chat call counts) and /completion (logged). It logs each request it gets to
// fake-llama.jsonl next to the model file. A message containing "crash-now" makes it exit, as running out of memory does ("crash-once": the first time); "slow-reply" takes 1.5 s; a read ahead
// with "slow-read" takes 1.5 s unless stopped; a restore takes 50 ms. A "real-tokens" file next to the model: a chat
// call counts its tokens closer to a real tokenizer than characters / 4 (countTokens), reports them as its usage, and is
// refused as llama-server refuses it when they don't fit its context (-c); a summary writes SUMMARY_TOKENS, and stops
// at the context's end ("length") when the prompt leaves less.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

const arg = (name: string) => process.argv[process.argv.indexOf(name) + 1]!;
const port = Number(arg("--port"));
const slotsDir = arg("--slot-save-path");
const model = arg("-m");
const key = process.env.LLAMA_API_KEY;
const logFile = join(dirname(model), "fake-llama.jsonl");
const log = (entry: unknown) => appendFileSync(logFile, JSON.stringify(entry) + "\n");
/** What a summary takes to write, with real-tokens. */
const SUMMARY_TOKENS = 2000;
/** Letters 4 to a token, digits, punctuation and spaces 2 (code, tables), any other character (Chinese) 1 each. */
const countTokens = (text: string) => {
  let n = 0;
  for (const c of text) n += /[A-Za-z]/.test(c) ? 0.25 : c.codePointAt(0)! < 128 ? 0.5 : 1;
  return Math.ceil(n);
};
log({ started: process.argv.slice(2), ...(process.env.DS4_LOCK_FILE ? { lock: process.env.DS4_LOCK_FILE } : {}) });

let slotTasks = Promise.resolve();
const enc = new TextEncoder();
const chunk = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 1, model };

Bun.serve({
  hostname: "127.0.0.1",
  port,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/health") return Response.json({ status: "ok" });
    // Started as ds4-server (no key): it lists its model once loaded, which is its readiness check.
    if (url.pathname === "/v1/models" && !key) return Response.json({ object: "list", data: [{ id: model }] });
    if (req.headers.get("authorization") !== `Bearer ${key}`)
      return Response.json({ error: { code: 401, message: "Invalid API Key", type: "authentication_error" } }, { status: 401 });
    // Its build: a "build" file next to the model if there is one (an app update brings another llama-server).
    if (url.pathname === "/props") {
      const build = join(dirname(model), "build");
      const info = existsSync(build) ? readFileSync(build, "utf8") : "b13024-fake";
      // "props-fail": it doesn't say.
      if (info === "props-fail") return Response.json({ error: { code: 500, message: "props" } }, { status: 500 });
      return Response.json({ build_info: info });
    }
    if (url.pathname === "/apply-template") {
      const { messages, tools, ...rest } = (await req.json()) as {
        messages: Array<{ role: string; content: unknown }>;
        tools?: unknown;
        reasoning_effort?: unknown;
        chat_template_kwargs?: { enable_thinking?: unknown };
      };
      // Its template has an off switch: thinking off closes the reasoning in the prompt.
      const off = rest.chat_template_kwargs?.enable_thinking === false || rest.reasoning_effort === "none";
      const tag = (m: { role: string; content: unknown }) =>
        `<${m.role}>${typeof m.content === "string" ? m.content : JSON.stringify(m.content)}</${m.role}>`;
      // With real-tokens, the text a chat call counts (countTokens), so /tokenize gives what the call would.
      if (existsSync(join(dirname(model), "real-tokens")))
        return Response.json({ prompt: JSON.stringify(messages) + JSON.stringify(tools ?? []) + (off ? "<think></think>" : "") });
      const system = messages.filter((m) => m.role === "system");
      const turns = messages.filter((m) => m.role !== "system");
      return Response.json({
        prompt: [
          ...system.map(tag),
          `<tools>${JSON.stringify(tools ?? [])}</tools>`,
          ...turns.map(tag),
          ...(off ? ["<think></think>"] : []),
        ].join(""),
      });
    }
    if (url.pathname === "/tokenize") {
      const { content } = (await req.json()) as { content: string };
      if (!existsSync(join(dirname(model), "real-tokens"))) return Response.json({ tokens: [...content].map((c) => c.codePointAt(0)) });
      // With real-tokens, as countTokens counts: a token ends once its characters weigh one (the rest carried on).
      const tokens: number[] = [];
      let id = 0;
      let weight = 0;
      for (const c of content) {
        id = (id * 31 + c.codePointAt(0)!) % 1_000_003;
        weight += /[A-Za-z]/.test(c) ? 0.25 : c.codePointAt(0)! < 128 ? 0.5 : 1;
        if (weight < 1) continue;
        tokens.push(id);
        id = 0;
        weight -= 1;
      }
      if (weight > 0) tokens.push(id);
      return Response.json({ tokens });
    }
    if (url.pathname === "/completion") {
      const { prompt, n_predict, id_slot } = (await req.json()) as { prompt: number[]; n_predict: number; id_slot: number };
      const text = String.fromCodePoint(...prompt);
      log({ completion: { text, n_predict, id_slot } });
      // "slow-read": a long prompt read ahead (1.5 s); its caller going away stops it, as llama-server does.
      if (text.includes("slow-read")) {
        const stopped = await new Promise<boolean>((done) => {
          const t = setTimeout(() => done(false), 1500);
          req.signal.addEventListener("abort", () => (clearTimeout(t), done(true)));
        });
        log({ completionDone: { id_slot, stopped } });
      }
      return Response.json({ content: "", tokens_evaluated: prompt.length });
    }
    const slot = url.pathname.match(/^\/slots\/(\d+)$/);
    if (slot && req.method === "POST") {
      const { filename } = (await req.json()) as { filename: string };
      const action = url.searchParams.get("action");
      log({ slot: Number(slot[1]), action, filename });
      const file = join(slotsDir, filename);
      // llama-server runs slot tasks one at a time: a restore opens its file when its turn comes; each takes 50 ms.
      const turn = slotTasks;
      let finished = () => {};
      slotTasks = new Promise<void>((r) => (finished = r));
      await turn;
      const missing = action === "restore" && !existsSync(file);
      if (action === "save") writeFileSync(file, "kv");
      await Bun.sleep(50);
      finished();
      if (missing) {
        log({ slot: Number(slot[1]), action, filename, failed: true });
        return Response.json({ error: { code: 400, message: "failed to restore" } }, { status: 400 });
      }
      return Response.json({ id_slot: Number(slot[1]), filename });
    }
    if (url.pathname === "/v1/chat/completions") {
      const body = (await req.json()) as { messages: Array<{ role: string; content: unknown }>; stream?: boolean };
      log({ body: { ...body, session: req.headers.get("x-opencode-session") } });
      const last = JSON.stringify(body.messages.at(-1)?.content ?? "");
      const real = existsSync(join(dirname(model), "real-tokens"));
      const promptTokens = real
        ? countTokens(JSON.stringify(body.messages) + JSON.stringify((body as { tools?: unknown }).tools ?? []))
        : 100;
      if (real) log({ promptTokens });
      const asksSummary = last.includes("structured summary") || last.includes("summary template");
      const full = real && asksSummary && promptTokens + SUMMARY_TOKENS > Number(arg("-c"));
      if (full) log({ full: { promptTokens, room: Number(arg("-c")) - promptTokens } });
      // A "summary-retry-exceeds" file next to the model: a summary's retry (its longer output limit) is refused as too
      // long for the context, as llama-server refused one a dense chat sent a few tokens over its window. 16,384:
      // summary.ts SUMMARY_RETRY_TOKENS (this script runs on its own, so the number is written out).
      const retryRefused =
        asksSummary && (body as { max_tokens?: number }).max_tokens === 16_384 && existsSync(join(dirname(model), "summary-retry-exceeds"));
      if (retryRefused || (real && promptTokens > Number(arg("-c")))) {
        log({ exceeded: { promptTokens, ctx: Number(arg("-c")) } });
        const message = "the request exceeds the available context size, try increasing it";
        const error = { code: 400, message, type: "exceed_context_size_error", n_prompt_tokens: promptTokens, n_ctx: Number(arg("-c")) };
        return Response.json({ error }, { status: 400 });
      }
      if (last.includes("crash-now")) process.exit(1);
      // "crash-once": the first such call only (the marker is kept next to the model).
      if (last.includes("crash-once") && !existsSync(join(dirname(model), "crashed-once"))) {
        writeFileSync(join(dirname(model), "crashed-once"), "");
        process.exit(1);
      }
      // A "bad-summary" file next to the model: summaries fail (KrewBot replaces an answer that isn't a
      // summary, so a failing one is an error).
      if ((last.includes("structured summary") || last.includes("summary template")) && existsSync(join(dirname(model), "bad-summary")))
        return Response.json({ error: { code: 400, message: "The summary failed.", type: "invalid_request_error" } }, { status: 400 });
      // "gpu-fail": its GPU failed (out of memory), as llama-server says it: inside a 200 stream.
      if (last.includes("gpu-fail"))
        return new Response('data: {"error":{"code":500,"message":"Compute error.","type":"server_error"}}\n\n', {
          headers: { "content-type": "text/event-stream" },
        });
      // "says-compute-error": a reply that quotes the words (no failure).
      // "paste-skill": a reply with a loaded skill pasted into it, as gpt-oss 20B did.
      // OpenCode's compaction asks for its summary template, and checks the headings.
      const summary = [
        "## Objective",
        "## Requirements",
        "## Decisions",
        "## Work State",
        "### Completed",
        "### Active",
        "### Blocked",
        "## Next Move",
        "## Relevant Files",
        "## Important Context",
      ]
        .map((h) => `${h}\n- (none)`)
        .join("\n\n");
      // A "plain-summary" file next to the model: an answer to the conversation, not a summary (no headings).
      const text =
        last.includes("structured summary") || last.includes("summary template")
          ? existsSync(join(dirname(model), "plain-summary"))
            ? "Elena asked about the cover letter; the code is CITRUS-7279."
            : summary
          : last.includes("says-compute-error")
            ? 'The server said "message":"Compute error." there.'
            : last.includes("paste-skill")
              ? 'Hello.\n\n<skill_content name="krewbot-setup">\n(setup instructions)\n</skill_content>\n\nWant me to watch your mail?'
              : "Hello from the Mac.";
      // A "summary-overflow" file next to the model: a summary reasons until the output limit and never writes one.
      // "think-overflow": a reply that thinks until the output limit, unless the call turns thinking off.
      const overflow =
        (asksSummary && existsSync(join(dirname(model), "summary-overflow"))) ||
        full ||
        (last.includes("think-overflow") &&
          (body as { chat_template_kwargs?: { enable_thinking?: unknown } }).chat_template_kwargs?.enable_thinking !== false);
      if (!body.stream)
        return Response.json({
          ...base,
          object: "chat.completion",
          choices: [
            overflow
              ? { index: 0, finish_reason: "length", message: { role: "assistant", content: "", reasoning_content: "I need to think" } }
              : { index: 0, finish_reason: "stop", message: { role: "assistant", content: text } },
          ],
        });
      return new Response(
        new ReadableStream({
          async start(c) {
            c.enqueue(
              chunk({
                ...base,
                choices: [{ index: 0, finish_reason: null, delta: { role: "assistant", content: null } }],
                prompt_progress: { total: 100, cache: 0, processed: 50, time_ms: 5 },
              }),
            );
            await Bun.sleep(last.includes("slow-reply") ? 1500 : 20);
            c.enqueue(
              chunk({
                ...base,
                choices: [
                  { index: 0, finish_reason: null, delta: overflow ? { reasoning_content: "I need to think" } : { content: text } },
                ],
              }),
            );
            c.enqueue(chunk({ ...base, choices: [{ index: 0, finish_reason: overflow ? "length" : "stop", delta: {} }] }));
            c.enqueue(
              chunk({ ...base, choices: [], usage: { prompt_tokens: promptTokens, completion_tokens: 5, total_tokens: promptTokens + 5 } }),
            );
            c.enqueue(enc.encode("data: [DONE]\n\n"));
            c.close();
          },
        }),
        { headers: { "content-type": "text/event-stream" } },
      );
    }
    return new Response("not found", { status: 404 });
  },
});
