// A conversation summary (OpenCode's compaction). It replaces the chat's older turns, so an answer that isn't one loses
// them: seen with local models, a reply to the person's last message, or a tool call, took the summary's place. One cut
// off at the output limit, or without the template's headings, fails the compaction, and the chat stays stuck or its
// reply comes back empty. So on every provider, whatever its API's format, an answer that isn't a summary (cut off, a
// tool call, or none of the headings) is asked for once more, thinking least, with room and a reminder of what's asked;
// if that isn't one either, KrewBot writes the checkpoint itself from the latest turns, and the chat goes on without the
// older ones. The person sees none of it.
import { logger } from "../../core/log.ts";
import { hasImages } from "./images.ts";
import { COMPACTION_MARGIN, DEFAULT_CONTEXT, localModelLimits } from "./models.ts";
import { MEMORY_HEADING, withNote } from "../stable-request.ts";
import { CHAT_COMPLETIONS, formatOf, streamed, type SummaryEnd, type SummaryFormat } from "../summary-formats.ts";

const log = logger("local-model");

/** The retry's output limit: twice a reply's. */
export const SUMMARY_RETRY_TOKENS = 16_384;

/** Added to the retry. The tools stay listed: without them the engine would read the whole chat again. */
export const SUMMARY_RETRY_NOTE =
  "[KrewBot] Reply with the summary only, under the headings asked for. Don't answer the conversation and don't call a tool.";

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

/** Why an answer isn't a summary; undefined: it is one, or it's an error (OpenCode's own handling). */
function problem(end: SummaryEnd | undefined, text: string): string | undefined {
  if (end === "length") return "reached the output limit";
  if (end === "tool") return "called a tool";
  return end === "stop" && !hasHeading(text) ? "came without the summary's headings" : undefined;
}

type Body = Record<string, unknown>;

/**
 * The request, thinking least, as `engine` takes it (the local model's: "omlx", "ds4", llama-server when undefined; a
 * model server's is unknown). Thinking is turned off, never set to a level: templates disagree on the levels and some
 * refuse thinking off with one (a Qwen4 template raises on enable_thinking false with reasoning_effort "low").
 * llama-server takes "none" as the API's off and passes the template only what it knows; ds4-server reads `think` and
 * "none"; oMLX would hand "none" to the template as it is, so there only the template's switch is sent. lamq takes its
 * reasoning only at start (no retry is sent there).
 */
export function leastThinking(body: Body, engine?: string): Body {
  const { reasoning_effort: _, ...kwargs } = (body.chat_template_kwargs as Body | undefined) ?? {};
  const { reasoning_effort: __, ...rest } = body;
  return {
    ...rest,
    think: false,
    ...(engine === "omlx" ? {} : { reasoning_effort: "none" }),
    chat_template_kwargs: { ...kwargs, enable_thinking: false },
  };
}

type Handle = (req: Request, path: string) => Promise<Response>;

/** A request's prompt in tokens as the model reads it; undefined: not known. */
export type CountTokens = (body: Body) => Promise<number | undefined>;

/** OpenCode's previous summary, in a later summary request: the message it starts. */
const CHECKPOINT_START = "<conversation-checkpoint>";

/** Put where messages were left out of a summary request to fit the model's window. */
export const LEFT_OUT_NOTE =
  "[KrewBot] Earlier messages of this conversation were too long to include here and were left out. The chat's history keeps them.";

const textOf = (m: Body): string =>
  typeof m.content === "string"
    ? m.content
    : Array.isArray(m.content)
      ? (m.content as Body[]).map((p) => (typeof p?.text === "string" ? p.text : "")).join("")
      : "";

/**
 * A summary request that fits the model's window with room for the summary: `body` itself when it does (every ordinary chat:
 * sent as it is), or when its size can't be known. Otherwise the fewest of the oldest messages after OpenCode's previous
 * summary (or after the instructions and memory, in a chat's first) are left out, with a note in their place: the
 * previous summary and the summary instruction stay. When even that doesn't fit, `body` as it is:
 * the engine refuses it and OpenCode shortens it itself. (KrewBot's checkpoint in its place was seen to fail there:
 * OpenCode adds its own copy of the latest turns to a summary, and the chat's next call went over the window.)
 */
