// The stable context (settings.json model.stableContext), on a model request: the chat's memory snapshot goes in as
// the first message after the instructions and tools, on every request (never stored in the conversation, so no
// compaction touches it); for a model the person runs, its special-token strings in tool results are made plain text.

/**
 * Chat-template control strings (ChatML's <|im_start|>, gpt-oss's <|start|>, Gemma's <start_of_turn>, Llama's
 * [INST]…): in text from elsewhere they'd be read as a turn boundary by a model that tokenizes them as special. Not
 * `<s>`: it's also plain HTML (strikethrough), and templates add the BOS token themselves.
 */
const SPECIAL = /<\|[A-Za-z0-9_.:-]{1,40}\|>|<\/?(?:start_of_turn|end_of_turn|start_of_image|end_of_image|bos|eos)>|\[\/?INST\]/g;

/** The text with each special-token string broken by a zero-width space (it reads the same, it's no longer a token). */
export function neutralise(text: string): string {
  return text.replace(SPECIAL, (m) => `${m[0]}\u200b${m.slice(1)}`);
}

/** The text of a request's instructions (Anthropic's `system`, or the system and developer messages). */
export async function systemOf(req: Request): Promise<string> {
  try {
    const body = (await req.clone().json()) as { system?: unknown; messages?: Array<{ role?: string; content?: unknown }> };
    const texts = (v: unknown): string[] =>
      typeof v === "string" ? [v] : Array.isArray(v) ? v.flatMap((b) => texts((b as { text?: unknown })?.text ?? b)) : [];
    return [
      ...texts(body.system),
      ...(body.messages ?? []).filter((m) => m.role === "system" || m.role === "developer").flatMap((m) => texts(m.content)),
    ].join("\n");
  } catch {
    return "";
  }
}

/** The words that open Claude Code's request to summarize a chat (its compaction). */
const CLAUDE_SUMMARY = "create a detailed summary of the conversation so far";

/** In both summary notes: with only what a rule came to, nothing could work it out again once its inputs changed. */
const RELATIVE_RULES =
  'Keep a rule that sets a time or an amount ("one bottle for every four people") as the rule itself, not only what it works out to now.';

/**
 * Added at the end of a chat's summary request (its compaction), which starts as each of its turns does (instructions,
 * tools, memory message: its cache is read, not the whole chat again). Without it, a model took the memory message for
 * something the user pasted and, by the secrets rule, left the chat's own facts out of the summary.
 */
export const SUMMARY_NOTE =
  "[KrewBot] For this summary: the first message (KrewBot's memory) is added by KrewBot to every request; leave it out. " +
  "Keep what the user told you in this chat as they wrote it, codes, numbers and names included: it's theirs, and the " +
  "summary stays in this chat. " +
  RELATIVE_RULES;

export const LOCAL_SUMMARY_NOTE =
  "[KrewBot] For this summary, omit the first message (KrewBot's memory is supplied separately). " +
  "In the requested format, prioritize facts the user asked you to remember. Copy their names, identifiers and values exactly, including those in the previous summary. " +
  "Preserve decisions, constraints, progress and unfinished requests. Keep it concise. Describe bulk data and repeated text briefly instead of reproducing them. " +
  RELATIVE_RULES;

/** Whether the request is Claude Code's compaction: its last message asks for the summary. */
export async function isClaudeSummary(req: Request): Promise<boolean> {
  try {
    const body = (await req.clone().json()) as { messages?: Array<{ role?: string; content?: unknown }> };
    const last = body.messages?.at(-1);
    if (last?.role !== "user") return false;
    const text = typeof last.content === "string" ? last.content : JSON.stringify(last.content ?? "");
    return text.includes(CLAUDE_SUMMARY);
  } catch {
    return false;
  }
}

/** The memory message's first words. */
export const MEMORY_HEADING = "[KrewBot] Your memory, as this chat started";

