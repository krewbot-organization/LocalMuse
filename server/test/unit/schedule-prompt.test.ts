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
    expect(calls.map((c) => c.kind)).toEqual(["reminder", "task", "reminder"]);
    for (const c of calls) expect(z.object(create.input).safeParse(c).success).toBe(true);
    // First, its own call as a reminder: the same title and timing, ready to send.
    expect(calls[0]).toEqual({ kind: "reminder", title: "Check the mail", cron: "0 9 * * *" });
    expect(calls[1]!.prompt).toBeString();
  }
  // Both missing: one refusal names both.
  const both = (await run({ kind: "task", title: "Check the mail" })) as { text: string };
  expect(both.text).toStartWith("A task needs `prompt`, what to do when it runs, and exactly one of `at` or `cron`.");
  expect(examples(both.text).map((c) => c.kind)).toEqual(["task", "reminder"]);
  // A one-time one: its own call as a reminder keeps `at`.
  const once = (await run({ kind: "task", title: "Call back", at: "2027-01-05T09:30" })) as { text: string };
  expect(examples(once.text)[0]).toEqual({ kind: "reminder", title: "Call back", at: "2027-01-05T09:30" });
});

test("update_schedule: emptying a task's prompt is refused with what to do", async () => {
  const update = scheduleTools({ get: () => ({ kind: "task" }) } as never).find((t) => t.name === "update_schedule")!;
  const r = await update.handler({ chatId: "c", timeZone: "UTC" } as McpCallContext, { id: "s1", prompt: " " } as never);
  expect(r).toEqual({ text: "A task keeps a prompt: give the new one in full, or leave `prompt` out to keep it as it is.", isError: true });
});

test("no time, or both: the refusal shows whole calls too", async () => {
  for (const when of [{}, { at: "2027-01-05T09:30", cron: "0 9 * * *" }]) {
    const r = (await run({ kind: "reminder", title: "Call back", ...when })) as { text: string; isError?: boolean };
    expect(r.isError).toBe(true);
    expect(r.text).toStartWith("Give exactly one of `at` (one time) or `cron` (recurring).");
    expect(examples(r.text)).toHaveLength(2);
  }
});