export async function fitted(body: Body, context: number, count: CountTokens): Promise<Body> {
  const messages = Array.isArray(body.messages) ? (body.messages as Body[]) : undefined;
  // Left free for the summary. From 64K, a reply's room: OpenCode summarizes a chat 16K below the window, so an ordinary
  // request leaves more. Below, only the margin OpenCode keeps beyond a reply: an ordinary chat's summary request can
  // leave less than a reply (seen at 32K: 3,600 tokens), a dense chat's far less (1,800) or none.
  const room = context - (context < DEFAULT_CONTEXT ? COMPACTION_MARGIN : localModelLimits(context).output);
  const fits = async (b: Body) => {
    const n = await count(b);
    return n === undefined ? undefined : n <= room;
  };
  const whole = await fits(body);
  if (whole !== false || !messages || messages.length < 2) return body;
  const last = messages.length - 1;
  // Kept before the left-out messages: the instructions, the memory, and the previous summary if there is one.
  let anchor = -1;
  for (let i = 0; i < last; i++) {
    const m = messages[i]!;
    const text = textOf(m);
    if (m.role === "system" || m.role === "developer" || (m.role === "user" && text.startsWith(MEMORY_HEADING))) {
      if (anchor === i - 1) anchor = i;
    } else if (m.role === "user" && text.startsWith(CHECKPOINT_START)) anchor = i;
  }
  // Where the kept messages may start again: an assistant's (never a tool result without its call) or a person's, the
  // latest last. OpenCode keeps the latest turns as they are beside the summary it gets, so leaving them out of the
  // request loses nothing the chat goes on with; they go only when nothing older is left.
  const starts: number[] = [];
  for (let i = anchor + 2; i <= last; i++) if (messages[i]!.role !== "tool") starts.push(i);
  const without = (from: number): Body => ({
    ...body,
    messages: [...messages.slice(0, anchor + 1), { role: "user", content: LEFT_OUT_NOTE }, ...messages.slice(from)],
  });
  // The fewest left out that fits: leaving out more never makes a request longer.
  let lo = 0;
  let hi = starts.length - 1;
  let found: Body | undefined;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const b = without(starts[mid]!);
    const ok = await fits(b);
    if (ok === undefined) return body;
    if (ok) {
      found = b;
      hi = mid - 1;
    } else lo = mid + 1;
  }
  if (!found) return body;
  log.info(`a summary request left out ${messages.length + 1 - (found.messages as Body[]).length} messages to fit the window`);
  return found;
}

/**
 * Sends a summary request on (`handle`, the local gate) unchanged and passes its answer on once it's whole: as it
 * came, or after the retry, or KrewBot's own checkpoint. `context` is the model's context in tokens: the checkpoint keeps the
 * latest turns up to about a quarter of it. Chat completions, as local engines and model servers take them.
 */
export async function summarize(
  req: Request,
  path: string,
  handle: Handle,
  context: number,
  least: (body: Body) => Body | Promise<Body> = (b) => leastThinking(b),
  count?: CountTokens,
): Promise<Response> {
  const asked = (await req.json()) as Body;
  const body = count ? await fitted(asked, context, count) : asked;
  const ask = (b: Body) =>
    handle(new Request(req.url, { method: "POST", headers: req.headers, body: JSON.stringify(b), signal: req.signal }), path);
  const first = await whole(await ask(body));
  // Refused for an image in the chat (a model that reads none): passed on, so the guard plugin sends it again with a
  // note in its place (guard-plugin.ts NO_IMAGES), rather than asked again with the image and replaced.
  if (!first.res.ok && hasImages(body)) return first.res;
  const why = problem(first.end, first.text);
  if (!why || req.signal.aborted) return first.res;
  log.warn(`a summary ${why}: asked again, thinking least`);
  const again = await whole(await ask({ ...(await least(withNote(body, SUMMARY_RETRY_NOTE))), max_tokens: SUMMARY_RETRY_TOKENS }));
  if (req.signal.aborted) return again.res;
  if (again.end === "stop" && hasHeading(again.text)) return again.res;
  log.warn("a summary failed twice: the latest turns kept in its place");
  return CHAT_COMPLETIONS.reply(asked, trimmed(CHAT_COMPLETIONS, asked, context), !!asked.stream);
}

/** What to do with a summary OpenCode received: use another answer in its place, or ask again with this body. */
export type SummaryCheck = { use: Response } | { retry: string } | undefined;

/**
 * A summary from any provider, in its API's format, read whole (OpenCode's own call, which KrewBot doesn't send:
 * the guard plugin hands it over, and sends the retry itself with OpenCode's own credentials). Undefined keeps it as
 * it came. An answer that isn't a summary is asked again (`retry`, in the provider's format: thinking least, with at
 * least SUMMARY_RETRY_TOKENS of room); the plugin then hands over that answer (`retried`), or that it failed: it's used
 * as it came, or, no summary either, replaced by the checkpoint.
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
  if (!retried) {
    const why = problem(format.end(raw), format.text(raw));
    if (!why) return undefined;
    log.warn(`a summary ${why}: asked again, thinking least`);
    return { retry: JSON.stringify(withNote(format.retry(body, SUMMARY_RETRY_TOKENS), SUMMARY_RETRY_NOTE)) };
  }
  // The retry's own answer, as it came, in place of the first.
  if (!retried.failed && format.end(raw) === "stop" && hasHeading(format.text(raw)))
    return { use: new Response(raw, { headers: { "content-type": stream ? "text/event-stream" : "application/json" } }) };
  log.warn("a summary failed twice: the latest turns kept in its place");
  return { use: format.reply(body, trimmed(format, body, context), stream) };
}

/**
 * A response read to its end, nothing passed on yet: how it ended, its text, and the same response to pass on (its bytes
 * as they came). A refusal too: the local gate frees its model slot only once a response is read or cancelled, so one
 * left unread (a retry refused, replaced by the checkpoint) held the slot, and the chat's next call waited forever.
 */
