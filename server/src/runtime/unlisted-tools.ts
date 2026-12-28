// A small tool list (the stable context, or only the core listed) leaves most of KrewBot's tools behind find_tools and
// run_tool. A model that calls one of them by name all the same would be told the tool doesn't exist, and gives up on
// something it could do. Its call goes through run_tool instead: the same tool, the same checks and approvals (the
// endpoint runs a run_tool call as the tool it names). Only a tool KrewBot has; anything else is left as the model sent it.
// find_tools and run_tool themselves can't go through run_tool: called without their prefix, they're renamed to the
// listed name.

/** The name OpenCode gives run_tool (our MCP server is "krewbot"). */
const RUN_TOOL = "krewbot_run_tool";

/** The tool names a chat-completions request offers, when one of them is run_tool; else undefined (nothing to reroute). */
export async function offeredTools(req: Request): Promise<Set<string> | undefined> {
  try {
    const body = (await req.clone().json()) as { tools?: Array<{ function?: { name?: unknown }; name?: unknown }> };
    const names = new Set((body.tools ?? []).map((t) => String(t.function?.name ?? t.name ?? "")));
    return names.has(RUN_TOOL) ? names : undefined;
  } catch {
    return undefined;
  }
}

/**
 * What a call must become: `listed`, find_tools or run_tool by the name it's offered as; `bare`, the tool a run_tool call
 * runs (as run_tool takes it). Undefined: the call stays as sent.
 */
function rerouted(name: unknown, offered: Set<string>, runs: (name: string) => boolean): { listed?: string; bare?: string } | undefined {
  if (typeof name !== "string" || !name || offered.has(name)) return undefined;
  const bare = name.replace(/^mcp__krewbot__/, "").replace(/^krewbot_/, "");
  if (bare === "run_tool" || bare === "find_tools") return offered.has(`krewbot_${bare}`) ? { listed: `krewbot_${bare}` } : undefined;
  return runs(bare) ? { bare } : undefined;
}

type ToolCallDelta = { index?: number; id?: string; type?: string; function?: { name?: string; arguments?: string } };
type Chunk = { choices?: Array<{ index?: number; delta?: { tool_calls?: ToolCallDelta[] }; finish_reason?: unknown }> };
type Whole = { choices?: Array<{ message?: { tool_calls?: ToolCallDelta[] } }> };

/**
 * The model's answer with each call to a tool it wasn't offered, that KrewBot has (`runs`, by its bare name), made a
 * run_tool call: { name, input: the call's arguments }. Streamed (server-sent events) or whole; any other answer passes
 * untouched.
 */
export async function rerouteUnlisted(res: Response, offered: Set<string>, runs: (name: string) => boolean): Promise<Response> {
  if (!res.ok || !res.body) return res;
  const type = res.headers.get("content-type") ?? "";
  if (type.includes("text/event-stream")) return rerouteStream(res, offered, runs);
  if (!type.includes("json")) return res;
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(
    ((text: string) => {
      try {
        const whole = JSON.parse(text) as Whole;
        let changed = false;
        for (const choice of whole.choices ?? [])
          for (const call of choice.message?.tool_calls ?? []) {
            const to = rerouted(call.function?.name, offered, runs);
            if (!to) continue;
            changed = true;
            if (to.listed) {
              call.function = { ...call.function, name: to.listed };
              continue;
            }
            const bare = to.bare!;
            let input: unknown = {};
            try {
              input = JSON.parse(call.function?.arguments || "{}");
            } catch {
              input = {};
            }
            call.function = { name: RUN_TOOL, arguments: JSON.stringify({ name: bare, input }) };
          }
        return changed ? JSON.stringify(whole) : text;
      } catch {
        return text;
      }
    })(await res.text()),
    { status: res.status, headers },
  );
}

