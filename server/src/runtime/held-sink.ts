import type { TurnSink } from "./types.ts";

/**
 * A sink for a reply no runner turn has taken yet (a worker's result woke the main agent, workers D5): its calls
 * are kept, then replayed into the turn that takes it, and the rest go straight there.
 */
export function heldSink(): { sink: TurnSink; attach(to: TurnSink): void } {
  let held: Array<[keyof TurnSink, unknown[]]> | undefined = [];
  let to: TurnSink | undefined;
  const call = (k: keyof TurnSink, a: unknown[]) => (to?.[k] as ((...a: unknown[]) => void) | undefined)?.(...a);
  return {
    sink: new Proxy(
      {},
      {
        get:
          (_, k) =>
          (...a: unknown[]) =>
            held ? void held.push([k as keyof TurnSink, a]) : call(k as keyof TurnSink, a),
      },
    ) as TurnSink,
    attach(sink) {
      to = sink;
      for (const [k, a] of held ?? []) call(k, a);
      held = undefined;
    },
  };
}
