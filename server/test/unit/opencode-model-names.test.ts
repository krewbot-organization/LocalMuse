import { expect, test } from "bun:test";
import { distinctNames } from "../../src/runtime/opencode/opencode-engine.ts";

test("each version of a ChatGPT model is its own menu entry, with a name of its own (seen 2026-12-02: 'GPT-6.2 Sol' three times)", () => {
  expect(
    distinctNames([
      { id: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
      { id: "gpt-6.2-sol-fast", name: "GPT-6.2 Sol" },
      { id: "gpt-6.2-sol-pro", name: "GPT-6.2 Sol Pro" },
      { id: "gpt-6.2-sol", name: "GPT-6.2 Sol" },
      { id: "gpt-6.1-terra", name: "GPT-6.1 Terra" },
    ]),
  ).toEqual([
    { id: "gpt-6.2-sol", name: "GPT-6.2 Sol (gpt-6.2-sol)" },
    { id: "gpt-6.2-sol-fast", name: "GPT-6.2 Sol (gpt-6.2-sol-fast)" },
    { id: "gpt-6.2-sol-pro", name: "GPT-6.2 Sol Pro" },
    { id: "gpt-6.1-terra", name: "GPT-6.1 Terra" },
  ]);
});
