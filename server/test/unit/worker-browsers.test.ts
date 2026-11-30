// Browser slots for workers (workers D29): of the five, the workers' together leave one for the chats' own agents.
import { expect, test } from "bun:test";
import { workerMayOpen } from "../../src/mcp/tools/browser.ts";

test("a worker may open a browser while one is free and the workers hold fewer than four", () => {
  expect(workerMayOpen([])).toBe(true);
  expect(workerMayOpen([true, true, true])).toBe(true);
  expect(workerMayOpen([true, true, true, true])).toBe(false); // the fifth is the chats' own
  expect(workerMayOpen([false, false, true, true])).toBe(true);
  expect(workerMayOpen([false, false, false, false, true])).toBe(false); // none free
});
