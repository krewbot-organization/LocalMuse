// The relay registration's proof of work (localmuse-relay PROTOCOL.md "Proof of work"): solving a challenge.
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { leadingZeroBits, solvePow } from "../../src/relay/pow.ts";

const hash = (s: string) => createHash("sha256").update(s).digest();

describe("solving", () => {
  test("finds a nonce whose hash starts with the asked zero bits", async () => {
    const challenge = "1700000000.12.abc";
    const nonce = await solvePow(challenge, "lee@example.com", 12);
    expect(nonce).toMatch(/^[A-Za-z0-9_-]{1,64}$/);
    expect(leadingZeroBits(hash(`${challenge}:lee@example.com:${nonce}`))).toBeGreaterThanOrEqual(12);
  });

  test("counts leading zero bits from the first byte's top bit", () => {
    expect(leadingZeroBits(new Uint8Array([0, 0x80]))).toBe(8);
    expect(leadingZeroBits(new Uint8Array([0x01]))).toBe(7);
    expect(leadingZeroBits(new Uint8Array([0, 0]))).toBe(16);
  });

  test("refuses more than 32 bits", async () => {
    await expect(solvePow("1.33.x", "a@b.c", 33)).rejects.toThrow("33 bits");
  });

  test("yields to the event loop while it works, and stops when aborted", async () => {
    let ticks = 0;
    const timer = setInterval(() => ticks++, 0);
    const aborter = new AbortController();
    setTimeout(() => aborter.abort(), 50);
    await expect(solvePow("1.32.x", "a@b.c", 32, aborter.signal)).rejects.toThrow();
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(0);
  });
});
