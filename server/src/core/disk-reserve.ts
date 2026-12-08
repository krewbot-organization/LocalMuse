// A hosted assistant's volume can fill up (the person's files, the browser's cache): then nothing starts, not even
// the database's migrations, and the person can't be told why. So a small reserve file is kept on the volume
// (decided 2026-12-08): a start that finds the disk full deletes it, boots normally, and the person is told
// "Storage is full: delete files or upgrade"; once there's room again it's made again. Hosted only (a Mac's disk
// isn't the plan's); where no reserve was made, none is released.
import { closeSync, existsSync, openSync, renameSync, rmSync, statfsSync, writeSync } from "node:fs";
import { join } from "node:path";
import { logger } from "./log.ts";

const log = logger("disk-reserve");

/** Enough for the migrations, the interrupted messages' rewrite and a heartbeat's writes (SQLite's WAL and all). */
export const RESERVE_BYTES = 64 * 1024 * 1024;
/** What the person is told when a start needed the reserve. */
export const STORAGE_FULL_TEXT =
  "Your assistant's disk is full: ask it to delete files it no longer needs in its workspace (downloads, old projects), or upgrade your plan for more (the account's owner can, in Settings → Plan).";
/** The reserve's file on the volume; the container's entrypoint frees it too (container/Dockerfile). */
export const RESERVE_FILE = ".disk-reserve";
/** Left by the entrypoint when it freed the reserve before the server started: the start tells the person. */
export const RELEASED_FILE = ".disk-reserve-released";

/** Whether an error is the disk being full (a file write's ENOSPC, SQLite's SQLITE_FULL). */
export function diskFull(err: unknown): boolean {
  const code = (err as { code?: string } | null)?.code;
  return code === "ENOSPC" || code === "SQLITE_FULL" || /database or disk is full|ENOSPC/i.test(String(err));
}

export class DiskReserve {
  readonly path: string;
  private readonly statfs: (path: string) => { free: number };

  constructor(
    private readonly dir: string,
    statfs?: (path: string) => { free: number },
  ) {
    this.path = join(dir, RESERVE_FILE);
    this.statfs = statfs ?? ((p) => ((s) => ({ free: s.bavail * s.bsize }))(statfsSync(p)));
  }

  /**
   * At start: the disk is (nearly) full and there's a reserve: it goes, so the start can write. True if it went, or
   * the entrypoint freed it already (before the storage folder's mount wrote there).
   */
  releaseIfFull(): boolean {
    const marker = join(this.dir, RELEASED_FILE);
    if (existsSync(marker)) {
      rmSync(marker, { force: true });
      return true;
    }
    if (!existsSync(this.path)) return false;
    let free: number;
    try {
      free = this.statfs(this.dir).free;
    } catch {
      return false;
    }
    return free < RESERVE_BYTES && this.release();
  }

  /** A write failed for want of space: the reserve goes (true), if there's one. */
  release(): boolean {
    if (!existsSync(this.path)) return false;
    rmSync(this.path, { force: true });
    log.warn("the disk is full: released the reserve so KrewBot can start");
    return true;
  }

  /** Hosted, now and then: the reserve is made again once there's room for it and as much again. */
  refill(): void {
    if (existsSync(this.path)) return;
    try {
      if (this.statfs(this.dir).free < 2 * RESERVE_BYTES) return;
      const fd = openSync(`${this.path}.tmp`, "w");
      try {
        const chunk = Buffer.alloc(1024 * 1024);
        for (let n = 0; n < RESERVE_BYTES; n += chunk.length) writeSync(fd, chunk);
      } finally {
        closeSync(fd);
      }
      // Only a whole reserve counts (rename is atomic): a half-written one would release too little.
      renameSync(`${this.path}.tmp`, this.path);
    } catch (err) {
      rmSync(`${this.path}.tmp`, { force: true });
      log.warn("couldn't make the disk reserve", { error: String(err) });
    }
  }
}
