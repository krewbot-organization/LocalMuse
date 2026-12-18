import { Database } from "bun:sqlite";
import {
  closeSync,
  fsyncSync,
  openSync,
  chmodSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmdirSync,
  statfsSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { RESERVE_BYTES } from "../core/disk-reserve.ts";
import { procMemory } from "../core/quotas.ts";
import { logger } from "../core/log.ts";
import { lowPriority } from "../core/low-priority.ts";
import { kvGet, kvSet, type Db } from "./database.ts";

const log = logger("db-compaction");
const WEEK = 7 * 86400_000;
const LAST = "maintenance.compaction.checked";
const MIN_BYTES = 64 * 1024 * 1024;
type Outcome = "small" | "space" | "busy" | "backup" | "vacuum" | "verify" | "timeout" | "failed" | "compacted";
export type Compaction = {
  checkId: string;
  result: Outcome;
  sizeBytes: number;
  availableBytes: number;
  reusableBytes: number;
  reclaimedBytes: number;
  durationMs: number;
};

function scalar(db: Db, pragma: string) {
  return Number(db.query("PRAGMA " + pragma).values()[0]![0]);
}

function sizes(db: Db) {
  const page = scalar(db, "page_size");
  return { sizeBytes: scalar(db, "page_count") * page, reusableBytes: scalar(db, "freelist_count") * page };
}

const MiB = 1024 * 1024;
const HEAP_LIMIT = 256 * MiB;
const MIN_RAM = HEAP_LIMIT + 384 * MiB;

// The usual path allows a full backup plus two database sizes for SQLite. On a
// smaller volume a bounded worker can keep the transient rebuild in memory.
// Disk still has to hold the verified backup AND a full WAL with frame overhead.
// Measure free bytes again after the backup, never infer its size from the freelist.
export function compactionPlan(sizeBytes: number, reusableBytes: number, available: number, backupMade = false, ram = 0) {
  if (reusableBytes < MIN_BYTES || reusableBytes * 4 < sizeBytes) return "small";
  if (available >= sizeBytes * (backupMade ? 2 : 3) + RESERVE_BYTES) return "ready";
  if (sizeBytes > 192 * MiB || available < sizeBytes + Math.ceil(sizeBytes / 16) + RESERVE_BYTES) return "space";
  if (ram < MIN_RAM) return "busy";
  return "memory";
}

function availableRam() {
  return process.platform === "linux" ? (procMemory()?.available ?? 0) : 0;
}

function free(path: string) {
  const s = statfsSync(path);
  return s.bavail * s.bsize;
}

function healthy(db: Db) {
  const rows = db.query("PRAGMA integrity_check(1)").values();
  return rows.length === 1 && rows[0]![0] === "ok";
}

function checkpoint(db: Db) {
  return db.query("PRAGMA wal_checkpoint(TRUNCATE)").values()[0]?.[0] === 0;
}

// A separate process bounds the time spent in native SQLite without blocking the server's heartbeat.
// Only SQLite writes the live database. Never replace it with a copy while the server has it open.
function compact(path: string, memory: boolean): Outcome {
  const dir = path + ".maintenance";
  const backup = join(dir, "verified.sqlite");
  const pending = join(dir, "pending.sqlite");
  const db = new Database(path, { readwrite: true, create: false });
  let stage: Outcome = "backup";
  try {
    db.run("PRAGMA busy_timeout=0");
    db.run("PRAGMA synchronous=FULL");
    if (existsSync(dir)) return "backup"; // Previous interruption. Preserve the recovery files for inspection.
    if (!checkpoint(db)) return "busy";
    const version = scalar(db, "data_version");
    const { sizeBytes, reusableBytes } = sizes(db);
    const plan = compactionPlan(sizeBytes, reusableBytes, free(path), false, availableRam());
    if (plan !== "ready" && plan !== "memory") return plan;
    if (memory || plan === "memory") {
      // Only this disposable child changes the SQLite process-wide allocator limit.
      if (sizeBytes > 192 * MiB || availableRam() < MIN_RAM) return "busy";
      if (db.query("PRAGMA journal_mode").values()[0]?.[0] !== "wal" || scalar(db, "page_size") < 4096) return "space";
      db.run("PRAGMA temp_store=MEMORY");
      const limit = scalar(db, "hard_heap_limit=" + HEAP_LIMIT);
      if (!(limit > 0 && limit <= HEAP_LIMIT) || scalar(db, "temp_store") !== 2) return "space";
      memory = true;
    }
    stage = "verify";
    if (!healthy(db)) return "verify";
    stage = "backup";
    mkdirSync(dir, { mode: 0o700 });
    db.run("VACUUM INTO ?", [pending]);
    chmodSync(pending, 0o600);
    const copy = new Database(pending, { readonly: true });
    try {
      if (!healthy(copy) || scalar(copy, "user_version") !== scalar(db, "user_version")) return "backup";
    } finally {
      copy.close();
    }
    // VACUUM INTO does not guarantee durable output on every SQLite build.
    const fd = openSync(pending, "r");
    try {
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(pending, backup);
    const directory = openSync(dir, "r");
    try {
      fsyncSync(directory);
    } finally {
      closeSync(directory);
    }
    // Recheck headroom and activity after the copy. A second writer can still win the lock;
    // SQLite serializes the operation or returns SQLITE_BUSY.
    let result: Outcome;
    const ram = availableRam();
    const after = compactionPlan(sizeBytes, reusableBytes, free(path), true, ram);
    if (scalar(db, "data_version") !== version || (memory && ram < MIN_RAM)) result = "busy";
    else if (after !== "ready" && !(memory && after === "memory")) result = "space";
    else {
      stage = "vacuum";
      db.run("VACUUM");
      // A short read started during the backup may still pin the old snapshot.
      // Only wait after commit, within the worker deadline. Keep the copy on failure.
      db.run("PRAGMA busy_timeout=1500");
      if (!checkpoint(db)) return "vacuum";
      stage = "verify";
      if (!healthy(db)) return "verify";
      result = "compacted";
    }
    stage = "failed";
    unlinkSync(backup);
    rmdirSync(dir);
    return result;
  } catch {
    return stage;
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  process.stdout.write(compact(process.argv[2]!, process.argv[3] === "memory"));
}

async function run(path: string, mode: "ready" | "memory"): Promise<Outcome> {
  const child = Bun.spawn(lowPriority([process.execPath, import.meta.path, path, mode]), {
    env: { SQLITE_TMPDIR: path + ".maintenance", TMPDIR: path + ".maintenance" },
    stdout: "pipe",
    stderr: "ignore",
    timeout: 25_000,
    killSignal: "SIGKILL",
  });
  const [code, result] = await Promise.all([child.exited, new Response(child.stdout).text()]);
  if (child.signalCode === "SIGKILL") return "timeout";
  if (code !== 0 || !result) return "failed";
  return result as Outcome;
}

/** Called only by the hosted idle handover, already serialized by GatewayClock. */
export async function maintainDatabase(db: Db, path: string, now = Date.now()): Promise<Compaction | undefined> {
  const start = performance.now();
  const report: Compaction = {
    checkId: crypto.randomUUID(),
    result: "failed",
    sizeBytes: 0,
    availableBytes: 0,
    reusableBytes: 0,
    reclaimedBytes: 0,
    durationMs: 0,
  };
  try {
    const last = Number(kvGet(db, LAST));
    if (last <= now && now - last < WEEK) return;
    kvSet(db, LAST, String(now));
    Object.assign(report, sizes(db));
    report.availableBytes = free(path);
    if (existsSync(path + ".maintenance")) report.result = "backup";
    else {
      const plan = compactionPlan(report.sizeBytes, report.reusableBytes, report.availableBytes, false, availableRam());
      report.result = plan === "ready" || plan === "memory" ? await run(path, plan) : plan;
      if (report.result === "compacted") report.reclaimedBytes = Math.max(0, report.sizeBytes - statSync(path).size);
    }
  } catch {
    report.result = "failed";
  }
  report.durationMs = Math.round(performance.now() - start);
  log.info("maintenance", { ...report });
  return report;
}
