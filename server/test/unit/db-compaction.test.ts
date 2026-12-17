import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync } from "node:fs";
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
