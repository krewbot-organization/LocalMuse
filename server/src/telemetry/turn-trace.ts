// One turn as a Langfuse trace (design §21): an `agent` observation whose input is what the user (or the
// background pass) asked and whose output is the reply, with a `generation` per model call (model, tokens, cost,
// timing) and a `tool` per tool call, all nested under it. Trace-level attributes (the chat as the session,
// tags, metadata) are propagated to every observation, so Langfuse's per-session and per-tag totals see them all.
//
// Engine-neutral: both engines report through the TurnSink. Children are created in the turn's own context, which
// matters for OpenCode, whose events arrive on a listener outside it.
import { context, type Context } from "@opentelemetry/api";
import { propagateAttributes, startActiveObservation, startObservation, type LangfuseAgent, type LangfuseTool } from "@langfuse/tracing";
import type { Generation, TurnSink } from "../runtime/types.ts";
import type { Telemetry } from "./telemetry.ts";

export interface TurnTraceInfo {
  /** The trace's name: what kind of turn (chat-turn, check-in, news-pass, …). */
  name: string;
  /** Langfuse's session: the chat (none for a background pass). */
  sessionId?: string;
  /** What was asked: the user's message(s), or the pass's prompt. */
  input: unknown;
  tags: string[];
  metadata: Record<string, string>;
}

/** The longest text kept in a tool's input or output: a whole web page or mailbox adds cost, not insight. */
const MAX_TOOL_TEXT = 4000;

const clip = (s: string) => (s.length > MAX_TOOL_TEXT ? `${s.slice(0, MAX_TOOL_TEXT)}… (${s.length - MAX_TOOL_TEXT} more characters)` : s);

function clipValue(v: unknown): unknown {
  if (typeof v === "string") return clip(v);
  const json = JSON.stringify(v);
  return json && json.length > MAX_TOOL_TEXT ? clip(json) : v;
}

/**
 * Runs `fn` (the engine's turn) inside the turn's trace, when telemetry is on; `fn` gets the sink to give the
 * engine, which also records tools and model calls. `output` reads the reply once the turn is over.
 */
export async function traced<T>(
  telemetry: Telemetry | undefined,
  info: TurnTraceInfo,
  sink: TurnSink,
  fn: (sink: TurnSink) => Promise<T>,
  output: (result: T) => { text: string; error?: string },
): Promise<T> {
  if (!telemetry?.enabled) return fn(sink);
  return startActiveObservation(
    info.name,
    (agent) =>
      propagateAttributes(
        { ...(info.sessionId ? { sessionId: info.sessionId } : {}), tags: info.tags, metadata: info.metadata, traceName: info.name },
        async () => {
          agent.update({ input: info.input });
          const recorder = new Recorder(agent, context.active(), info.input);
          try {
            const result = await fn(recorder.wrap(sink));
            const out = output(result);
            agent.update({ output: out.text, ...(out.error ? { level: "ERROR" as const, statusMessage: out.error } : {}) });
            return result;
          } catch (err) {
            agent.update({ level: "ERROR", statusMessage: err instanceof Error ? err.message : String(err) });
            throw err;
          } finally {
            recorder.endOpenTools();
          }
        },
      ),
    { asType: "agent" },
  );
}

/** Tools and model calls as children of the turn's observation, made in the turn's context. */
class Recorder {
  private tools = new Map<string, LangfuseTool>();
  /**
   * What the next model call gets that the previous one didn't, as role-labeled messages (the form Langfuse renders
   * as a conversation): the user's message for the first, then the results of the tools the last one called.
   */
  private news: Array<Record<string, unknown>>;

  constructor(
    private readonly agent: LangfuseAgent,
    private readonly ctx: Context,
    asked: unknown,
  ) {
    this.news = [{ role: "user", content: asked }];
  }

  wrap(sink: TurnSink): TurnSink {
    return {
      ...sink,
      toolStarted: (t) => {
        this.within(() =>
          this.tools.set(t.toolCallId, this.agent.startObservation(t.rawName, { input: clipValue(t.input) }, { asType: "tool" })),
        );
        sink.toolStarted(t);
      },
      toolFinished: (t) => {
        this.news.push({ role: "tool", tool_call_id: t.toolCallId, content: clip(t.output) });
        const tool = this.tools.get(t.toolCallId);
        if (tool) {
          tool.update({ output: clip(t.output), ...(t.ok ? {} : { level: "ERROR" as const }) });
          tool.end();
          this.tools.delete(t.toolCallId);
        }
        sink.toolFinished(t);
      },
      generation: (g) => {
        this.generation(g);
        sink.generation?.(g);
      },
    };
  }

  private within(fn: () => void) {
    context.with(this.ctx, fn);
  }

  private generation(g: Generation) {
    this.within(() => {
      // Its real start (and end, below): Langfuse's latency and time to first token come from these.
      // Results of this call's own tools belong to the next call. OpenCode reports a call only once its tools have
      // run, so they can already be here: kept back for the next one.
      const own = new Set(g.toolCalls.map((c) => c.id));
      const ownResult = (m: Record<string, unknown>) => m.role === "tool" && own.has(m.tool_call_id as string);
      const input = this.news.filter((m) => !ownResult(m));
      this.news = this.news.filter(ownResult);
      const gen = startObservation(
        "call-model",
        {
          model: g.model,
          usageDetails: g.usage,
          ...(g.costUsd !== undefined ? { costDetails: { total: g.costUsd } } : {}),
          ...(g.firstTokenAt ? { completionStartTime: g.firstTokenAt } : {}),
          input,
          // The assistant's message: what it said, its thinking, and its tool calls (their ids match the results).
          output: {
            role: "assistant",
            content: g.text,
            ...(g.thinking ? { reasoning: g.thinking } : {}),
            ...(g.toolCalls.length
              ? { tool_calls: g.toolCalls.map((c) => ({ id: c.id, type: "function", function: { name: c.name } })) }
              : {}),
          },
          ...(g.stopReason ? { metadata: { stopReason: g.stopReason } } : {}),
        },
        { asType: "generation", startTime: g.startedAt, parentSpanContext: this.agent.otelSpan.spanContext() },
      );
      gen.end(g.endedAt);
    });
  }

  /** A turn cut off mid-tool still closes its tools, so the trace isn't left with open spans. */
  endOpenTools() {
    for (const tool of this.tools.values()) {
      tool.update({ level: "WARNING", statusMessage: "The turn ended before this tool finished" });
      tool.end();
    }
    this.tools.clear();
  }
}
