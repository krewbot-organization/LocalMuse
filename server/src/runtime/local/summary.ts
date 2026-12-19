// A conversation summary on a model on this Mac (OpenCode's compaction). One that ends at the output limit fails the
// compaction, and the chat's next message tries again the same way: the chat stays stuck. So a summary that ends
// there is asked once more, thinking least and with twice the room; if that one ends there too, KrewBot writes the
// checkpoint itself from the latest turns, and the chat goes on without the older ones. A summary that ends as usual
// but without the template's headings fails the compaction too (OpenCode asks once more, then gives up, and the chat's
// reply is empty): KrewBot puts it under one, or, with no text at all, writes the checkpoint. The person sees
// none of it.
import { logger } from "../../core/log.ts";

const log = logger("local-model");

/** The retry's output limit: twice a reply's. */
export const SUMMARY_RETRY_TOKENS = 16_384;

/** What KrewBot's own checkpoint says: the model couldn't summarize, so older turns are left out. */
export const TRIMMED_NOTE =
  "Older parts of this conversation were too long to summarize and were left out. Its most recent turns follow, verbatim:";

/** OpenCode's summary headings (it checks a summary has at least one), with the kept turns as the important context. */
const TEMPLATE = [
  "## Objective\n- Continue the conversation from its most recent turns below.",
  "## Requirements\n- (none)",
  "## Decisions\n- (none)",
  "## Work State",
  "### Completed\n- (none)",
  "### Active\n- (none)",
  "### Blocked\n- (none)",
  "## Next Move\n- Answer the latest message.",
  "## Relevant Files\n- (none)",
  "## Important Context",
].join("\n\n");
const HEADINGS = new Set(TEMPLATE.split("\n").filter((l) => l.startsWith("##")));

/** OpenCode's own check: a summary passes when one of its lines is one of the template's headings. */
export function hasHeading(text: string): boolean {
  return text.split("\n").some((l) => HEADINGS.has(l.trim()));
}

/** A summary the model wrote without the headings, under one: what it wrote is the important context. */
export function framed(text: string): string {
  return `## Important Context\n\n${text.trim()}`;
}

type Body = Record<string, unknown>;
type Handle = (req: Request, path: string) => Promise<Response>;

/**
 * Sends a summary request on (`handle`, the local gate) unchanged and passes its answer on once it's whole: as it
 * came, or after the retry, or KrewBot's own checkpoint. `context` is the model's context in tokens: the checkpoint keeps the
 * latest turns up to about a quarter of it.
 */
export async function summarize(req: Request, path: string, handle: Handle, context: number): Promise<Response> {
  const body = (await req.json()) as Body;
  const ask = (b: Body) =>
    handle(new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(b), signal: req.signal }), path);
  const first = await whole(await ask(body));
  // An error, or one cut off (the gate's own handling): as it was. One that ended as usual: as it was, or put right.
  if (!first.length) return settled(body, first, context);
  log.warn("a summary reached the output limit: asked again, thinking least");
  const kwargs = (body.chat_template_kwargs as Body | undefined) ?? {};
  // The lowest reasoning each engine takes: llama-server and oMLX through the template, ds4-server by its own fields;
  // each ignores the ones it doesn't use.
  const again = await whole(
    await ask({
      ...body,
      max_tokens: SUMMARY_RETRY_TOKENS,
      reasoning_effort: "low",
      think: false,
      chat_template_kwargs: { ...kwargs, enable_thinking: false, reasoning_effort: "low" },
    }),
  );
  if (req.signal.aborted) return again.res;
  if (again.res.ok && !again.length) return settled(body, again, context);
  log.warn("a summary failed twice: the latest turns kept in its place");
  return reply(body, trimmed(body, context));
}

type Whole = { res: Response; length: boolean; text?: string };

/** A summary that ended as usual: as it came when it has a heading; else under one, or with no text the checkpoint. */
function settled(body: Body, r: Whole, context: number): Response {
  if (r.text === undefined || hasHeading(r.text)) return r.res;
  if (r.text.trim()) {
    log.warn("a summary came without the summary's headings: put under one");
    return reply(body, framed(r.text));
  }
  log.warn("a summary came empty: the latest turns kept in its place");
  return reply(body, trimmed(body, context));
}