/** The streamed answer, event by event: a rerouted call's arguments are wrapped as they come, closed before the answer ends. */
function rerouteStream(res: Response, offered: Set<string>, runs: (name: string) => boolean): Response {
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();
  // Per choice and call index: a call made run_tool, and whether any of its own arguments came.
  const open = new Map<string, { choice: number; index: number; any: boolean }>();
  let buffer = "";
  // The events that close the open calls, sent before the answer ends (its finish_reason, or [DONE]).
  const close = (template?: Chunk & Record<string, unknown>): string => {
    let out = "";
    for (const call of open.values()) {
      const chunk = {
        ...(template ? { id: template.id, object: template.object, created: template.created, model: template.model } : {}),
        choices: [{ index: call.choice, delta: { tool_calls: [{ index: call.index, function: { arguments: call.any ? "}" : "{}}" } }] } }],
      };
      out += `data: ${JSON.stringify(chunk)}\n\n`;
    }
    open.clear();
    return out;
  };
  const event = (raw: string): string => {
    const data = raw
      .split(/\r?\n/)
      .filter((l) => l.startsWith("data:"))
      .map((l) => l.slice(5).trimStart())
      .join("\n");
    if (!data) return raw;
    if (data === "[DONE]") return close() + raw;
    let chunk: Chunk & Record<string, unknown>;
    try {
      chunk = JSON.parse(data) as Chunk & Record<string, unknown>;
    } catch {
      return raw;
    }
    let changed = false;
    let finished = false;
    for (const choice of chunk.choices ?? []) {
      const c = choice.index ?? 0;
      for (const call of choice.delta?.tool_calls ?? []) {
        const key = `${c}:${call.index ?? 0}`;
        const to = rerouted(call.function?.name, offered, runs);
        if (to?.listed) {
          call.function = { ...call.function, name: to.listed };
          changed = true;
        } else if (to?.bare) {
          const bare = to.bare;
          const given = call.function?.arguments ?? "";
          call.function = { name: RUN_TOOL, arguments: `{"name":${JSON.stringify(bare)},"input":${given}` };
          open.set(key, { choice: c, index: call.index ?? 0, any: given.trim().length > 0 });
          changed = true;
        } else if (open.has(key) && call.function?.arguments) open.get(key)!.any ||= call.function.arguments.trim().length > 0;
      }
      if (choice.finish_reason) finished = true;
    }
    if (!finished || !open.size) return changed ? `data: ${JSON.stringify(chunk)}` : raw;
    // The answer ends here: this event's own deltas, then the open calls closed, then its finish_reason.
    const choices = chunk.choices ?? [];
    const { usage: _, ...rest } = chunk;
    const deltas = { ...rest, choices: choices.map((ch) => ({ ...ch, finish_reason: null })) };
    const end = { ...chunk, choices: choices.map((ch) => ({ index: ch.index ?? 0, delta: {}, finish_reason: ch.finish_reason })) };
    return `data: ${JSON.stringify(deltas)}\n\n${close(chunk)}data: ${JSON.stringify(end)}`;
  };
  const reader = res.body!.getReader();
  const body = new ReadableStream<Uint8Array>({
    // Reads until a whole event is in (or the answer ends): each pull hands on something.
    async pull(controller) {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          const rest = buffer + decoder.decode();
          buffer = "";
          const tail = (rest.trim() ? event(rest) : rest) + close();
          if (tail) controller.enqueue(encoder.encode(tail));
          controller.close();
          return;
        }
        buffer += decoder.decode(value, { stream: true });
        let out = "";
        for (let at = buffer.search(/\r?\n\r?\n/); at >= 0; at = buffer.search(/\r?\n\r?\n/)) {
          const sep = buffer.slice(at).match(/^\r?\n\r?\n/)![0];
          out += event(buffer.slice(0, at)) + sep;
          buffer = buffer.slice(at + sep.length);
        }
        if (out) return controller.enqueue(encoder.encode(out));
      }
    },
    cancel: (reason) => reader.cancel(reason),
  });
  const headers = new Headers(res.headers);
  headers.delete("content-length");
  return new Response(body, { status: res.status, headers });
}
