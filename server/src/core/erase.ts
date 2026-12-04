// Erase everything (design §17, data): the danger zone in Settings wipes all of KrewBot's data so the
// user starts clean. Only KrewBot's own places are touched: its secrets, everything inside the data
// folder, and its folders in the user folder (the user folder itself goes only when left empty).
import { existsSync, readdirSync, rmdirSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve, sep } from "node:path";
import type { SecretStore } from "../secrets/secret-store.ts";
import type { Paths } from "./paths.ts";

/** Deletes every secret, everything inside `paths.dataDir`, and the wiki, workspace, skills, spaces and storage. */
export async function eraseData(paths: Paths, secrets: SecretStore, home = homedir()): Promise<void> {
  const dataDir = resolve(paths.dataDir);
  const userDir = resolve(paths.userDir);
  assertOwnDir(dataDir, home);
  assertOwnDir(userDir, home);
  // Only a folder that really is KrewBot's (it holds the database), never one it was pointed at by mistake.
  if (!existsSync(paths.db)) throw new Error(`Refusing to erase ${dataDir}: no KrewBot database in it`);
  const own = [paths.memory, paths.workspace, paths.skills, paths.spaces, paths.storage].map((p) => resolve(p));
  for (const dir of own) if (dirname(dir) !== userDir) throw new Error(`Refusing to erase ${dir}: not in ${userDir}`);

  // Secrets first: the Keychain keeps them outside the data folder (the file store's go with the folder).
  for (const name of await secrets.list()) await secrets.delete(name);
  // The folder itself stays (in the container it's the mounted volume).
  for (const entry of readdirSync(dataDir)) rmSync(join(dataDir, entry), { recursive: true, force: true });
  for (const dir of own) {
    // What's inside first, then the folder: the hosted storage folder is a mount, which stays (D227).
    if (existsSync(dir)) for (const entry of readdirSync(dir)) rmSync(join(dir, entry), { recursive: true, force: true });
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // a mount point
    }
  }
  if (existsSync(userDir) && readdirSync(userDir).length === 0) rmdirSync(userDir);
}

/** A folder KrewBot may wipe: absolute, not the root, the home folder or one of its parents. */
function assertOwnDir(dir: string, home: string): void {
  const h = resolve(home);
  const depth = dir.split(sep).filter(Boolean).length;
  if (!isAbsolute(dir) || depth < 2 || dir === h || h.startsWith(`${dir}${sep}`)) throw new Error(`Refusing to erase ${dir}`);
}
