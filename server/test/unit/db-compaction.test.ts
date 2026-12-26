import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdtempSync, rmSync, mkdirSync, writeFileSync, readFileSync, openSync, writeSync, closeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { compactionPlan, maintainDatabase } from "../../src/db/compaction.ts";
import { openDatabase, kvSet, kvGet, type Db } from "../../src/db/database.ts";

const DAY = 86400_000;
const STALL = join(import.meta.dir, "../support/compaction-stall.ts");

/** Leaves `mb` MiB the next check can reclaim. */
function reusable(db: Db, mb = 66) {
  db.run("CREATE TABLE IF NOT EXISTS scratch (x BLOB)");
  for (let i = 0; i < mb; i++) db.run("INSERT INTO scratch VALUES(zeroblob(1048576))");
  db.run("DELETE FROM scratch");
}

function scratch() {
  const dir = mkdtempSync(join(tmpdir(), "compact-"));
  return { dir, path: join(dir, "test.sqlite") };
}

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
    // What an interrupted check left: its verified backup is replaced by the new one, its unverified copy goes.
    reusable(db);
    mkdirSync(path + ".maintenance");
    writeFileSync(join(path + ".maintenance", "verified.sqlite"), "prior backup");
    writeFileSync(join(path + ".maintenance", "pending.sqlite"), "cut off");
    expect((await maintainDatabase(db, path, now + 3 * week))?.result).toBe("compacted");
    expect(existsSync(path + ".maintenance")).toBe(false);
    expect(kvGet(db, "marker")).toBe("still writable");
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

