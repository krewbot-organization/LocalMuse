// create_schedule's schema can't require `prompt` for tasks only (no provider takes a choice of shapes at the top of a
// tool's input), and a model left it out call after call. The description says it, and the refusal shows whole calls
// that are themselves valid, so the next call has everything.
import { expect, test } from "bun:test";
import { z } from "zod";
import type { McpCallContext } from "../../src/mcp/endpoint.ts";
import { scheduleTools } from "../../src/mcp/tools/schedules.ts";

const create = scheduleTools({} as never).find((t) => t.name === "create_schedule")!;
const run = (args: Record<string, unknown>) => create.handler({ chatId: "c", timeZone: "UTC" } as McpCallContext, args as never);
const examples = (text: string) => [...text.matchAll(/\{[^{}]*\}/g)].map((m) => JSON.parse(m[0]) as Record<string, unknown>);

test("a task without a prompt is refused with whole calls, each valid for the tool", async () => {
  expect(create.description).toContain("for a task its `prompt`");
  for (const prompt of [undefined, "  "]) {
    const r = (await run({ kind: "task", title: "Check the mail", cron: "0 9 * * *", prompt })) as { text: string; isError?: boolean };
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("A task needs `prompt`");
    const calls = examples(r.text);
    expect(calls.map((c) => c.kind)).toEqual(["task", "reminder"]);
    for (const c of calls) expect(z.object(create.input).safeParse(c).success).toBe(true);
    expect(calls[0]!.prompt).toBeString();
  }
  // Both missing: one refusal names both.
  const both = (await run({ kind: "task", title: "Check the mail" })) as { text: string };
  expect(both.text).toStartWith("A task needs `prompt`, what to do when it runs, and exactly one of `at` or `cron`.");
});

test("no time, or both: the refusal shows whole calls too", async () => {
  for (const when of [{}, { at: "2027-01-05T09:30", cron: "0 9 * * *" }]) {
    const r = (await run({ kind: "reminder", title: "Call back", ...when })) as { text: string; isError?: boolean };
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("Give exactly one of `at` (one time) or `cron` (recurring).");
    expect(examples(r.text)).toHaveLength(2);
  }
});
