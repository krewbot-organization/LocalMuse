// A model sometimes writes a tool call as text in a form its engine can't read (its own XML mixed with another model's,
// say): the person would see raw markup, and that text, fed back with the chat, teaches the model to do it again.
// Such markup never reaches the chat. It's held back as it streams, dropped, and never turned into a call (a model
// quoting a mail or page that contains markup must not run it). When the reply's other calls were read, they run and
// the model learns with their result that the unreadable one didn't; when nothing was read, the model is asked once
// more with a short note (saying so when the tool it named doesn't exist); a second unreadable reply ends in a plain
// error. Only complete markup outside code counts: a whole reply of nothing but markup, whatever tool it names, or
// markup after text that names a tool this request offers or one in KrewBot's form. An answer that explains markup
// for some other tool, or quotes it in code, passes unchanged.
//
// A local model's reply can also spend all its output on thinking: it ends at the output limit with no text and no
// call. OpenCode would continue it twice and then fail the turn. Such a reply is asked once more, thinking least
// (`cutoff`), on the first one; its thinking never reaches OpenCode (held back while the reply has nothing else), so
// it doesn't enter the chat's history or its summary. The next call asks as before: only that retry thinks less. If the
// engine refuses the retry, the first reply goes on as it came. One retry per reply in all: after either kind, a reply
// cut off again arrives as it came, and an unreadable one ends in the plain error.

import { logger } from "../core/log.ts";

const log = logger("model-proxy");

/** What the model is told when its reply had nothing but an unreadable call. Never the markup itself. */
export const RETRY_NOTE =
  "(Note from KrewBot: your last reply had a tool call that couldn't be read, so nothing ran. Make the call again.)";
/** What the model is told, with a readable call's result, when the same reply's other call couldn't be read. */
export const SKIPPED_NOTE =
  "(Note from KrewBot: your other tool call in that reply couldn't be read, so it didn't run. Make it again if you still need it.)";
/** What the person sees after the second unreadable reply. */
export const UNREADABLE_ERROR = "The model's reply couldn't be read. Try again, or choose another model in Settings → Model.";

const OPENERS = ["<tool_call>", "<function_calls>", "<invoke name=", "<function="];
const OPEN = /<tool_call>|<function_calls>|<invoke\s+name\s*=|<function\s*=/g;
const TAG = /<tool_call>|<function_calls>|<invoke\s+name\s*=|<function\s*=|<\/(?:tool_call|function_calls|invoke|function)>/g;
const CLOSE = /^<\/(?:tool_call|function_calls|invoke|function)>$/;

