// A data folder holding a Mac's read-only local copy after a move to the cloud (the cloud's §7.7), for the local
// copy's tests (unit/local-copy.test.ts; the apps' LocalCopyTests, which run `krewbot erase-local-copy` on it):
//   bun test/support/seed-local-copy.ts <dataDir> <userDir> <movedAt ms>
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolvePaths } from "../../src/core/paths.ts";
import { kvSet, openDatabase } from "../../src/db/database.ts";
import { MOVED_KEY } from "../../src/migration/migration.ts";

export function seedLocalCopy(dataDir: string, userDir: string, movedAt: number): void {
  const paths = resolvePaths(dataDir, userDir);
  mkdirSync(dataDir, { recursive: true });
  const db = openDatabase(paths.db);
  kvSet(db, MOVED_KEY, JSON.stringify({ target: "KrewBot cloud", cloud: { moveId: "m1", gateway: "https://gateway.test", at: movedAt } }));
  db.close();
  mkdirSync(paths.memory, { recursive: true });
  writeFileSync(join(paths.memory, "notes.md"), "what the assistant remembered");
}

if (import.meta.main) {
  const [dataDir, userDir, movedAt] = process.argv.slice(2);
  seedLocalCopy(dataDir!, userDir!, Number(movedAt));
}
