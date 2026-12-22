// A watch for "tell me when it happens" has to keep checking until it does, often enough for the news to matter: a small
// model made a one-time check, or one a day for something that mattered by the hour. One-time
// checks stay allowed ("check the price tomorrow at 9" is one).
import { expect, test } from "bun:test";
import { z } from "zod";
import { scheduleTools } from "../../src/mcp/tools/schedules.ts";

test("create_schedule says a watch repeats often enough, every hour or two for something due today", () => {
  const create = scheduleTools({} as never).find((t) => t.name === "create_schedule")!;
  const watch = z.toJSONSchema(z.object(create.input)) as unknown as { properties: { watch: { description: string } } };
  expect(watch.properties.watch.description).toContain("often enough that the news is still useful");
  expect(watch.properties.watch.description).toContain("every hour or two");
  expect(create.description).toContain("a watch that tracks something");
});

// A watch checks any day, not office hours only, unless the user said so; one waiting on several replies reports once
// all have answered, whatever each said.
test("the watch hint: any day, not office hours, and several replies are reported once all have answered", () => {
  const create = scheduleTools({} as never).find((t) => t.name === "create_schedule")!;
  const watch = z.toJSONSchema(z.object(create.input)) as unknown as {
    properties: Record<"watch" | "endsWhenFound", { description: string }>;
  };
  expect(watch.properties.watch.description).toContain("every day, not office hours only, unless the user said so");
  expect(watch.properties.endsWhenFound.description).toContain("reports once all have answered, whatever they said");
});

// Watches that ended at their first report missed the later change or reply: a watch runs until stopped, and only a
// one-time "tell me when X" ends once found. Its own run doesn't delete it.
test("the watch hints: running until stopped by default, an end given as `until`, one-time watches flagged", () => {
  const tools = scheduleTools({} as never);
  for (const name of ["create_schedule", "update_schedule"]) {
    const input = tools.find((t) => t.name === name)!.input;
    const { properties } = z.toJSONSchema(z.object(input)) as unknown as { properties: Record<string, { description: string }> };
    expect(properties.ongoing).toBeUndefined();
    expect(properties.watch!.description).toContain("it keeps running after a report, until stopped or past its `until`");
    expect(properties.until!.description).toContain("when it ends by itself, if the user gave an end");
    expect(properties.watch!.description).not.toMatch(/delete it|ends once it reports/);
    expect(properties.endsWhenFound!.description).toContain('only for a one-time "tell me when X"');
    expect(properties.endsWhenFound!.description).toContain("Not when more can follow (news, a price, every reply)");
  }
});

// Asked to say when someone answered, the agent said it could only look when asked.
test('"tell me when X answers" always makes a scheduled check, the kind that ends once found', () => {
  const create = scheduleTools({} as never).find((t) => t.name === "create_schedule")!;
  expect(create.description).toContain('"Tell me when X answers" always makes one: never say you can only check when asked.');
  const { properties } = z.toJSONSchema(z.object(create.input)) as unknown as { properties: Record<string, { description: string }> };
  expect(properties.endsWhenFound!.description).toContain('"tell me when X" (X answers, it ships');
});
