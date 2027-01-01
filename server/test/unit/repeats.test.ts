// A run's repeat count (turns/repeats.ts). Waiting means that time passes: the same call failing is refused with the
// reason from the fourth time and stops the run at the eighth (twenty failures of any calls in a row too); the same
// answer within 30 s of the last gets a line from the fifth look and stops the run at twenty; looks further apart
// never count. A card never counts; a named wait isn't run again before it's over.
import { describe, expect, test } from "bun:test";
import {
  HINT_AFTER,
  Repeats,
  SAME_HINT_FROM,
  SAME_WITHIN_MS,
  STOP_IN_ROW,
  STOP_QUICK,
  STOP_SAME,
  WAY_OUT_HINT_FROM,
  type Wait,
} from "../../src/turns/repeats.ts";

let n = 0;
let clock = 0;
const runOf = () => new Repeats(() => clock);
/** One call through the guard, the engine's after-call hook (when it worked) and its end; what the model sees. */
const call = (r: Repeats, tool: string, input: unknown, ok: boolean, output: string, wait?: Wait) => {
  const id = `c${++n}`;
  const refused = r.refusal(id, tool, input);
  if (!refused) r.started(id, tool, input);
  const line = !refused && ok ? r.worked(id, tool, input, output, wait) : undefined;
  const stop = r.finished(id, refused ? false : ok, refused ?? output, refused ? undefined : wait);
  return { refused, line, stop };
};

