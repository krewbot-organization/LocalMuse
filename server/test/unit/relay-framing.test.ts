// Big messages on a relay session's data channel: cut into pieces under the WebRTC limit, put back together.
import { describe, expect, test } from "bun:test";
import { Joiner, MAX_JOINED_BYTES, PIECE_BYTES, splitMessage } from "../../src/relay/framing.ts";

const joinAll = (msgs: string[], j = new Joiner()) => msgs.map((m) => j.push(m)).filter((m) => m !== undefined);

describe("relay framing", () => {
  test("a message that fits goes as itself", () => {
    expect(splitMessage('{"a":1}', 1)).toEqual(['{"a":1}']);
  });

  test("a big message (multi-byte characters across the cuts) comes back whole, every piece under the limit", () => {
    const text = JSON.stringify({ text: "héllo wörld 👋 ".repeat(40_000) });
    const pieces = splitMessage(text, 7);
    expect(pieces.length).toBeGreaterThan(5);
    for (const p of pieces) expect(Buffer.byteLength(p)).toBeLessThanOrEqual(PIECE_BYTES + 32);
    expect(joinAll(pieces)).toEqual([text]);
  });

  test("whole messages and big ones in turn, through one joiner", () => {
    const big = "x".repeat(PIECE_BYTES * 3 + 5);
    expect(joinAll(['{"a":1}', ...splitMessage(big, 1), '{"b":2}', ...splitMessage(big + "y", 2)])).toEqual([
      '{"a":1}',
      big,
      '{"b":2}',
      big + "y",
    ]);
  });

  test("out of order, interleaved, malformed or too big: refused", () => {
    const pieces = splitMessage("z".repeat(PIECE_BYTES * 3), 1);
    expect(() => joinAll([pieces[1]!])).toThrow();
    expect(() => joinAll([pieces[0]!, '{"a":1}'])).toThrow();
    expect(() => joinAll([pieces[0]!, pieces[2]!])).toThrow();
    expect(() => joinAll([pieces[0]!, ...splitMessage("w".repeat(PIECE_BYTES * 2), 2)])).toThrow();
    expect(() => joinAll(["~1:0:2"])).toThrow();
    expect(() => joinAll(["~x:0:2\nabc"])).toThrow();
    expect(() => joinAll(["~1:0:999999\nabc"])).toThrow();
    const small = new Joiner(PIECE_BYTES * 2);
    expect(() => joinAll(splitMessage("q".repeat(PIECE_BYTES * 3), 3), small)).toThrow("too big");
    expect(MAX_JOINED_BYTES).toBeGreaterThanOrEqual(16 * 1024 * 1024);
  });
});
