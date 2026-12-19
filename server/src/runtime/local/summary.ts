// A conversation summary (OpenCode's compaction). One that ends at the output limit fails the compaction, and the
// chat's next message tries again the same way: the chat stays stuck. So on a model on this Mac or your model server
// (calls KrewBot sends), a summary that ends there is asked once more, thinking least and with twice the room; if that
// one ends there too, KrewBot writes the checkpoint itself from the latest turns, and the chat goes on without the older
// ones. A summary that ends as usual but without the template's headings fails the compaction too (OpenCode asks once
// more, then gives up, and the chat's reply is empty): on every provider, whatever its API's format, KrewBot puts it
// under one, or, with no text at all, writes the checkpoint. The person sees none of it.
import { logger } from "../../core/log.ts";
import { CHAT_COMPLETIONS, formatOf, streamed, type SummaryFormat } from "../summary-formats.ts";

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
 * latest turns up to about a quarter of it. Chat completions, as local engines and model servers take them.
 */
export async function summarize(req: Request, path: string, handle: Handle, context: number): Promise<Response> {
  const body = (await req.json()) as Body;
  const format = CHAT_COMPLETIONS;
  const stream = !!body.stream;
  const ask = (b: Body) =>
    handle(new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(b), signal: req.signal }), path);
  const first = await whole(await ask(body));
  // An error, or one cut off (the gate's own handling): as it was. One that ended as usual: as it was, or put right.
  if (!first.length) return settled(format, body, first, context, stream) ?? first.res;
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
  if (again.res.ok && !again.length) return settled(format, body, again, context, stream) ?? again.res;
  log.warn("a summary failed twice: the latest turns kept in its place");
  return format.reply(body, trimmed(format, body, context), stream);
}

/** What to do with a summary OpenCode received: use another answer in its place, or ask again with this body. */
export type SummaryCheck = { use: Response } | { retry: string } | undefined;

/**
 * A summary from any provider, in its API's format, read whole (OpenCode's own call, which KrewBot doesn't send:
 * the guard plugin hands it over, and sends the retry itself with OpenCode's own credentials). Undefined keeps it as
 * it came. One at the output limit is asked again (`retry`, in the provider's format: thinking least, with at least
 * SUMMARY_RETRY_TOKENS of room); the plugin then hands over that answer (`retried`), or that it failed: it's used as
 * it came, put under a heading, or, cut off or failed too, replaced by the checkpoint.
 */
export function checkedSummary(path: string, request: string, raw: string, context: number, retried?: { failed?: boolean }): SummaryCheck {
  const format = formatOf(path);
  if (!format) return undefined;
  let body: Body;
  try {
    body = JSON.parse(request) as Body;
  } catch {
    body = {};
  }
  const stream = streamed(path, body);
  const end = retried?.failed ? undefined : format.end(raw);
  if (!retried) {
    if (end === "length") {
      log.warn("a summary reached the output limit: asked again, thinking least");
      return { retry: JSON.stringify(format.retry(body, SUMMARY_RETRY_TOKENS)) };
    }
    if (end !== "stop") return undefined;
  } else if (end !== "stop") {
    log.warn("a summary failed twice: the latest turns kept in its place");
    return { use: format.reply(body, trimmed(format, body, context), stream) };
  }
  const fixed = settled(format, body, { res: new Response(raw), length: false, text: format.text(raw) }, context, stream);
  if (fixed) return { use: fixed };
  // The retry's own answer, as it came, in place of the first.
  return retried
    ? { use: new Response(raw, { headers: { "content-type": stream ? "text/event-stream" : "application/json" } }) }
    : undefined;
}

type Whole = { res: Response; length: boolean; text?: string };

/** A summary that ended as usual: kept (undefined) when it has a heading; else under one, or with no text the checkpoint. */
function settled(format: SummaryFormat, body: Body, r: Whole, context: number, stream: boolean): Response | undefined {
  if (r.text === undefined || hasHeading(r.text)) return undefined;
  if (r.text.trim()) {
    log.warn("a summary came without the summary's headings: put under one");
    return format.reply(body, framed(r.text), stream);
  }
  log.warn("a summary came empty: the latest turns kept in its place");
  return format.reply(body, trimmed(format, body, context), stream);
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
  const end = CHAT_COMPLETIONS.end(raw);
  return {
    res: new Response(bytes, { status: res.status, headers: res.headers }),
    length: end === "length",
    ...(end === "stop" ? { text: CHAT_COMPLETIONS.text(raw) } : {}),
  };
}

/** KrewBot's checkpoint: OpenCode's headings, the note, then the latest turns before the summary instruction, up to ~a quarter of the context. */
export function trimmed(format: SummaryFormat, body: Body, context: number): string {
  const turns = format.turns(body).slice(0, -1);
  // About four characters a token.
  let room = context;
  const kept: string[] = [];
  for (const t of turns.toReversed()) {
    const line = `${t.role === "user" ? "User" : t.role === "tool" ? "Tool result" : "Assistant"}: ${t.text}`;
    if (line.length > room) {
      if (!kept.length) kept.push(line.slice(-room));
      break;
    }
    kept.push(line);
    room -= line.length;
  }
  return [TEMPLATE, TRIMMED_NOTE, ...kept.toReversed()].join("\n\n");
}
