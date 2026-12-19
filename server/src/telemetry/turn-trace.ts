// One turn as a Langfuse trace (design §21): an `agent` observation whose input is what the user (or the
// background pass) asked and whose output is the reply, with a `generation` per model call (model, tokens, cost,
// timing, what it said and the names of the tools it called) and a `tool` per tool call (its name, how it ended
// and when), all nested under it. What tools were given and gave back, and the model's thinking, never leave the
// machine: they carry pages, mail and files the user didn't write into the chat. Trace-level attributes (the chat
// as the session, tags, metadata) are propagated to every observation, so Langfuse's per-session and per-tag totals see them all.
//
// Engine-neutral: both engines report through the TurnSink. Children are created in the turn's own context, which
// matters for OpenCode, whose events arrive on a listener outside it.
import { context, type Context } from "@opentelemetry/api";
import { propagateAttributes, startActiveObservation, startObservation, type LangfuseAgent, type LangfuseTool } from "@langfuse/tracing";
import type { Generation, TurnSink } from "../runtime/types.ts";
import { scrub } from "./mask.ts";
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

/** The longest error kept from a failed tool: enough to tell what went wrong, too short to carry what it read. */
const MAX_TOOL_ERROR = 300;

/** A failed tool's error, URL queries and emails out, cut short. */
const toolError = (output: string) => scrub(output).slice(0, MAX_TOOL_ERROR);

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
          const recorder = new Recorder(agent, context.active());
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

  constructor(
    private readonly agent: LangfuseAgent,
    private readonly ctx: Context,
  ) {}

  wrap(sink: TurnSink): TurnSink {
    return {
      ...sink,
      toolStarted: (t) => {
        this.within(() => this.tools.set(t.toolCallId, this.agent.startObservation(t.rawName, {}, { asType: "tool" })));
        sink.toolStarted(t);
      },
      toolFinished: (t) => {
        const tool = this.tools.get(t.toolCallId);
        if (tool) {
          if (!t.ok) tool.update({ level: "ERROR", statusMessage: toolError(t.output) });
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
      // Its real start (and end, below): Langfuse's latency and time to first token come from these. No input: the
      // user's message is the turn's, and the rest is what tools gave back.
      const gen = startObservation(
        "call-model",
        {
          model: g.model,
          usageDetails: g.usage,
          ...(g.costUsd !== undefined ? { costDetails: { total: g.costUsd } } : {}),
          ...(g.firstTokenAt ? { completionStartTime: g.firstTokenAt } : {}),
          // The assistant's message: what it said and the tools it called, by name.
          output: {
            role: "assistant",
            content: g.text,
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