describe("repeats", () => {
  test("the same failing call is refused with its last answer after three, and stops the run at eight", () => {
    const r = runOf();
    const results = Array.from({ length: STOP_SAME }, () => call(r, "read", { file_path: "/a" }, false, "path: Missing key"));
    expect(results.slice(0, HINT_AFTER).every((x) => !x.refused)).toBe(true);
    expect(results[HINT_AFTER]!.refused).toContain("made this exact call 3 times and it failed each time");
    expect(results[HINT_AFTER]!.refused).toContain("Its last answer: path: Missing key");
    expect(results.slice(0, -1).some((x) => x.stop)).toBe(false);
    expect(results.at(-1)!.stop).toBe(true);
  });

  test("arguments in another order are the same call; other arguments are another", () => {
    const r = runOf();
    for (let i = 0; i < HINT_AFTER; i++) call(r, "fetch", { url: "u", format: "md" }, false, "error");
    expect(call(r, "fetch", { format: "md", url: "u" }, false, "error").refused).toBeDefined();
    expect(call(r, "fetch", { format: "md", url: "v" }, false, "error").refused).toBeUndefined();
  });

  test("two failing calls taking turns stop the run", () => {
    const r = runOf();
    let stopped = 0;
    for (let i = 0; i < 2 * STOP_SAME && !stopped; i++)
      if (call(r, "type", { ref: i % 2 ? "e1" : "e2" }, false, "browser: missing").stop) stopped = i + 1;
    expect(stopped).toBeGreaterThan(0);
  });

  test("the same page within 30 s: never refused, a line from the fifth look, stopped at twenty repeats", () => {
    const r = runOf();
    const looks = [];
    for (let i = 0; i <= STOP_QUICK; i++) {
      clock += 2_000;
      looks.push(call(r, "webfetch", { url: "u" }, true, "Book a table"));
    }
    expect(looks.every((x) => !x.refused)).toBe(true);
    expect(looks.slice(0, 4).every((x) => !x.line)).toBe(true);
    expect(looks[4]!.line).toBe("This came back exactly as it did 2 s ago: nothing has changed. Do something else, or tell the user.");
    expect(looks.slice(0, -1).some((x) => x.stop)).toBe(false);
    expect(looks.at(-1)!.stop).toBe(true);
  });

  test("looks further apart than 30 s never count, so watching a page keeps working; a changed page starts again", () => {
    const r = runOf();
    for (let i = 0; i < 3 * STOP_QUICK; i++) {
      clock += SAME_WITHIN_MS;
      const x = call(r, "webfetch", { url: "u" }, true, "No table yet");
      expect(x.line).toBeUndefined();
      expect(x.stop).toBe(false);
    }
    const fresh = runOf();
    for (let i = 0; i < 3 * STOP_QUICK; i++) {
      clock += 1_000;
      expect(call(fresh, "webfetch", { url: "u" }, true, i % 2 ? "a" : "b").stop).toBe(false);
    }
  });

  test("a card, asked again and again, never counts", () => {
    const r = runOf();
    for (let i = 0; i < 3 * STOP_QUICK; i++)
      expect(call(r, "send", { to: "x" }, true, "queued as #1", "card")).toMatchObject({ stop: false });
  });

  test("a wait that names a time: asked again sooner isn't run and counts; after it, it runs", () => {
    const r = runOf();
    call(r, "app", { q: 1 }, false, "isn't answering right now; try again in a minute.", 60_000);
    clock += 12_000;
    const early = call(r, "app", { q: 1 }, false, "");
    expect(early.refused).toBe(
      "Not run yet: its last answer said to try again in about 60 s, and it's been 12 s. Leave it for now: carry on with the rest, or tell the user it isn't available right now.",
    );
    let stop = false;
    for (let i = 0; i < STOP_QUICK && !stop; i++) stop = call(r, "app", { q: 1 }, false, "").stop;
    expect(stop).toBe(true);
    const later = runOf();
    call(later, "app", { q: 1 }, false, "try again in a minute.", 60_000);
    clock += 61_000;
    expect(call(later, "app", { q: 1 }, true, "the data").refused).toBeUndefined();
  });

  test("'in a moment' runs each time, counted only when it comes back the same within 30 s", () => {
    const r = runOf();
    for (let i = 0; i < 3 * STOP_QUICK; i++) {
      clock += SAME_WITHIN_MS;
      expect(call(r, "browser_click", { ref: "e1" }, false, "Make the same call again in a moment.", "moment")).toMatchObject({
        refused: undefined,
        stop: false,
      });
    }
    const quick = runOf();
    let stop = false;
    for (let i = 0; i <= STOP_QUICK && !stop; i++) {
      clock += 1_000;
      const x = call(quick, "browser_click", { ref: "e1" }, false, "Make the same call again in a moment.", "moment");
      expect(x.refused).toBeUndefined();
      stop = x.stop;
    }
    expect(stop).toBe(true);
  });

  test("twenty failures of different calls in a row stop it; a call that works in between starts the row again", () => {
    const r = runOf();
    for (let i = 0; i < STOP_IN_ROW - 1; i++) expect(call(r, "t", { i }, false, "no").stop).toBe(false);
    call(r, "t", { ok: 1 }, true, "fine");
    for (let i = 0; i < STOP_IN_ROW - 1; i++) expect(call(r, "t", { j: i }, false, "no").stop).toBe(false);
    expect(call(r, "t", { last: 1 }, false, "no").stop).toBe(true);
  });

  test("a call that works after failing starts its own count again", () => {
    const r = runOf();
    for (let i = 0; i < HINT_AFTER - 1; i++) call(r, "t", { a: 1 }, false, "no");
    call(r, "t", { a: 1 }, true, "yes");
    for (let i = 0; i < HINT_AFTER - 1; i++) expect(call(r, "t", { a: 1 }, false, "no").refused).toBeUndefined();
  });

  // A model that can't call a tool that isn't listed made the look that names it again: the way out comes at the third.
  test("a look that names unlisted tools as the way on gets the hint naming them from the third repeat; others from the fifth", () => {
    const r = new Repeats(
      () => clock,
      (tool) => (tool === "mcp__krewbot__mac_calendar_events" ? ["mac_calendar_update", "mac_calendar_delete"] : []),
    );
    const look = (tool: string) => call(r, tool, { day: "2027-03-04" }, true, "Dentist 10:00 (id E1)").line;
    const events = Array.from({ length: SAME_HINT_FROM }, () => look("mcp__krewbot__mac_calendar_events"));
    expect(events.slice(0, WAY_OUT_HINT_FROM - 1)).toEqual([undefined, undefined]);
    expect(events[WAY_OUT_HINT_FROM - 1]).toBe(
      'This came back exactly as it did 1 s ago: nothing has changed. To act on what it shows, call the tool for that, which isn\'t in your list: run_tool (name: "mac_calendar_update"), run_tool (name: "mac_calendar_delete"). Or tell the user.',
    );
    // A look with no way out named (a cloud list, a job being watched) keeps the fifth and today's words.
    const other = Array.from({ length: SAME_HINT_FROM }, () => look("mcp__krewbot__workers_list"));
    expect(other.slice(0, SAME_HINT_FROM - 1).every((l) => l === undefined)).toBe(true);
    expect(other.at(-1)).toBe("This came back exactly as it did 1 s ago: nothing has changed. Do something else, or tell the user.");
  });
});