/** Whether position `at` of `text` is inside code: a ``` or ~~~ block, an indented line, or `inline` code on its line. */
function inCode(text: string, at: number): boolean {
  const before = text.slice(0, at);
  if ((before.match(/```/g) ?? []).length % 2 === 1 || (before.match(/~~~/g) ?? []).length % 2 === 1) return true;
  const line = before.slice(before.lastIndexOf("\n") + 1);
  if (/^( {4}|\t)/.test(line)) return true;
  return (line.replace(/```/g, "").match(/`/g) ?? []).length % 2 === 1;
}

/** Whether a name the markup gives is a tool this request offers, with or without KrewBot's prefix (models mix them). */
export function offeredName(name: string, offered: Set<string>): boolean {
  const bare = name.replace(/^mcp__krewbot__/, "").replace(/^krewbot_/, "");
  return [name, bare, `krewbot_${bare}`, `mcp__krewbot__${bare}`].some((n) => offered.has(n));
}

/**
 * Whether markup naming `name` counts as a call: a tool this request offers, or a name in KrewBot's form (a tool the
 * model made up or wasn't offered). `alone`: the markup is the whole reply so far, nothing before it, where any name
 * counts (nobody explains something with nothing but markup). Any other name after text is left as it is, so an answer
 * that explains markup arrives unchanged.
 */
function counts(name: string, offered: Set<string>, alone: boolean): boolean {
  return alone || offeredName(name, offered) || /^(?:krewbot_|mcp__krewbot__)[A-Za-z0-9_]/.test(name);
}

type Start = "call" | "maybe" | "no";

/**
 * Whether text from an opening tag starts a call to an offered tool: `call` (its name is in, and offered), `maybe`
 * (too little written yet to tell) or `no` (prose that mentions a tag, or a tool this request doesn't offer).
 */
function start(text: string, offered: Set<string>, alone: boolean): Start {
  const name = (n: string | undefined, done: boolean): Start => (!done ? "maybe" : n && counts(n, offered, alone) ? "call" : "no");
  // After an opening tag a call goes on with a tag (a parameter, or its end), never with words.
  const body = (after: string, n: string | undefined): Start => {
    const close = /^\s*>/.exec(after);
    if (!close) return /^\s*$/.test(after) ? "maybe" : "no";
    const next = after.slice(close[0].length).trimStart();
    if (next && !next.startsWith("<")) return "no";
    return name(n, true);
  };
  let m = /^<invoke\s+name\s*=\s*(["'])([^"'<>\n]*)(["'])?/.exec(text);
  if (m) return m[3] ? body(text.slice(m[0].length), m[2]) : /^<invoke\s+name\s*=\s*["'][^"'<>\n]*$/.test(text) ? "maybe" : "no";
  if (/^<invoke\s+name\s*=\s*$/.test(text)) return "maybe";
  if (text.startsWith("<invoke")) return "no";
  m = /^<function\s*=\s*["']?([A-Za-z0-9_.:-]*)/.exec(text);
  if (m) {
    const rest = text.slice(m[0].length);
    if (!rest) return "maybe";
    return /^["']?\s*>/.test(rest) ? body(rest.replace(/^["']/, ""), m[1]) : /^["']?\s*$/.test(rest) ? "maybe" : "no";
  }
  for (const wrapper of ["<tool_call>", "<function_calls>"])
    if (text.startsWith(wrapper)) {
      const inner = text.slice(wrapper.length).trimStart();
      if (!inner) return "maybe";
      if (inner.startsWith("<")) {
        const opener = OPENERS.find((o) => o !== wrapper && (inner.startsWith(o) || o.startsWith(inner)));
        if (!opener) return "no";
        return inner.length < opener.length ? "maybe" : start(inner, offered, alone);
      }
      if (wrapper !== "<tool_call>" || !inner.startsWith("{")) return "no";
      const json = /^\{\s*"name"\s*:\s*"([^"\n]*)(")?/.exec(inner);
      if (json) return name(json[1], !!json[2]);
      return '{"name": "'.startsWith(inner.replace(/\s+/g, " ").slice(0, 10)) && inner.length < 16 ? "maybe" : "no";
    }
  return "no";
}

type Region = "open" | "closed" | "prose";

/**
 * The text from an opening tag on: still `open` (no closing tag yet, or more markup may follow), `closed` (ends with
 * a closing tag, nothing but markup between its blocks) or `prose` (not a call to an offered tool, or text came after
 * a closing tag).
 */
function region(text: string, offered: Set<string>, alone: boolean): Region {
  if (text.includes("```") || text.includes("~~~")) return "prose";
  let afterClose: number | undefined;
  let closed = false;
  for (const m of text.matchAll(TAG)) {
    if (afterClose !== undefined && text.slice(afterClose, m.index).trim()) return "prose";
    closed = CLOSE.test(m[0]);
    afterClose = closed ? m.index! + m[0].length : undefined;
    // Each call's opening must be one, to an offered tool (a wrapper's inner opening is checked with it).
    if (!closed && start(text.slice(m.index), offered, alone) === "no") return "prose";
  }
  if (afterClose === undefined || !closed) return "open";
  const tail = text.slice(afterClose);
  if (!tail.trim()) return "closed";
  // A tag may be on its way: "<" and what could still become one.
  const rest = tail.trimStart();
  if (rest.length < 18 && /^<\/?[a-z_]*$/i.test(rest)) return "open";
  // Or the next call's opening tag, cut mid-way ("<invoke n").
  const cut = rest.replace(/\s+/g, " ");
  return OPENERS.some((o) => o.length > cut.length && o.startsWith(cut)) ? "open" : "prose";
}

/** The tools a markup region names (each must be offered for it to count). */
function named(text: string): string[] {
  const names: string[] = [];
  for (const m of text.matchAll(/<invoke\s+name\s*=\s*["']([^"']+)["']/g)) names.push(m[1]!);
  for (const m of text.matchAll(/<function\s*=\s*["']?([^"'>\s]+)["']?\s*>/g)) names.push(m[1]!);
  for (const m of text.matchAll(/<tool_call>\s*\{\s*"name"\s*:\s*"([^"]+)"/g)) names.push(m[1]!);
  return names;
}

/**
 * Where to stop showing the reply's text so far: the start of a call to an offered tool that's still being written
 * (or of what could become its opening tag), else its end. `from`: what was shown already (never taken back).
 */
export function holdFrom(text: string, from: number, offered: Set<string>): number {
  if (text.indexOf("<", from) < 0) return text.length;
  const open = new RegExp(OPEN.source, "g");
  open.lastIndex = from;
  for (let m = open.exec(text); m; m = open.exec(text)) {
    if (inCode(text, m.index)) continue;
    if (region(text.slice(m.index), offered, !text.slice(0, m.index).trim()) !== "prose") return m.index;
  }
  // An opening tag cut by the stream: only the last few characters can be one.
  const lt = text.lastIndexOf("<");
  if (lt >= from && text.length - lt < 20) {
    const tail = text.slice(lt).replace(/\s+/g, " ");
    if (OPENERS.some((o) => o.length > tail.length && o.startsWith(tail)) && !inCode(text, lt)) return lt;
  }
  return text.length;
}

/**
 * Whether the held text (from holdFrom, once the reply is whole) is complete call markup naming only tools that count
 * (see `counts`). `alone`: nothing but whitespace came before it in the reply.
 */
export function isUnreadableCall(held: string, offered: Set<string>, alone = false): boolean {
  if (!held.trim() || region(held, offered, alone) !== "closed") return false;
  const names = named(held);
  return names.length > 0 && names.every((n) => counts(n, offered, alone));
}

/** The names unreadable markup gives that this request doesn't offer (tools that don't exist for the model). */
export function missingTools(held: string, offered: Set<string>): string[] {
  const shown = named(held)
    .filter((n) => !offeredName(n, offered))
    .map((n) => n.replace(/[^A-Za-z0-9_.:-]/g, "").slice(0, 64))
    .filter(Boolean);
  return [...new Set(shown)];
}

/** The retry's note: when the markup named tools that weren't offered, it says they don't exist. */
export function retryNote(missing: string[] = []): string {
  if (!missing.length) return RETRY_NOTE;
  const list = missing.map((n) => `"${n}"`).join(", ");
  return `${RETRY_NOTE.slice(0, -1)} There's no tool named ${list}: use one of the tools you were given.)`;
}

/** The tool names a chat-completions request offers; undefined when it offers none (nothing to check). */
export function toolNames(body: unknown): Set<string> | undefined {
  const tools = (body as { tools?: Array<{ function?: { name?: unknown }; name?: unknown }> } | undefined)?.tools;
  const names = new Set((tools ?? []).map((t) => String(t.function?.name ?? t.name ?? "")).filter(Boolean));
  return names.size ? names : undefined;
}

type Message = { role?: string; content?: unknown; tool_call_id?: string };

/** `note` added to a message's text: a plain string, or the last of its parts. */
function withNote(m: Message, note: string): Message {
  if (typeof m.content === "string" || m.content == null) return { ...m, content: `${m.content ?? ""}\n\n${note}`.trimStart() };
  if (Array.isArray(m.content)) return { ...m, content: [...m.content, { type: "text", text: note }] };
  return m;
}

/** The request asked again: the same, with the note on its last message (a user turn or a tool result). */
export function retryBody(body: Record<string, unknown>, missing: string[] = []): Record<string, unknown> {
  const note = retryNote(missing);
  const messages = [...((body.messages as Message[] | undefined) ?? [])];
  const last = messages.at(-1);
  if (last && (last.role === "user" || last.role === "tool")) messages[messages.length - 1] = withNote(last, note);
  else messages.push({ role: "user", content: note });
  return { ...body, messages };
}

type Usage = Record<string, unknown>;
type Choice = {
  index?: number;
  delta?: { content?: unknown; tool_calls?: Array<{ id?: string }> } & Record<string, unknown>;
  message?: { content?: unknown; tool_calls?: Array<{ id?: string }> };
  finish_reason?: unknown;
};
type Chunk = { choices?: Choice[]; usage?: Usage } & Record<string, unknown>;

export interface UnreadableDeps {
  /** The request asked again (the same call, its body replaced), as the first was sent. */
  again: (body: string, signal: AbortSignal) => Promise<Response>;
  /** A dropped reply's usage (OpenAI's fields), counted in the day's totals, not as the chat's context. */
  counted?: (model: string, usage: Usage) => void;
  /**
   * A reply cut off at the output limit with nothing but thinking is asked again with this body (the request, thinking
   * least); undefined: not asked again (the model can't think less that way), it goes on as it came. Absent: no such
   * retry, nothing held (not a local model).
   */
  cutoff?: (body: Record<string, unknown>) => Promise<Record<string, unknown> | undefined> | Record<string, unknown> | undefined;
  /** Thinking held back: a sign of life for the call, as passing it on would have been. */
  alive?: () => void;
}

/** A reply that ended at the output limit with no text (whitespace isn't any) and no call: it only thought. */
export function onlyThought(finish: unknown, content: unknown, calls: unknown[] | undefined): boolean {
  return finish === "length" && !(typeof content === "string" && content.trim()) && !calls?.length;
}

/**
 * Keeps unreadable call markup out of the chat for one proxy. Its only state: the readable calls (by engine session)
 * whose result carries the note that their reply's other call didn't run. The note stays on that result in every later
 * request of the chat, so the history the model reads (and its cache) doesn't change under it.
 */
export class UnreadableCalls {
  private readonly noted = new Set<string>();

  /** The request with the note on each tool result whose reply also had an unreadable call; undefined: unchanged. */
  withNotes(body: Record<string, unknown>, session: string): Record<string, unknown> | undefined {
    if (!session || !this.noted.size || !Array.isArray(body.messages)) return undefined;
    let changed = false;
    const messages = (body.messages as Message[]).map((m) => {
      if (m.role !== "tool" || !m.tool_call_id || !this.noted.has(`${session}\n${m.tool_call_id}`)) return m;
      changed = true;
      return withNote(m, SKIPPED_NOTE);
    });
    return changed ? { ...body, messages } : undefined;
  }

  private remember(session: string, ids: string[]) {
    // Without the engine's session, a result can't be told from another chat's: no note.
    if (!session) return;
    for (const id of ids) this.noted.add(`${session}\n${id}`);
    // Only the latest are kept: an older chat's result loses its note (its cache is read once more).
    for (const key of this.noted) if (this.noted.size > 512) this.noted.delete(key);
  }

  /** The model's answer to `body` (which offers `offered`), with unreadable call markup handled. */
  async answer(
    res: Response,
    body: Record<string, unknown>,
    offered: Set<string>,
    deps: UnreadableDeps,
    signal: AbortSignal,
    session = "",
  ): Promise<Response> {
    if (!res.ok || !res.body) return res;
    const type = res.headers.get("content-type") ?? "";
    if (type.includes("text/event-stream")) return this.stream(res, body, offered, deps, signal, session);
    if (!type.includes("json")) return res;
    return this.whole(res, body, offered, deps, signal, session, 1);
  }

  private async whole(
    res: Response,
    body: Record<string, unknown>,
    offered: Set<string>,
    deps: UnreadableDeps,
    signal: AbortSignal,
    session: string,
    attempt: number,
  ): Promise<Response> {
    const text = await res.text();
    const headers = new Headers(res.headers);
    headers.delete("content-length");
    const same = () => new Response(text, { status: res.status, headers });
    let whole: { choices?: Choice[]; usage?: Usage };
    try {
      whole = JSON.parse(text);
    } catch {
      return same();
    }
    const message = whole.choices?.[0]?.message;
    if (attempt === 1 && deps.cutoff && onlyThought(whole.choices?.[0]?.finish_reason, message?.content, message?.tool_calls)) {
      const count = () => whole.usage && deps.counted?.(String(body.model ?? ""), whole.usage);
      let next: Response;
      try {
        const least = await untilStopped(deps.cutoff(body), signal);
        if (signal.aborted) throw signal.reason;
        if (!least) return same();
        log.warn("a reply only thought until its output limit: asked again, thinking least");
        next = await deps.again(JSON.stringify(least), signal);
      } catch (err) {
        if (!signal.aborted) return same();
        // Stopped: the first answer never reached OpenCode, so its tokens count here.
        count();
        throw err;
      }
      // Refused (fields the engine doesn't take): the first answer, as it came.
      if (!next.ok || !next.body || !(next.headers.get("content-type") ?? "").includes("json")) {
        await next.body?.cancel().catch(() => {});
        return same();
      }
      count();
      return this.whole(next, body, offered, deps, signal, session, attempt + 1);
    }
    const content = typeof message?.content === "string" ? message.content : "";
    const at = holdFrom(content, 0, offered);
    if (!isUnreadableCall(content.slice(at), offered, !content.slice(0, at).trim())) return same();
    const calls = message!.tool_calls ?? [];
    if (calls.length) {
      this.remember(
        session,
        calls.map((c) => c.id).filter((id): id is string => !!id),
      );
      message!.content = content.slice(0, at).trimEnd() || null;
      return new Response(JSON.stringify(whole), { status: res.status, headers });
    }
    if (whole.usage) deps.counted?.(String(body.model ?? ""), whole.usage);
    if (attempt > 1) return unreadable();
    let next: Response;
    try {
      next = await deps.again(JSON.stringify(retryBody(body, missingTools(content.slice(at), offered))), signal);
    } catch (err) {
      if (signal.aborted) throw err;
      return unreadable();
    }
    if (!next.ok || !next.body || !(next.headers.get("content-type") ?? "").includes("json")) return next;
    return this.whole(next, body, offered, deps, signal, session, attempt + 1);
  }

  private stream(
    first: Response,
    body: Record<string, unknown>,
    offered: Set<string>,
    deps: UnreadableDeps,
    outer: AbortSignal,
    session: string,
  ): Response {
    const encoder = new TextEncoder();
    const stop = new AbortController();
    const gone = () => stop.abort(outer.reason);
    if (outer.aborted) gone();
    else outer.addEventListener("abort", gone, { once: true });
    let reader = first.body!.getReader();
    let decoder = new TextDecoder();
    let buffer = "";
    let attempt = 1;
    // This attempt's content, how much of it went out, whether it made a readable call (and their ids), and whether
    // its end was handled.
    let text = "";
    let shown = 0;
    let called = false;
    let calls: string[] = [];
    // The latest event's id, model and so on: text released at the end goes out as one of them.
    let meta: Record<string, unknown> = {};
    let ended = false;
    // The names the dropped reply's markup gave that weren't offered (for the retry's note).
    let missing: string[] = [];
    // A reply dropped for a retry: the rest of its events are read (for its usage), not sent.
    let dropping = false;
    let dropped: Usage | undefined;
    let finished = false;
    // The first reply's events while it has nothing but thinking (and whitespace): held back until text or a call
    // comes (then sent, in order), or dropped when it ends at the output limit (asked again, thinking least).
    let holding = !!deps.cutoff;
    let heldOut = "";
    let finish: unknown;
    let usage: Usage | undefined;
    let cutOff = false;
    // That reply, kept whole until its retry is accepted: if the engine refuses the retry, it goes on as it came.
    let kept = "";
    const sseEvent = (chunk: unknown) => `data: ${JSON.stringify(chunk)}\n\n`;

    /** The held text, once the content is whole: shown, dropped, or the reason to ask again. */
    const end = (template: Chunk): { out: string; retry: boolean } => {
      ended = true;
      const held = text.slice(shown);
      if (!held) return { out: "", retry: false };
      if (!isUnreadableCall(held, offered, !text.slice(0, shown).trim())) {
        shown = text.length;
        const { usage: _, choices: __, ...own } = template;
        return {
          out: sseEvent({ ...meta, ...own, choices: [{ index: 0, delta: { content: held }, finish_reason: null }] }),
          retry: false,
        };
      }
      shown = text.length;
      // A readable call already went out: it runs, and the model hears of the other with its result.
      if (called) {
        this.remember(session, calls);
        return { out: "", retry: false };
      }
      missing = missingTools(held, offered);
      return { out: "", retry: true };
    };

    /** One event of the current attempt: what goes out (possibly nothing), and whether to ask again after it. */
    const event = (raw: string): { out: string; retry: boolean } => {
      if (!holding) return step(raw);
      finish = undefined;
      const r = step(raw);
      // Unreadable markup: asked again for that (its thinking goes with it).
      if (r.retry || dropping) {
        holding = false;
        heldOut = "";
        return r;
      }
      if (called || text.trim() || (ended && !onlyThought(finish, text, []))) return { out: release() + r.out, retry: false };
      if (ended) {
        holding = false;
        kept = heldOut + r.out;
        heldOut = "";
        cutOff = true;
        dropping = true;
        dropped = usage;
        return { out: "", retry: true };
      }
      heldOut += r.out;
      if (r.out) deps.alive?.();
      return { out: "", retry: false };
    };

    /** The held events, sent now: the reply wrote something, or ended otherwise. */
    const release = (): string => {
      holding = false;
      const out = heldOut;
      heldOut = "";
      return out;
    };

    const step = (raw: string): { out: string; retry: boolean } => {
      const data = raw
        .split(/\r?\n/)
        .filter((l) => l.startsWith("data:"))
        .map((l) => l.slice(5).trimStart())
        .join("\n");
      if (dropping) {
        if (cutOff) kept += `${raw}\n\n`;
        if (data && data !== "[DONE]")
          try {
            dropped = (JSON.parse(data) as Chunk).usage ?? dropped;
          } catch {
            // Not an event we read: nothing to count.
          }
        return { out: "", retry: false };
      }
      if (!data) return { out: `${raw}\n\n`, retry: false };
      if (data === "[DONE]") {
        if (!ended) {
          const r = end({});
          if (r.retry) {
            dropping = true;
            return r;
          }
          return { out: `${r.out}${raw}\n\n`, retry: false };
        }
        return { out: `${raw}\n\n`, retry: false };
      }
      let chunk: Chunk;
      try {
        chunk = JSON.parse(data) as Chunk;
      } catch {
        return { out: `${raw}\n\n`, retry: false };
      }
      meta = Object.fromEntries(Object.entries(chunk).filter(([k]) => ["id", "object", "created", "model"].includes(k)));
      const choice = chunk.choices?.[0];
      if (chunk.usage) usage = chunk.usage;
      if (choice?.finish_reason) finish = choice.finish_reason;
      let out = "";
      let changed = false;
      if (choice?.delta) {
        for (const c of choice.delta.tool_calls ?? []) {
          called = true;
          if (c.id) calls.push(c.id);
        }
        if (typeof choice.delta.content === "string" && choice.delta.content) {
          text += choice.delta.content;
          const until = holdFrom(text, shown, offered);
          changed = until !== text.length || shown !== text.length - choice.delta.content.length;
          choice.delta.content = text.slice(shown, until);
          shown = until;
        }
      }
      // Nothing held, nothing changed: the event as it came.
      if (!changed && shown === text.length) {
        if (choice?.finish_reason) ended = true;
        return { out: `${raw}\n\n`, retry: false };
      }
      if (choice?.finish_reason) {
        // The content is whole: the delta goes first, then the held text (or not), then the finish.
        const { finish_reason, ...rest } = choice;
        const keep = (rest.delta && Object.values(rest.delta).some((v) => v !== "" && v != null)) || false;
        if (keep) out += sseEvent({ ...chunk, usage: undefined, choices: [{ ...rest, finish_reason: null }] });
        const r = end(chunk);
        if (r.retry) {
          dropping = true;
          dropped = chunk.usage ?? dropped;
          return r;
        }
        out += r.out + sseEvent({ ...chunk, choices: [{ index: choice.index ?? 0, delta: {}, finish_reason }] });
        return { out, retry: false };
      }
      // A delta whose only text is now held goes out later, or not at all.
      if (
        choice?.delta?.content === "" &&
        !chunk.usage &&
        Object.entries(choice.delta).every(([k, v]) => k === "content" || v == null || v === "")
      )
        return { out: "", retry: false };
      return { out: sseEvent(chunk), retry: false };
    };

    /** The next attempt, its events read from here on; or, after the second, the plain error. */
    const retry = async (): Promise<string> => {
      // A reply cut off while thinking counts here once it's dropped for good (its retry accepted, or Stop); when it goes
      // on as it came, OpenCode counts it.
      const usage = dropped;
      const cut = cutOff;
      cutOff = false;
      const count = () => usage && deps.counted?.(String(body.model ?? ""), usage);
      if (!cut) count();
      dropped = undefined;
      await reader.cancel().catch(() => {});
      const stopped = () => (cut && count(), "");
      if (attempt > 1) return errorEvent(UNREADABLE_ERROR);
      if (stop.signal.aborted) return stopped();
      let next: Response;
      try {
        const least = cut ? await untilStopped(deps.cutoff!(body), stop.signal) : undefined;
        if (stop.signal.aborted) return stopped();
        // Not one the model thinks less with: the first reply, as it came.
        if (cut && !least) {
          log.warn("a reply only thought until its output limit: passed on (this model doesn't think less on a retry)");
          return kept || DONE;
        }
        if (cut) log.warn("a reply only thought until its output limit: asked again, thinking least");
        attempt++;
        next = await deps.again(JSON.stringify(least ?? retryBody(body, missing)), stop.signal);
      } catch {
        if (stop.signal.aborted) return stopped();
        return cut ? kept || DONE : errorEvent(UNREADABLE_ERROR);
      }
      if (stop.signal.aborted) {
        await next.body?.cancel().catch(() => {});
        return stopped();
      }
      if (!next.ok || !next.body || !(next.headers.get("content-type") ?? "").includes("text/event-stream")) {
        // The engine refused the retry's fields: the first reply, as it came.
        if (cut) {
          log.warn("the engine refused the retry thinking least: the first reply passed on", { status: next.status });
          await next.body?.cancel().catch(() => {});
          return kept || DONE;
        }
        const message = await next.text().then(errorMessage, () => undefined);
        return errorEvent(message ?? UNREADABLE_ERROR);
      }
      if (cut) count();
      reader = next.body.getReader();
      decoder = new TextDecoder();
      buffer = "";
      text = "";
      shown = 0;
      called = false;
      calls = [];
      ended = false;
      dropping = false;
      return "";
    };

    const body$ = new ReadableStream<Uint8Array>({
      async pull(controller) {
        for (;;) {
          if (finished) return controller.close();
          let read: { done: boolean; value?: Uint8Array };
          try {
            read = await reader.read();
          } catch (err) {
            if (stop.signal.aborted) return controller.close();
            return controller.error(err);
          }
          let out = "";
          let again = false;
          if (read.done) {
            const rest = buffer + decoder.decode();
            buffer = "";
            if (rest.trim()) {
              const r = event(rest.replace(/\s+$/, ""));
              out += r.out;
              again ||= r.retry;
            }
            if (!dropping && !ended && !again) {
              const r = end({});
              out += r.out;
              again ||= r.retry;
            }
            // Ended without a finish: what was held goes out as it came.
            if (holding && !again && !dropping) out = release() + out;
            if (!again && !dropping) finished = true;
            if (dropping && !again) again = true;
          } else {
            buffer += decoder.decode(read.value!, { stream: true });
            for (let at = buffer.search(/\r?\n\r?\n/); at >= 0; at = buffer.search(/\r?\n\r?\n/)) {
              const sep = buffer.slice(at).match(/^\r?\n\r?\n/)![0];
              const r = event(buffer.slice(0, at));
              buffer = buffer.slice(at + sep.length);
              out += r.out;
              if (r.retry) again = true;
            }
          }
          // A dropped reply is read to its end (its usage) before asking again.
          if (again && !read.done) {
            if (out) controller.enqueue(encoder.encode(out));
            continue;
          }
          if (again) {
            const tail = await retry();
            out += tail;
            if (tail || stop.signal.aborted) finished = true;
          }
          if (out) {
            controller.enqueue(encoder.encode(out));
            return;
          }
          if (finished) return controller.close();
        }
      },
      cancel: async (reason) => {
        stop.abort(reason);
        await reader.cancel(reason).catch(() => {});
      },
    });
    const headers = new Headers(first.headers);
    headers.delete("content-length");
    return new Response(body$, { status: first.status, headers });
  }
}

/** The answer a whole (non-streamed) call gets after a second unreadable reply. */
function unreadable(): Response {
  return Response.json({ type: "error", error: { type: "api_error", message: UNREADABLE_ERROR } }, { status: 502 });
}

const DONE = "data: [DONE]\n\n";

/** `value`, or undefined as soon as `signal` stops (Stop isn't held up by a slow check). */
function untilStopped<T>(value: T | Promise<T>, signal: AbortSignal): Promise<T | undefined> {
  if (signal.aborted) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    const stop = () => resolve(undefined);
    signal.addEventListener("abort", stop, { once: true });
    Promise.resolve(value).then(
      (v) => (signal.removeEventListener("abort", stop), resolve(v)),
      (err: unknown) => (signal.removeEventListener("abort", stop), reject(err)),
    );
  });
}

/** An error event in the stream, as OpenAI-compatible clients read one; the answer ends after it. */
function errorEvent(message: string): string {
  return `data: ${JSON.stringify({ error: { message, type: "api_error" } })}\n\n`;
}

function errorMessage(text: string): string | undefined {
  try {
    const e = (JSON.parse(text) as { error?: { message?: unknown } }).error?.message;
    return typeof e === "string" ? e : undefined;
  } catch {
    return undefined;
  }
}

/** A dropped reply's usage (OpenAI's fields) in the keys OpenCode reports a call's tokens with. */
export function usageOf(u: Record<string, unknown>): Record<string, number> {
  const n = (v: unknown) => (typeof v === "number" && v >= 0 ? v : 0);
  const cached = n((u.prompt_tokens_details as Record<string, unknown> | undefined)?.cached_tokens);
  const reasoning = n((u.completion_tokens_details as Record<string, unknown> | undefined)?.reasoning_tokens);
  return {
    input: Math.max(0, n(u.prompt_tokens) - cached),
    output: Math.max(0, n(u.completion_tokens) - reasoning),
    reasoning,
    cache_read_input_tokens: cached,
  };
}
