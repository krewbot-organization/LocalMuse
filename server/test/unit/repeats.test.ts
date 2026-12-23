// A run's repeat count (turns/repeats.ts): the same call failing, or coming back unchanged, is refused from the third
// time with the reason and stops the run at the eighth; twenty failures of any calls in a row stop it too. Results
// to wait on (a card, "again in a moment") never count.
import { describe, expect, test } from "bun:test";
import { HINT_AFTER, Repeats, STOP_IN_ROW, STOP_SAME } from "../../src/turns/repeats.ts";

let n = 0;
/** One call through the guard and to its result; the refusal when it wasn't run. */
const call = (r: Repeats, tool: string, input: unknown, ok: boolean, output: string, wait = false) => {
  const id = `c${++n}`;
  const refused = r.refusal(id, tool, input);
  if (!refused) r.started(id, tool, input);
  if (wait) r.wait(id);
  const stop = r.finished(id, refused ? false : ok, refused ?? output);
  return { refused, stop };
};

describe("repeats", () => {
  test("the same failing call is refused with its last answer after three, and stops the run at eight", () => {
    const r = new Repeats();
    const results = Array.from({ length: STOP_SAME }, () => call(r, "read", { file_path: "/a" }, false, "path: Missing key"));
    expect(results.slice(0, HINT_AFTER).every((x) => !x.refused)).toBe(true);
    expect(results[HINT_AFTER]!.refused).toContain("made this exact call 3 times and it failed each time");
    expect(results[HINT_AFTER]!.refused).toContain("Its last answer: path: Missing key");
    expect(results.slice(0, -1).some((x) => x.stop)).toBe(false);
    expect(results.at(-1)!.stop).toBe(true);
  });

  test("arguments in another order are the same call; other arguments are another", () => {
    const r = new Repeats();
    for (let i = 0; i < HINT_AFTER; i++) call(r, "fetch", { url: "u", format: "md" }, false, "error");
    expect(call(r, "fetch", { format: "md", url: "u" }, false, "error").refused).toBeDefined();
    expect(call(r, "fetch", { format: "md", url: "v" }, false, "error").refused).toBeUndefined();
  });

  test("two calls taking turns, both failing, stop the run", () => {
    const r = new Repeats();
    let stopped = 0;
    for (let i = 0; i < 2 * STOP_SAME && !stopped; i++)
      if (call(r, "type", { ref: i % 2 ? "e1" : "e2" }, false, "browser: missing").stop) stopped = i + 1;
    expect(stopped).toBeGreaterThan(0);
    expect(stopped).toBeLessThanOrEqual(2 * STOP_SAME);
  });

  test("a call that keeps bringing the same page counts; a page that changed doesn't", () => {
    const r = new Repeats();
    // The first answer is new; each identical one after it is one more of the same.
    const same = Array.from({ length: STOP_SAME + 1 }, () => call(r, "webfetch", { url: "u" }, true, "Book a table"));
    expect(same.at(-1)!.stop).toBe(true);
    const fresh = new Repeats();
    for (let i = 0; i < 3 * STOP_SAME; i++) expect(call(fresh, "webfetch", { url: "u" }, true, `page ${i}`).stop).toBe(false);
  });

  test("a result to wait on, five times and more, neither counts nor is refused", () => {
    const r = new Repeats();
    for (let i = 0; i < 2 * STOP_SAME; i++) {
      const x = call(r, "browser_click", { ref: "e1" }, false, "Make the same call again in a moment.", true);
      expect(x.refused).toBeUndefined();
      expect(x.stop).toBe(false);
    }
  });

  test("twenty failures of different calls in a row stop it; a success in between starts the row again", () => {
    const r = new Repeats();
    for (let i = 0; i < STOP_IN_ROW - 1; i++) expect(call(r, "t", { i }, false, "no").stop).toBe(false);
    call(r, "t", { ok: 1 }, true, "fine");
    for (let i = 0; i < STOP_IN_ROW - 1; i++) expect(call(r, "t", { j: i }, false, "no").stop).toBe(false);
    expect(call(r, "t", { last: 1 }, false, "no").stop).toBe(true);
  });

  test("a call that works after failing starts its own count again", () => {
    const r = new Repeats();
    for (let i = 0; i < HINT_AFTER - 1; i++) call(r, "t", { a: 1 }, false, "no");
    call(r, "t", { a: 1 }, true, "yes");
    for (let i = 0; i < HINT_AFTER - 1; i++) expect(call(r, "t", { a: 1 }, false, "no").refused).toBeUndefined();
  });
});
