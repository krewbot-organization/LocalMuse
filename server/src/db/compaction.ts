import { Database } from "bun:sqlite";
import {
  closeSync,
  fsyncSync,
  openSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmdirSync,
  rmSync,
  statfsSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { RESERVE_BYTES } from "../core/disk-reserve.ts";
import { logger } from "../core/log.ts";
import { lowPriority } from "../core/low-priority.ts";
import { kvGet, kvSet, type Db } from "./database.ts";

const log = logger("db-compaction");
const DAY = 86400_000;
const WEEK = 7 * DAY;
/** When the last check started (ms); before NEXT, the only record. */
const LAST = "maintenance.compaction.checked";
/** When the next check may start (ms). */
const NEXT = "maintenance.compaction.next";
/** Timeouts in a row. */
const TIMEOUTS = "maintenance.compaction.timeouts";
/** The longest one check may take: it runs at the idle hand-over, which waits for it. */
export const MAINTENANCE_MS = 120_000;
/** A timeout is tried again the next day, up to this many in a row; then weekly, as after any other result. */
const TIMEOUTS_BEFORE_WEEKLY = 3;
const VERIFIED = "verified.sqlite";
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

// Keep the emergency reserve untouched. Budget a full backup plus SQLite's worst-case
// two database sizes for VACUUM and a further margin for concurrent writes.
export function compactionPlan(sizeBytes: number, reusableBytes: number, available: number, backupMade = false) {
  if (reusableBytes < MIN_BYTES || reusableBytes * 4 < sizeBytes) return "small";
  return available < sizeBytes * (backupMade ? 2 : 3) + RESERVE_BYTES ? "space" : "ready";
}

function free(path: string) {
  const s = statfsSync(path);
  return s.bavail * s.bsize;
}

function healthy(db: Db, pragma: "integrity_check" | "quick_check" = "integrity_check") {
  const rows = db.query(`PRAGMA ${pragma}(1)`).values();
  return rows.length === 1 && rows[0]![0] === "ok";
}

/** What an interrupted check left besides its verified backup: never verified, so nothing depends on it. */
function unverified(dir: string): { names: string[]; bytes: number } {
  if (!existsSync(dir)) return { names: [], bytes: 0 };
  const names = readdirSync(dir).filter((n) => n !== VERIFIED);
  let bytes = 0;
  for (const n of names) {
    try {
      bytes += statSync(join(dir, n)).size;
    } catch {
      // gone meanwhile
    }
  }
  return { names, bytes };
}

function checkpoint(db: Db) {
  return db.query("PRAGMA wal_checkpoint(TRUNCATE)").values()[0]?.[0] === 0;
}

// A separate process bounds the time spent in native SQLite without blocking the server's heartbeat, and the server
// stops it at once (SIGKILL) when the person needs the database: SQLite's journal makes a kill at any point safe for
// the live database (an unfinished transaction is rolled back, an unfinished checkpoint is redone).
// Only SQLite writes the live database. Never replace it with a copy while the server has it open.
function compact(path: string): Outcome {
  const dir = path + ".maintenance";
  const backup = join(dir, VERIFIED);
  const pending = join(dir, "pending.sqlite");
  const db = new Database(path, { readwrite: true, create: false });
  let stage: Outcome = "backup";
  try {
    db.run("PRAGMA busy_timeout=0");
    db.run("PRAGMA synchronous=FULL");
    if (!checkpoint(db)) return "busy";
    const version = scalar(db, "data_version");
    const { sizeBytes, reusableBytes } = sizes(db);
    // An earlier verified backup stays on the volume until the new one replaces it, so free space already counts it;
    // what an interrupted check left unverified goes before the copy, so it counts as free. Nothing changes until it fits.
    const left = unverified(dir);
    const plan = compactionPlan(sizeBytes, reusableBytes, free(path) + left.bytes);
    if (plan !== "ready") {
      // Nothing to compact, but an earlier check left its folder: it goes once the live database passes its check.
      if (!existsSync(dir)) return plan;
      stage = "verify";
      if (!healthy(db, "quick_check")) return "verify";
      stage = "failed";
      rmSync(dir, { recursive: true, force: true });
      return plan;
    }
    stage = "verify";
    // A damaged database keeps everything as it is, for inspection.
    if (!healthy(db, "quick_check")) return "verify";
    stage = "backup";
    for (const n of left.names) rmSync(join(dir, n), { recursive: true, force: true });
    mkdirSync(dir, { recursive: true, mode: 0o700 });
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
    // Replaces an earlier verified backup only now, in one step: the live database passed its check above.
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
    if (scalar(db, "data_version") !== version) result = "busy";
    else if (compactionPlan(sizeBytes, reusableBytes, free(path), true) !== "ready") result = "space";
    else {
      stage = "vacuum";
      db.run("VACUUM");
      if (!checkpoint(db)) return "vacuum";
      stage = "verify";
      // The backup goes only once the live database passed its check.
      if (!healthy(db, "quick_check")) return "verify";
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
  process.stdout.write(compact(process.argv[2]!));
}

async function run(path: string, ms: number, signal?: AbortSignal, child = import.meta.path): Promise<Outcome> {
  if (signal?.aborted) return "busy";
  const proc = Bun.spawn(lowPriority([process.execPath, child, path]), {
    env: { SQLITE_TMPDIR: path + ".maintenance", TMPDIR: path + ".maintenance" },
    stdout: "pipe",
    stderr: "ignore",
    timeout: ms,
    killSignal: "SIGKILL",
  });
  // Synchronous, from the abort itself: by the time the server writes, the kernel is already releasing the lock.
  let stopped = false;
  const stop = () => {
    stopped = true;
    proc.kill("SIGKILL");
  };
  signal?.addEventListener("abort", stop, { once: true });
  try {
    const [code, result] = await Promise.all([proc.exited, new Response(proc.stdout).text()]);
    if (stopped) return "busy";
    if (proc.signalCode === "SIGKILL") return "timeout";
    if (code !== 0 || !result) return "failed";
    return result as Outcome;
  } finally {
    signal?.removeEventListener("abort", stop);
  }
}

export interface MaintenanceOptions {
  /** Aborted when the person, a device or due work needs the database: the check stops at once (`busy`). */
  signal?: AbortSignal;
  /** When the hand-over must be done by (ms): a check that may need longer waits for the next one. */
  until?: number;
  /** Tests only: the child process's script, and its time limit. */
  child?: string;
  ms?: number;
}

/**
 * Called only by the hosted idle handover, already serialized by GatewayClock. Weekly; a timeout is tried again the
 * next day, and after TIMEOUTS_BEFORE_WEEKLY in a row weekly again, reported once (earlier ones only in the log),
 * so a slow machine doesn't send one alert per attempt. Stopped for the person (`busy`): tried again the next day.
 */
export async function maintainDatabase(
  db: Db,
  path: string,
  now = Date.now(),
  o: MaintenanceOptions = {},
): Promise<Compaction | undefined> {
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
  let timeouts = 0;
  try {
    timeouts = Number(kvGet(db, TIMEOUTS) ?? 0) || 0;
    const stored = kvGet(db, NEXT);
    const last = Number(kvGet(db, LAST));
    // Before NEXT: weekly from the last check, or the next day when an interrupted one left its folder behind.
    const next = stored !== undefined ? Number(stored) : last + (existsSync(path + ".maintenance") ? DAY : WEEK);
    if (now < next && next - now <= WEEK) return; // a clock set back by more than that checks now
    Object.assign(report, sizes(db));
    report.availableBytes = free(path);
    const left = unverified(path + ".maintenance").bytes;
    const plan = compactionPlan(report.sizeBytes, report.reusableBytes, report.availableBytes + left);
    // A folder left by an earlier check is removed by the child too, after its check of the live database.
    const child = plan === "ready" || existsSync(path + ".maintenance");
    if (child && o.until !== undefined && o.until - now < MAINTENANCE_MS) return; // not enough time: next hand-over
    // Written first: a check that brings the server down isn't started again at once.
    kvSet(db, LAST, String(now));
    kvSet(db, NEXT, String(now + DAY));
    report.result = child ? await run(path, o.ms ?? MAINTENANCE_MS, o.signal, o.child) : plan;
    if (report.result === "compacted") report.reclaimedBytes = Math.max(0, report.sizeBytes - statSync(path).size);
  } catch {
    report.result = "failed";
  }
  report.durationMs = Math.round(performance.now() - start);
  log.info("maintenance", { ...report, timeoutsInARow: report.result === "timeout" ? timeouts + 1 : 0 });
  try {
    if (report.result === "timeout") {
      timeouts++;
      kvSet(db, TIMEOUTS, String(timeouts));
      kvSet(db, NEXT, String(now + (timeouts >= TIMEOUTS_BEFORE_WEEKLY ? WEEK : DAY)));
      // One report for the run of timeouts: the one that turns it weekly.
      if (timeouts !== TIMEOUTS_BEFORE_WEEKLY) return;
    } else if (report.result !== "busy") {
      kvSet(db, TIMEOUTS, "0");
      kvSet(db, NEXT, String(now + WEEK));
    }
  } catch {
    // The database refused the record: the next check comes the next day (NEXT as written before it).
  }
  return report;
}
