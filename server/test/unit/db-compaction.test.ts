import { until, stays } from "../support/wait.ts";
import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, statSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactionPlan, maintainDatabase } from "../../src/db/compaction.ts";
import { openDatabase, kvSet, kvGet } from "../../src/db/database.ts";

test("weekly maintenance preserves data through a real WAL compaction and respects a live reader", async () => {
  const dir = mkdtempSync(join(tmpdir(), "compact-"));
  const path = join(dir, "test.sqlite");
  const db = openDatabase(path);
  const week = 7 * 86400_000;
  const now = Date.now();
  try {
    expect((await maintainDatabase(db, path, now))?.result).toBe("small");
    kvSet(db, "marker", "kept");
    db.run("CREATE TABLE scratch (x BLOB)");
    for (let i = 0; i < 66; i++) db.run("INSERT INTO scratch VALUES(zeroblob(1048576))");
    db.run("DELETE FROM scratch");
    expect(await maintainDatabase(db, path, now + week - 1)).toBeUndefined();
    const reader = new Database(path, { readonly: true });
    try {
      reader.run("BEGIN");
      expect(kvGet(reader, "marker")).toBe("kept");
      expect((await maintainDatabase(db, path, now + week))?.result).toBe("busy");
    } finally {
      reader.close();
    }
    const report = await maintainDatabase(db, path, now + 2 * week);
    expect(report?.result).toBe("compacted");
    expect(report!.reclaimedBytes).toBeGreaterThanOrEqual(64 * 1024 * 1024);
    expect(kvGet(db, "marker")).toBe("kept");
    kvSet(db, "marker", "still writable");
    expect(kvGet(db, "marker")).toBe("still writable");
    expect(existsSync(path + ".maintenance")).toBe(false);
    mkdirSync(path + ".maintenance");
    const prior = join(path + ".maintenance", "verified.sqlite");
    writeFileSync(prior, "prior backup");
    expect((await maintainDatabase(db, path, now + 3 * week))?.result).toBe("backup");
    expect(readFileSync(prior, "utf8")).toBe("prior backup");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("compaction requires both savings thresholds and spare capacity before and after the backup", () => {
  const mb = 1024 * 1024;
  expect(compactionPlan(100 * mb, 63 * mb, 500 * mb)).toBe("small");
  expect(compactionPlan(300 * mb, 64 * mb, 1024 * mb)).toBe("small");
  expect(compactionPlan(256 * mb, 64 * mb, 832 * mb - 1)).toBe("space");
  expect(compactionPlan(256 * mb, 64 * mb, 832 * mb)).toBe("ready");
  expect(compactionPlan(256 * mb, 64 * mb, 576 * mb - 1, true)).toBe("space");
  expect(compactionPlan(256 * mb, 64 * mb, 576 * mb, true)).toBe("ready");
});

test("the smaller volume path requires spare memory and a full WAL budget even after the backup", () => {
  const mb = 1024 * 1024;
  const plan = (disk: number, ram: number, after = false) => compactionPlan(167 * mb, 76 * mb, disk * mb, after, ram * mb);
  expect(plan(357, 640)).toBe("memory");
  expect(plan(266, 640, true)).toBe("memory");
  expect(plan(357, 639)).toBe("busy");
  expect(plan(266, 639, true)).toBe("busy");
  expect(plan(241, 1024, true)).toBe("space");
  expect(plan(242, 1024, true)).toBe("memory");
  expect(plan(565, 100)).toBe("ready");
  expect(compactionPlan(193 * mb, 76 * mb, 357 * mb, false, 1024 * mb)).toBe("space");
});

test.skipIf(process.platform !== "linux")(
  "bounded memory worker preserves live rows and leaves no backup on success",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "memory-compact-"));
    const path = join(dir, "test.sqlite");
    const db = openDatabase(path);
    try {
      db.run("CREATE TABLE payload (id INTEGER PRIMARY KEY, b BLOB)");
      for (let i = 0; i < 166; i++) db.run("INSERT INTO payload(b) VALUES(zeroblob(1048576))");
      db.run("DELETE FROM payload WHERE id<=76");
      kvSet(db, "marker", "kept");
      const p = Bun.spawn([process.execPath, join(import.meta.dir, "../../src/db/compaction.ts"), path, "memory"], {
        stdout: "pipe",
        stderr: "inherit",
      });
      // Pin the pre-VACUUM snapshot through the WAL write, then release it.
      try {
        await until("backup started", () => existsSync(path + ".maintenance/pending.sqlite"), 10000);
        db.run("BEGIN");
        expect(kvGet(db, "marker")).toBe("kept");
        await until("WAL rewrite", () => statSync(path + "-wal").size > 1048576, 10000);
        const observer = new Database(path, { readonly: true });
        try {
          await until("VACUUM commit", () => observer.query("PRAGMA freelist_count").values()[0]?.[0] === 0, 10000);
          await stays("worker exits while checkpoint is pinned", () => p.exitCode !== null, 150);
        } finally {
          observer.close();
        }
      } finally {
        if (db.inTransaction) db.run("ROLLBACK");
        await p.exited;
      }
      expect(await p.exited).toBe(0);
      expect(await new Response(p.stdout).text()).toBe("compacted");
      expect(db.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
      expect(db.query("SELECT COUNT(*),SUM(length(b)) FROM payload").values()).toEqual([[90, 90 * 1048576]]);
      expect(kvGet(db, "marker")).toBe("kept");
      expect(existsSync(path + ".maintenance")).toBe(false);
    } finally {
      db.close();
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30000,
);