test("stopped for the person while it holds the write lock: the server writes at once, nothing of the check stays", async () => {
  const { dir, path } = scratch();
  const db = openDatabase(path);
  const now = Date.now();
  try {
    reusable(db);
    const stop = new AbortController();
    const check = maintainDatabase(db, path, now, { signal: stop.signal, child: STALL });
    const probe = new Database(path);
    try {
      probe.run("PRAGMA busy_timeout=0");
      // Until the stand-in holds the write lock, as VACUUM would.
      for (let i = 0; ; i++) {
        try {
          probe.run("BEGIN IMMEDIATE");
          probe.run("ROLLBACK");
        } catch {
          break;
        }
        if (i > 500) throw new Error("the stand-in never took the lock");
        await Bun.sleep(20);
      }
    } finally {
      probe.close();
    }
    // A message arriving now: the RPC observer stops the check before the handler writes (busy_timeout 5 s).
    stop.abort();
    const started = performance.now();
    kvSet(db, "message", "stored");
    expect(performance.now() - started).toBeLessThan(1000);
    expect(kvGet(db, "message")).toBe("stored");
    expect((await check)?.result).toBe("busy");
    // The process itself is gone, not only a wrapper around it.
    if (process.platform === "linux") expect(Bun.spawnSync(["pgrep", "-f", path]).exitCode).toBe(1);
    expect(kvGet(db, "stand-in.uncommitted")).toBeUndefined();
    expect(db.query("PRAGMA integrity_check").values()).toEqual([["ok"]]);
    // Tried again the next day, not a week later.
    expect(await maintainDatabase(db, path, now + DAY - 1)).toBeUndefined();
    expect(kvGet(db, "maintenance.compaction.next")).toBe(String(now + DAY));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("timeouts: the next day, unreported, twice; the third is reported once and the checks are weekly again", async () => {
  const { dir, path } = scratch();
  const db = openDatabase(path);
  const now = Date.now();
  const o = { child: STALL, ms: 300 };
  try {
    reusable(db);
    expect(await maintainDatabase(db, path, now, o)).toBeUndefined();
    expect(await maintainDatabase(db, path, now + DAY - 1, o)).toBeUndefined();
    expect(kvGet(db, "maintenance.compaction.timeouts")).toBe("1");
    expect(await maintainDatabase(db, path, now + DAY, o)).toBeUndefined();
    expect((await maintainDatabase(db, path, now + 2 * DAY, o))?.result).toBe("timeout");
    expect(kvGet(db, "maintenance.compaction.next")).toBe(String(now + 9 * DAY));
    expect(await maintainDatabase(db, path, now + 3 * DAY, o)).toBeUndefined();
    // Still too slow a week later: no second alert for the same run of timeouts.
    expect(await maintainDatabase(db, path, now + 9 * DAY, o)).toBeUndefined();
    expect(kvGet(db, "maintenance.compaction.timeouts")).toBe("4");
    // Done in time: the count starts again.
    expect((await maintainDatabase(db, path, now + 16 * DAY))?.result).toBe("compacted");
    expect(kvGet(db, "maintenance.compaction.timeouts")).toBe("0");
    expect(kvGet(db, "maintenance.compaction.next")).toBe(String(now + 23 * DAY));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 60000);

test("a check that may need longer than the time before due work waits for the next hand-over; one that's small doesn't", async () => {
  const { dir, path } = scratch();
  const db = openDatabase(path);
  const now = Date.now();
  try {
    expect((await maintainDatabase(db, path, now, { until: now + 1000 }))?.result).toBe("small");
    reusable(db);
    const later = now + 7 * DAY;
    expect(await maintainDatabase(db, path, later, { until: later + 60_000 })).toBeUndefined();
    expect(kvGet(db, "maintenance.compaction.next")).toBe(String(now + 7 * DAY));
    expect((await maintainDatabase(db, path, later, { until: later + 600_000 }))?.result).toBe("compacted");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("an interrupted check from before this version: its folder is looked at again the next day, not a week later", async () => {
  const { dir, path } = scratch();
  const db = openDatabase(path);
  const now = Date.now();
  try {
    reusable(db);
    kvSet(db, "maintenance.compaction.checked", String(now));
    mkdirSync(path + ".maintenance");
    writeFileSync(join(path + ".maintenance", "pending.sqlite"), "cut off");
    expect(await maintainDatabase(db, path, now + DAY - 1)).toBeUndefined();
    expect((await maintainDatabase(db, path, now + DAY))?.result).toBe("compacted");
    expect(existsSync(path + ".maintenance")).toBe(false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

/** An earlier check's folder, and a file beside the database that isn't the check's. */
function leftovers(path: string) {
  mkdirSync(path + ".maintenance");
  writeFileSync(join(path + ".maintenance", "verified.sqlite"), "prior backup");
  writeFileSync(join(path + ".maintenance", "pending.sqlite"), "cut off");
  writeFileSync(path + ".other", "not the check's");
}

test("nothing to compact: an earlier check's folder goes once the live database passes its check, and nothing else", async () => {
  const { dir, path } = scratch();
  const db = openDatabase(path);
  const now = Date.now();
  try {
    kvSet(db, "note", "kept");
    leftovers(path);
    // Not enough time before due work: the child is needed for the folder, so it waits too.
    expect(await maintainDatabase(db, path, now, { until: now + 1000 })).toBeUndefined();
    expect(existsSync(path + ".maintenance")).toBe(true);
    expect((await maintainDatabase(db, path, now))?.result).toBe("small");
    expect(existsSync(path + ".maintenance")).toBe(false);
    expect(readFileSync(path + ".other", "utf8")).toBe("not the check's");
    expect(kvGet(db, "note")).toBe("kept");
    expect(kvGet(db, "maintenance.compaction.next")).toBe(String(now + 7 * DAY));
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

// Too little room to compact needs a small volume: a tmpfs, which only root can mount.
test.skipIf(process.getuid?.() !== 0)(
  "too little room to compact: the earlier check's folder goes too, after the same check",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "compact-space-"));
    const path = join(dir, "test.sqlite");
    expect(Bun.spawnSync(["mount", "-t", "tmpfs", "-o", "size=256m", "tmpfs", dir]).exitCode).toBe(0);
    const db = openDatabase(path);
    const now = Date.now();
    try {
      kvSet(db, "note", "kept");
      reusable(db);
      leftovers(path);
      expect((await maintainDatabase(db, path, now))?.result).toBe("space");
      expect(existsSync(path + ".maintenance")).toBe(false);
      expect(readFileSync(path + ".other", "utf8")).toBe("not the check's");
      expect(kvGet(db, "note")).toBe("kept");
    } finally {
      db.close();
      Bun.spawnSync(["umount", dir]);
      rmSync(dir, { recursive: true, force: true });
    }
  },
  30000,
);

test("nothing to compact but the live database fails its check: verify, with the earlier check's folder kept as it was", async () => {
  const { dir, path } = scratch();
  let db = openDatabase(path);
  const now = Date.now();
  try {
    db.run("CREATE TABLE keep (x BLOB)");
    for (let i = 0; i < 2000; i++) db.run("INSERT INTO keep VALUES(randomblob(100))");
    const page = Number(db.query("PRAGMA page_size").values()[0]![0]);
    const root = Number(db.query("SELECT rootpage FROM sqlite_master WHERE name = 'keep'").values()[0]![0]);
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    const fd = openSync(path, "r+");
    writeSync(fd, Buffer.alloc(64, 0xff), 0, 64, (root - 1) * page);
    closeSync(fd);
    db = openDatabase(path);
    leftovers(path);
    expect((await maintainDatabase(db, path, now))?.result).toBe("verify");
    expect(readFileSync(join(path + ".maintenance", "verified.sqlite"), "utf8")).toBe("prior backup");
    expect(readFileSync(join(path + ".maintenance", "pending.sqlite"), "utf8")).toBe("cut off");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("a damaged database: verify, with the earlier backup and every leftover kept as they were", async () => {
  const { dir, path } = scratch();
  let db = openDatabase(path);
  const now = Date.now();
  try {
    reusable(db);
    db.run("CREATE TABLE keep (x BLOB)");
    for (let i = 0; i < 2000; i++) db.run("INSERT INTO keep VALUES(randomblob(100))");
    const page = Number(db.query("PRAGMA page_size").values()[0]![0]);
    const root = Number(db.query("SELECT rootpage FROM sqlite_master WHERE name = 'keep'").values()[0]![0]);
    db.run("PRAGMA wal_checkpoint(TRUNCATE)");
    db.close();
    const fd = openSync(path, "r+");
    writeSync(fd, Buffer.alloc(64, 0xff), 0, 64, (root - 1) * page);
    closeSync(fd);
    db = openDatabase(path);
    mkdirSync(path + ".maintenance");
    writeFileSync(join(path + ".maintenance", "verified.sqlite"), "prior backup");
    writeFileSync(join(path + ".maintenance", "pending.sqlite"), "cut off");
    expect((await maintainDatabase(db, path, now))?.result).toBe("verify");
    expect(readFileSync(join(path + ".maintenance", "verified.sqlite"), "utf8")).toBe("prior backup");
    expect(readFileSync(join(path + ".maintenance", "pending.sqlite"), "utf8")).toBe("cut off");
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 30000);

test("the real check killed at points across its whole run (copy, VACUUM, checkpoint, checks): the database stays intact", async () => {
  const { dir, path } = scratch();
  const db = openDatabase(path);
  const week = 7 * DAY;
  const now = Date.now();
  try {
    db.run("CREATE TABLE keep (x BLOB)");
    for (let i = 0; i < 20_000; i++) db.run("INSERT INTO keep VALUES(randomblob(1000))");
    kvSet(db, "marker", "kept");
    const sum = () => db.query("SELECT count(*), sum(length(x)), sum(unicode(x)) FROM keep").values()[0];
    const expected = sum();
    // A full run's length, to spread the kills over it.
    reusable(db);
    let started = performance.now();
    expect((await maintainDatabase(db, path, now))?.result).toBe("compacted");
    const full = performance.now() - started;
    let afterBackup = 0;
    const kills = [0.15, 0.3, 0.45, 0.55, 0.65, 0.75, 0.85, 0.92, 0.97];
    for (const [i, share] of kills.entries()) {
      if (Number(db.query("PRAGMA freelist_count").values()[0]![0]) * 4096 < 64 * 1024 * 1024) reusable(db);
      const stop = new AbortController();
      started = performance.now();
      const check = maintainDatabase(db, path, now + (i + 1) * week, { signal: stop.signal });
      await Bun.sleep(full * share);
      stop.abort();
      const result = (await check)?.result;
      if (existsSync(join(path + ".maintenance", "verified.sqlite"))) afterBackup++;
      // Intact and writable at once, whatever the stage.
      expect([result, db.query("PRAGMA integrity_check").values()]).toEqual([result, [["ok"]]]);
      expect(sum()).toEqual(expected);
      expect(kvGet(db, "marker")).toBe("kept");
      kvSet(db, "written after", String(i));
    }
    // Some kills came after the backup: in VACUUM, its checkpoint or the last check.
    expect(afterBackup).toBeGreaterThan(0);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, 180000);