/**
 * A response read to its end, nothing passed on yet: whether it ended at the output limit, and the same response to
 * pass on otherwise (its bytes as they came), with its text when it ended as usual.
 */
async function whole(res: Response): Promise<Whole> {
  if (!res.ok || !res.body) return { res, length: false };
  let bytes: ArrayBuffer;
  try {
    bytes = await res.arrayBuffer();
  } catch {
    // Dropped on the way (the caller went away, or the stream broke): the caller sees it end as the gate ended it.
    return { res: new Response(null, { status: 499 }), length: false };
  }
  const raw = new TextDecoder().decode(bytes);
  const length = /"finish_reason"\s*:\s*"length"/.test(raw);
  const stopped = /"finish_reason"\s*:\s*"stop"/.test(raw);
  return { res: new Response(bytes, { status: res.status, headers: res.headers }), length, ...(stopped ? { text: answerText(raw) } : {}) };
}

/** The answer's text, streamed (its deltas) or whole; its reasoning left out, as OpenCode reads it. */
function answerText(raw: string): string {
  const content = (choice: Body | undefined, key: "delta" | "message") => {
    const c = (choice?.[key] as Body | undefined)?.content;
    return typeof c === "string" ? c : "";
  };
  try {
    if (!raw.trimStart().startsWith("data:")) return content((JSON.parse(raw) as { choices?: Body[] }).choices?.[0], "message");
  } catch {
    return "";
  }
  let text = "";
  for (const line of raw.split("\n")) {
    if (!line.startsWith("data:")) continue;
    const data = line.slice(5).trim();
    if (!data.startsWith("{")) continue;
    try {
      text += content((JSON.parse(data) as { choices?: Body[] }).choices?.[0], "delta");
    } catch {
      // not an event: skipped
    }
  }
  return text;
}

/** KrewBot's checkpoint: OpenCode's headings, the note, then the latest turns before the summary instruction, up to ~a quarter of the context. */
export function trimmed(body: Body, context: number): string {
  const messages = ((body.messages as Body[] | undefined) ?? []).filter((m) => m.role !== "system").slice(0, -1);
  // About four characters a token.
  let room = context;
  const kept: string[] = [];
  for (const m of messages.toReversed()) {
    const line = `${m.role === "user" ? "User" : m.role === "tool" ? "Tool result" : "Assistant"}: ${textOf(m)}`;
    if (line.length > room) {
      if (!kept.length) kept.push(line.slice(-room));
      break;
    }
    kept.push(line);
    room -= line.length;
  }
  return [TEMPLATE, TRIMMED_NOTE, ...kept.toReversed()].join("\n\n");
}

function textOf(m: Body): string {
  const content = m.content;
  const text =
    typeof content === "string"
      ? content
      : Array.isArray(content)
        ? content.map((p: { type?: string; text?: string }) => (p.type === "text" ? p.text : "[image]")).join("")
        : "";
  const calls = ((m.tool_calls as Array<{ function?: { name?: string; arguments?: string } }> | undefined) ?? []).map(
    (c) => `[called ${c.function?.name}(${c.function?.arguments ?? ""})]`,
  );
  return [text, ...calls].filter(Boolean).join("\n");
}

/** KrewBot's checkpoint as the caller asked for it: streamed, one text event, its end and [DONE]; or whole. */
function reply(body: Body, content: string): Response {
  const base = { id: "krewbot-checkpoint", created: Math.floor(Date.now() / 1000), model: body.model };
  if (!body.stream)
    return Response.json({
      ...base,
      object: "chat.completion",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content } }],
    });
  const events = [
    { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: { role: "assistant", content }, finish_reason: null }] },
    { ...base, object: "chat.completion.chunk", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] },
  ];
  return new Response(events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("") + "data: [DONE]\n\n", {
    headers: { "content-type": "text/event-stream" },
  });
}
