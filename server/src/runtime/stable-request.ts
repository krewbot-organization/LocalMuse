// The stable context (settings.json model.stableContext), on a model request: the chat's memory snapshot goes in as
// the first message after the instructions and tools, on every request (never stored in the conversation, so no
// compaction touches it), and the model's special-token strings in the conversation are made plain text.
import { WORKER_NOTE } from "../memory/instructions.ts";

/**
 * Chat-template control strings (ChatML's <|im_start|>, gpt-oss's <|start|>, Gemma's <start_of_turn>, Llama's
 * [INST]…): in text from elsewhere they'd be read as a turn boundary by a model that tokenizes them as special.
 */
const SPECIAL = /<\|[A-Za-z0-9_.:-]{1,40}\|>|<\/?(?:start_of_turn|end_of_turn|start_of_image|end_of_image|bos|eos|s)>|\[\/?INST\]/g;

/** The text with each special-token string broken by a zero-width space (it reads the same, it's no longer a token). */
export function neutralise(text: string): string {
  return text.replace(SPECIAL, (m) => `${m[0]}\u200b${m.slice(1)}`);
}

/**
 * A worker's request on the Claude engine (its chat's process, so its chat's header): its first message, which the
 * worker note opens (workerBrief); undefined for the chat's own.
 */
export async function workerBriefOf(req: Request): Promise<string | undefined> {
  try {
    const body = (await req.clone().json()) as { messages?: Array<{ role?: string; content?: unknown }> };
    const first = body.messages?.[0];
    const text = JSON.stringify(first?.content ?? "");
    return first?.role === "user" && text.includes(NOTE_JSON) ? text : undefined;
  } catch {
    return undefined;
  }
}
const NOTE_JSON = JSON.stringify(WORKER_NOTE).slice(1, -1);

/** The memory message's first words. */
export const MEMORY_HEADING = "[KrewBot] Your memory, as this chat started";

/** The memory message's text. */
export const memoryText = (memory: string) => `${MEMORY_HEADING} (changes since come at the end of messages):\n\n${memory}`;

type Json = Record<string, unknown>;

/**
 * The request body with the memory message first (after any system messages) and the conversation's text made
 * plain: Anthropic's messages, OpenAI's chat completions and responses, Google's contents. Anything else unchanged.
 */
export function stableBody(body: Json, memory: string): Json {
  const text = memoryText(memory);
  const plain = (v: unknown): unknown =>
    typeof v === "string" ? neutralise(v) : Array.isArray(v) ? v.map(plain) : v && typeof v === "object" ? plainObject(v as Json) : v;
  // Only the words: ids, names, arguments' keys and signatures stay as they are.
  const plainObject = (o: Json): Json => Object.fromEntries(Object.entries(o).map(([k, v]) => [k, TEXT_KEYS.has(k) ? plain(v) : v]));
  const after = (list: Json[]) => list.findIndex((m) => m.role !== "system" && m.role !== "developer");
  const insert = (list: unknown, msg: Json): Json[] | undefined => {
    if (!Array.isArray(list)) return undefined;
    const out = (list as Json[]).map(plainObject);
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
  if (Array.isArray(body.contents))
    return { ...body, contents: [{ role: "user", parts: [{ text }] }, ...(body.contents as Json[]).map(plainObject)] };
  return body;
}

/** Where a message's words are, in each provider's shape. */
const TEXT_KEYS = new Set(["content", "text", "output", "parts", "input_text"]);

/** The model request with stableBody's changes (a body that isn't JSON goes as it came). */
export async function stableRequest(req: Request, memory: string): Promise<Request> {
  const raw = await req.text();
  let body: unknown;
  try {
    body = JSON.parse(raw);
  } catch {
    return new Request(req.url, { method: req.method, headers: req.headers, body: raw });
  }
  const out = body && typeof body === "object" && !Array.isArray(body) ? JSON.stringify(stableBody(body as Json, memory)) : raw;
  const headers = new Headers(req.headers);
  headers.delete("content-length");
  return new Request(req.url, { method: req.method, headers, body: out });
}
