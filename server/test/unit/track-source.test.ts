// The To-do's "From …" button opens an item's sourceUrl (#36): only a link this turn read, and only http(s), so
// text the check-in reads (an email) can't point it at another site or app.
import { expect, test } from "bun:test";
import { trackingTools } from "../../src/mcp/tools/tracking.ts";
import type { Tracking } from "../../src/tracking/tracking.ts";

const tracked: Record<string, unknown>[] = [];
const tracking = {
  track: (_chat: string, input: Record<string, unknown>) => {
    tracked.push(input);
    return { item: { id: "i1", title: input.title, status: input.status, state: "open" }, created: true };
  },
  shownId: (id: string) => id,
} as unknown as Tracking;
const read = new Map([["t1", "https://mail.google.com/mail/#all/abc"]]);
const [track] = trackingTools(tracking, undefined, (turnId, url) => (read.get(turnId) === url ? url : undefined));
const call = (sourceUrl: string) =>
  track!.handler(
    { chatId: "c1", turnId: "t1" } as never,
    { title: "Verify your account", status: "Urgent", sourceUrl, sourceLabel: "Gmail" } as never,
  );

test("a link no read in this turn returned is refused, and nothing is tracked", async () => {
  for (const url of ["https://mail.google.evil.com/v?d=secrets", "javascript:alert(1)", "shortcuts://run-shortcut?name=x"]) {
    const r = (await call(url)) as { isError?: boolean };
    expect(r.isError).toBe(true);
  }
  expect(tracked).toEqual([]);
});

test("an item's own link read in this turn is kept", async () => {
  const r = (await call("https://mail.google.com/mail/#all/abc")) as { isError?: boolean };
  expect(r.isError).toBeUndefined();
  expect(tracked[0]).toMatchObject({ sourceUrl: "https://mail.google.com/mail/#all/abc" });
});
