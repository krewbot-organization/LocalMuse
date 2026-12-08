// A full volume on a hosted assistant: the reserve kept on it goes at start so KrewBot can start, and comes back once
// there's room (decided 2026-12-08). The disk's free space is played by the test.
import { afterAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DiskReserve, RESERVE_BYTES, diskFull } from "../../src/core/disk-reserve.ts";

const dir = mkdtempSync(join(tmpdir(), "disk-reserve-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("the reserve is made only with room for it and as much again; a full disk at start releases it", () => {
  let free = 2 * RESERVE_BYTES - 1;
  const reserve = new DiskReserve(dir, () => ({ free }));
  reserve.refill();
  expect(existsSync(reserve.path)).toBe(false);
  free = 2 * RESERVE_BYTES;
  reserve.refill();
  expect(statSync(reserve.path).size).toBe(RESERVE_BYTES);
  // Room enough: kept.
  expect(reserve.releaseIfFull()).toBe(false);
  expect(existsSync(reserve.path)).toBe(true);
  // Full: it goes, once.
  free = 1024;
  expect(reserve.releaseIfFull()).toBe(true);
  expect(existsSync(reserve.path)).toBe(false);
  expect(reserve.releaseIfFull()).toBe(false);
});

test("a write that failed for want of space is recognized, from a file or from SQLite", () => {
  expect(diskFull(Object.assign(new Error("no space left on device"), { code: "ENOSPC" }))).toBe(true);
  expect(diskFull(Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" }))).toBe(true);
  expect(diskFull(new Error("no such table"))).toBe(false);
});
