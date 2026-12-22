// Browser slots for workers: of the five, the workers' together leave one for the chats' own agents.
import { expect, test } from "bun:test";
import { workerMayOpen, noBrowserFree } from "../../src/mcp/tools/browser.ts";

test("a worker may open a browser while one is free and the workers hold fewer than four", () => {
  expect(workerMayOpen([])).toBe(true);
  expect(workerMayOpen([true, true, true])).toBe(true);
  expect(workerMayOpen([true, true, true, true])).toBe(false); // the fifth is the chats' own
  expect(workerMayOpen([false, false, true, true])).toBe(true);
  expect(workerMayOpen([false, false, false, false, true])).toBe(false); // none free
});

test("no browser free: the answer says what holds them; the third time in a row, stop and report blocked", () => {
  const h = {
    browsers: 'b2 in "Weekly updates", waiting on the user\'s answer to #4; b3 in "Plans"',
    approvals: "#4 Click “Sign up” on example.com",
  };
  const first = noBrowserFree(true, h, 1);
  expect(first).toContain('b2 in "Weekly updates", waiting on the user\'s answer to #4');
  expect(first).toContain("Wait by repeating this open call");
  expect(noBrowserFree(false, h, 2)).toStartWith("The worker browser limit is reached: ");
  const third = noBrowserFree(true, h, 3);
  expect(third).toContain("Stop trying: end your work now and report that you're blocked on a browser");
  expect(third).toContain("#4 Click “Sign up” on example.com");
  expect(third).not.toContain("Wait by repeating");
  expect(noBrowserFree(true, { ...h, approvals: "" }, 3)).not.toContain("naming the approvals");
});
