// A rule said once that sets a time or an amount from something else was never stored, and left out of later summaries:
// when that changed, the result couldn't be worked out again. The after-chat memory pass and the summary note keep it.
import { expect, test } from "bun:test";
import { MemoryPass } from "../../src/memory/pass.ts";
import { LOCAL_SUMMARY_NOTE, SUMMARY_NOTE } from "../../src/runtime/stable-request.ts";

test("the summary notes and the memory pass keep a relative rule itself, not only its result", () => {
  for (const note of [SUMMARY_NOTE, LOCAL_SUMMARY_NOTE]) {
    expect(note).toContain('("one bottle for every four people") as the rule itself, not only what it works out to now');
  }
  const wiki = { indexLines: () => [], read: () => "" };
  const pass = Object.assign(Object.create(MemoryPass.prototype), { d: { wiki, timeZone: () => "UTC" } }) as {
    prompt(m: unknown[]): string;
  };
  expect(pass.prompt([]).replace(/\s+/g, " ")).toContain(
    '("one bottle for every four people") is a fact, even for one occasion: keep the rule itself, not only what it works out to now',
  );
});