async function whole(res: Response): Promise<{ res: Response; end?: SummaryEnd; text: string }> {
  if (!res.body) return { res, text: "" };
  if (!res.ok) {
    const bytes = await res.arrayBuffer().catch(() => new ArrayBuffer(0));
    return { res: new Response(bytes, { status: res.status, statusText: res.statusText, headers: res.headers }), text: "" };
  }
  let bytes: ArrayBuffer;
  try {
    bytes = await res.arrayBuffer();
  } catch {
    // Dropped on the way (the caller went away, or the stream broke): the caller sees it end as the gate ended it.
    return { res: new Response(null, { status: 499 }), text: "" };
  }
  const raw = new TextDecoder().decode(bytes);
  return {
    res: new Response(bytes, { status: res.status, headers: res.headers }),
    end: CHAT_COMPLETIONS.end(raw),
    text: CHAT_COMPLETIONS.text(raw),
  };
}

/**
 * A character's size in quarters of a token, on the high side: a letter one (about four a token), a digit, space or
 * punctuation two (code and tables run two or three characters a token), any other (Chinese, Japanese, emoji) four.
 * Counted low, a checkpoint "of a quarter of the window" came to half of it in code and tables, and didn't fit.
 */
const quarters = (c: string): number => {
  const code = c.charCodeAt(0);
  if (code >= 128) return 4;
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122) ? 1 : 2;
};

/** Text's size in quarters of a token (`quarters`). */
export function quarterTokens(text: string): number {
  let n = 0;
  for (const c of text) n += quarters(c);
  return n;
}

/** The end of `text` within `room` quarters of a token. */
function lastOf(text: string, room: number): string {
  const chars = [...text];
  let i = chars.length;
  for (let used = 0; i > 0; i--) {
    used += quarters(chars[i - 1]!);
    if (used > room) break;
  }
  return chars.slice(i).join("");
}

/** An image, or another long opaque value (a signature, encrypted reasoning), as a model reads it: about this many tokens. */
const BLOB_TOKENS = 1500;
/** A string this long without a space is an image's data or another opaque value, not text the model reads as written. */
const BLOB_CHARS = 1000;

const isBlob = (v: string) => v.length >= BLOB_CHARS && !/\s/.test(v.slice(0, BLOB_CHARS));

/** A value's size in quarters of a token as a request carries it (escaped), an opaque one at what a model reads of it. */
function carried(v: unknown): number {
  let blobs = 0;
  const json = JSON.stringify(v, (_key, x: unknown) => {
    if (typeof x === "string" && isBlob(x)) {
      blobs++;
      return "";
    }
    return x;
  });
  return quarterTokens(json) + blobs * BLOB_TOKENS * 4;
}

/**
 * KrewBot's checkpoint: OpenCode's headings, the note, then the latest turns before the summary instruction, up to ~a
 * quarter of the context, and never more than what fits beside the rest of the request (its instructions, tools and
 * memory, which every call sends again) with a reply's room left: on a small window that rest is most of it.
 */
export function trimmed(format: SummaryFormat, body: Body, context: number): string {
  const all = format.turns(body);
  // Without the memory message, which every request gets anew.
  const turns = all.slice(0, -1).filter((t) => !t.text.startsWith(MEMORY_HEADING));
  // What every call sends besides the turns, measured on this request: all of it but its conversation (instructions,
  // tools), and the memory message. The conversation's images and the like aren't sent again: the checkpoint replaces it.
  const { messages: _m, contents: _c, input: _i, ...outside } = body;
  // Instructions sent as messages (chat completions' system, the Responses API's developer) are part of what's resent.
  const instructions = [body.messages, body.input].flatMap((l) =>
    Array.isArray(l) ? l.filter((m: Body) => m?.role === "system" || m?.role === "developer") : [],
  );
  const rest =
    carried(outside) +
    carried(instructions) +
    all.reduce((n, t) => n + (t.text.startsWith(MEMORY_HEADING) ? quarterTokens(JSON.stringify(t.text)) : 0), 0);
  // Kept free after it: a reply at this window, and a margin for the counting.
  const after = localModelLimits(context).output + COMPACTION_MARGIN;
  // In quarters of a token (quarterTokens).
  let room = Math.max(0, Math.min(context, context * 4 - rest - after * 4 - quarterTokens(TEMPLATE + TRIMMED_NOTE)));
  const kept: string[] = [];
  for (const t of turns.toReversed()) {
    const line = `${t.role === "user" ? "User" : t.role === "tool" ? "Tool result" : "Assistant"}: ${t.text}`;
    const size = quarterTokens(line);
    if (size > room) {
      if (!kept.length) kept.push(lastOf(line, room));
      break;
    }
    kept.push(line);
    room -= size;
  }
  return [TEMPLATE, TRIMMED_NOTE, ...kept.toReversed()].join("\n\n");
}
