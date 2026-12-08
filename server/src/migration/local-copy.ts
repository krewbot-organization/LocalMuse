// The read-only local copy a move to the cloud leaves on the Mac: kept LOCAL_COPY_DAYS, then
// erased. Two places get there, through this one check and the one erase (core/erase.ts): the server's own start
// (app.ts) and, for a Mac in Connect mode, where no server runs, the Mac app at launch (`krewbot erase-local-copy`).
import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { eraseData } from "../core/erase.ts";
import { resolvePaths } from "../core/paths.ts";
import type { SecretStore } from "../secrets/secret-store.ts";
import { cloudMovedAt, LOCAL_COPY_DAYS } from "./migration.ts";

/** Whether a local copy left by a move at `movedAt` (ms) is past its days at `now` (ms). */
export function localCopyExpired(movedAt: number | undefined, now: number): boolean {
  return movedAt !== undefined && now - movedAt >= LOCAL_COPY_DAYS * 86_400_000;
}

/**
 * Erases the data folder's local copy once its days are over, without starting a server: "none" without a KrewBot
 * database or a move to the cloud in it, "kept" while its days last, "erased" after (as the server's own erase).
 */
export async function eraseExpiredLocalCopy(o: {
  dataDir: string;
  userDir: string;
  secrets: () => SecretStore;
  now?: number;
  home?: string;
}): Promise<"none" | "kept" | "erased"> {
  const paths = resolvePaths(o.dataDir, o.userDir);
  if (!existsSync(paths.db)) return "none";
  let movedAt: number | undefined;
  const db = new Database(paths.db, { readonly: true });
  try {
    movedAt = db.query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'kv'").get() ? cloudMovedAt(db) : undefined;
  } finally {
    db.close();
  }
  if (movedAt === undefined) return "none";
  if (!localCopyExpired(movedAt, o.now ?? Date.now())) return "kept";
  await eraseData(paths, o.secrets(), o.home ?? homedir(), false); // the key moved with the assistant
  return "erased";
}
