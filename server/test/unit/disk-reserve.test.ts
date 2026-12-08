// A full volume on a hosted assistant: the reserve kept on it goes at start so KrewBot can start, and comes back once
// there's room (decided 2026-12-08). The disk's free space is played by the test.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DiskReserve, RESERVE_BYTES, RESERVE_FILE, diskFull } from "../../src/core/disk-reserve.ts";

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

// The container's entrypoint frees it before the storage folder's mount writes on the volume (container/Dockerfile).
const ENTRY = readFileSync(resolve(import.meta.dir, "../../../container/Dockerfile"), "utf8");
const line = ENTRY.split("\n").find((l) => l.includes(`[ -e /data/${RESERVE_FILE} ]`))!;

test("the entrypoint frees the reserve before the storage folder's mount, on a full volume only, hosted only", () => {
  expect(ENTRY.indexOf(line)).toBeLessThan(ENTRY.indexOf("storage.sh; then"));
  expect(ENTRY.indexOf(line)).toBeGreaterThan(ENTRY.indexOf("volume.sh || exit 1"));
  // The shell line as the image writes it, on a folder of the test's, with df played by the test.
  const script = line.trim().replace(/^'/, "").replace(/' \\$/, "").replaceAll(`'"'"'`, "'");
  const run = (availKb: number, hosted: boolean) => {
    const d = mkdtempSync(join(dir, "entry-"));
    const bin = join(d, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "df"),
      `#!/bin/sh\necho "Filesystem 1024-blocks Used Available Capacity Mounted"\necho "x 1000000 0 ${availKb} 1% /data"\n`,
    );
    chmodSync(join(bin, "df"), 0o755);
    writeFileSync(join(d, RESERVE_FILE), "r");
    const r = Bun.spawnSync(["sh", "-c", script.replaceAll("/data", d)], {
      env: { PATH: `${bin}:${process.env.PATH}`, ...(hosted ? { KREWBOT_HOSTED: "1" } : {}) },
    });
    expect(r.exitCode).toBe(0);
    return { reserve: existsSync(join(d, RESERVE_FILE)), marked: existsSync(join(d, ".disk-reserve-released")) };
  };
  expect(run(RESERVE_BYTES / 1024 - 1, true)).toEqual({ reserve: false, marked: true });
  expect(run(RESERVE_BYTES / 1024, true)).toEqual({ reserve: true, marked: false });
  expect(run(10, false)).toEqual({ reserve: true, marked: false });
});