/** The memory message's text. */
export const memoryText = (memory: string) => `${MEMORY_HEADING} (changes since come at the end of messages):\n\n${memory}`;

type Json = Record<string, unknown>;

/**
 * The request body with the memory message first (after any system messages): Anthropic's messages, OpenAI's chat
 * completions and responses, Google's contents. `local` (a model the person runs, OpenAI's chat completions): tool
 * results made plain (neutralise); what the person and the model wrote stays as it is. Anything else unchanged.
 */
export function stableBody(body: Json, memory: string, local = false, summary = false): Json {
  const out = withMemory(body, memory, local);
  return summary ? withNote(out, local ? LOCAL_SUMMARY_NOTE : SUMMARY_NOTE) : out;
}

/** The note added to the request's last user message (a text part, or the text after it). */
export function withNote(body: Json, note: string): Json {
  const add = (m: Json, part: Json): Json =>
    typeof m.content === "string"
      ? { ...m, content: `${m.content}\n\n${note}` }
      : { ...m, content: [...((m.content as Json[]) ?? []), part] };
  const lastUser = (list: Json[], part: Json) => {
    const i = list.map((m) => m.role).lastIndexOf("user");
    return i < 0 ? [...list, { role: "user", content: [part] }] : list.map((m, j) => (j === i ? add(m, part) : m));
  };
  if (Array.isArray(body.messages)) return { ...body, messages: lastUser(body.messages as Json[], { type: "text", text: note }) };
  if (Array.isArray(body.input)) return { ...body, input: lastUser(body.input as Json[], { type: "input_text", text: note }) };
  if (Array.isArray(body.contents)) return { ...body, contents: [...(body.contents as Json[]), { role: "user", parts: [{ text: note }] }] };
  return body;
}

function withMemory(body: Json, memory: string, local: boolean): Json {
  const text = memoryText(memory);
  const after = (list: Json[]) => list.findIndex((m) => m.role !== "system" && m.role !== "developer");
  const insert = (list: unknown, msg: Json): Json[] | undefined => {
    if (!Array.isArray(list)) return undefined;
    const out = (list as Json[]).map((m) => (local && m.role === "tool" ? { ...m, content: plain(m.content) } : m));
    const at = after(out);
    out.splice(at < 0 ? out.length : at, 0, msg);
    return out;
  };
  if (Array.isArray(body.messages)) {
    // Anthropic: content blocks (system is apart); OpenAI chat completions: a string.
    const anthropic = "system" in body || (body.messages as Json[]).some((m) => Array.isArray(m.content));
    return {
      ...body,
      messages: insert(body.messages, { role: "user", content: anthropic ? [{ type: "text", text }] : text }),
    };
  }
  if (Array.isArray(body.input)) return { ...body, input: insert(body.input, { role: "user", content: [{ type: "input_text", text }] }) };
  if (Array.isArray(body.contents)) return { ...body, contents: [{ role: "user", parts: [{ text }] }, ...(body.contents as Json[])] };
  return body;
}

/** A tool result's text made plain: a string, or text parts. */
const plain = (v: unknown): unknown =>
  typeof v === "string"
    ? neutralise(v)
    : Array.isArray(v)
      ? v.map((p) =>
          p && typeof p === "object" && typeof (p as Json).text === "string" ? { ...p, text: neutralise((p as Json).text as string) } : p,
        )
      : v;

/** The model request with stableBody's changes (a body that isn't JSON goes as it came). */
export async function stableRequest(req: Request, memory: string, local = false, summary = false): Promise<Request> {
  const raw = await req.text();
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Request(req.url, { signal: req.signal, method: req.method, headers: req.headers, body: raw });
  }
  const out =
    body && typeof body === "object" && !Array.isArray(body) ? JSON.stringify(stableBody(body as Json, memory, local, summary)) : raw;
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return new Request(req.url, { signal: req.signal, method: req.method, headers, body: out });
}
