// Wrong argument names (runtime/tool-args.ts, mcp/endpoint.ts invalidArgs): the answer names what was sent that the
// tool doesn't take, the likely right name, what's missing, and every name the tool takes.
import { expect, test } from "bun:test";
import { z } from "zod";
import { invalidArgs } from "../../src/mcp/endpoint.ts";
import { argNamesProblem, OPENCODE_TOOL_ARGS } from "../../src/runtime/tool-args.ts";

test("a wrong name for a required argument names it, the right one, and what the tool takes", () => {
  const text = argNamesProblem("read", { file_path: "/a/b.txt" }, OPENCODE_TOOL_ARGS.read!)!;
  expect(text).toContain("- file_path: read has no argument by that name; use path.");
  expect(text).toContain("- path: required, and missing.");
  expect(text).toContain("read takes: path (required), offset, limit.");
  // The only unknown and the only missing one: that's the pair.
  expect(argNamesProblem("read", { file: "/a" }, OPENCODE_TOOL_ARGS.read!)).toContain("file: read has no argument by that name; use path.");
});

test("an extra name with every required one there isn't a problem", () => {
  expect(argNamesProblem("read", { path: "/a", file_path: "/a" }, OPENCODE_TOOL_ARGS.read!)).toBeUndefined();
});

test("one of our tools missing an argument says what that argument is", () => {
  const input = { browser: z.string().describe("The browser's id, from browser_open."), ref: z.string(), intent: z.string().optional() };
  const parsed = z.object(input).safeParse({ ref: "e1", tab: "1" });
  if (parsed.success) throw new Error("unreachable");
  const text = invalidArgs("browser_type", input, { ref: "e1", tab: "1" }, parsed.error);
  expect(text).toContain("- tab: browser_type has no argument by that name; use browser.");
  expect(text).toContain("- browser: required, and missing. The browser's id, from browser_open.");
  expect(text).toContain("browser_type takes: browser (required), ref (required), intent.");
  // A wrong type with every name right: the parser's own words.
  const typed = z.object(input).safeParse({ browser: 1, ref: "e1" });
  if (typed.success) throw new Error("unreachable");
  expect(invalidArgs("browser_type", input, { browser: 1, ref: "e1" }, typed.error)).toStartWith("Invalid arguments for browser_type:");
});
