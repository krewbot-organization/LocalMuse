// flushAll: the files on disk before a hand-over or a shutdown (a suspended Machine may be stopped unwritten).
import { expect, test } from "bun:test";
import { flushAll } from "../../src/core/flush.ts";

test("runs sync; a failing or missing command is logged, never thrown; a hung one is given up", async () => {
  expect(await flushAll()).toBe(true);
  expect(await flushAll(1000, ["false"])).toBe(false);
  expect(await flushAll(1000, ["/nonexistent/sync"])).toBe(false);
  const t = Date.now();
  expect(await flushAll(200, ["sleep", "5"])).toBe(false);
  expect(Date.now() - t).toBeLessThan(2000);
});
