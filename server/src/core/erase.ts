// Erase everything (design §17, data): the danger zone in Settings wipes all of KrewBot's data so the
// user starts clean. Only KrewBot's own places are touched: its secrets, everything inside the data
// folder, and its folders in the user folder (the user folder itself goes only when left empty).
import { existsSync, lstatSync, readdirSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { logger } from "./log.ts";
import { isAppItem, type SecretStore } from "../secrets/secret-store.ts";
import { IDENTITY_SECRET } from "../relay/identity.ts";
import type { Paths } from "./paths.ts";
import { mountVirtual } from "../migration/manifest.ts";

const log = logger("erase");

/**
/**
 * Kept in the data folder while Erase everything runs, holding the erasing process's PID: the Mac app neither stops
 * that process nor starts another meanwhile. Left by a server stopped mid-erase, the next one finishes the erase.
 */
export function erasingMarker(dataDir: string): string {
  return join(dataDir, "erasing");
}

/**
 * Deletes every secret, everything inside `paths.dataDir`, and the wiki, workspace, skills, spaces and storage.
 * `keepIdentity`: the assistant's relay key stays (it isn't personal data): a Mac gets one new relay identity a
 * month, so joining again after an erase is a renewal. Its devices, tickets and push grants go with the database,
 * so nothing paired before gets in. Not after a move to the cloud: the key is the hosted assistant's then.
 */
export async function eraseData(paths: Paths, secrets: SecretStore, home = homedir(), keepIdentity = true): Promise<void> {
  const dataDir = resolve(paths.dataDir);
  const userDir = resolve(paths.userDir);
  assertOwnDir(dataDir, home);
  assertOwnDir(userDir, home);
  // Only a folder that really is KrewBot's (it holds the database, or an unfinished erase's marker), never one it was
  // pointed at by mistake.
  if (!existsSync(paths.db) && !existsSync(erasingMarker(dataDir)))
    throw new Error(`Refusing to erase ${dataDir}: no KrewBot database in it`);
  const own = [paths.memory, paths.workspace, paths.skills, paths.spaces, paths.storage].map((p) => resolve(p));
  for (const dir of own) if (dirname(dir) !== userDir) throw new Error(`Refusing to erase ${dir}: not in ${userDir}`);

  // Secrets first: the Keychain keeps them outside the data folder (the file store's go with the folder).
  // The file store (a container: no DeviceCheck join) loses it with the data folder anyway.
  for (const name of await secrets.list()) {
    if ((keepIdentity && name === IDENTITY_SECRET) || isAppItem(name)) continue;
    await secrets.delete(name);
  }
  // The folder itself stays (in the container it's the mounted volume). Hosted, the user folder is inside it (its
  // folders are erased below, one by one), and `.storage` is the storage mount's root-only cache: both are left.
  for (const entry of readdirSync(dataDir)) {
    const full = join(dataDir, entry);
    if (entry === ".storage" || entry === "erasing" || inside(userDir, full)) continue;
    rmSync(full, { recursive: true, force: true });
  }
  for (const dir of own) emptyOwn(dir);
  if (existsSync(userDir) && readdirSync(userDir).length === 0) rmdirSync(userDir);
}

/** `child` is `dir` or inside it. */
function inside(child: string, dir: string): boolean {
  const r = relative(dir, child);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
}

/**
 * Erases one of KrewBot's folders in the user folder. A symlink (the person pointed `storage` at a drive) loses only
 * the link, never what it points to; a mount (hosted storage) is emptied and stays. An entry it can't remove
 * (root's, busy) is logged and left, so the rest still goes.
 */
function emptyOwn(dir: string): void {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory()) {
    unlinkSync(dir);
    return;
  }
  for (const entry of readdirSync(dir)) {
    if (mountVirtual(dir, entry)) continue; // the storage mount's own (JuiceFS's .accesslog, .trash)
    try {
      rmSync(join(dir, entry), { recursive: true, force: true });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== "EACCES" && code !== "EPERM" && code !== "EBUSY") throw err;
      log.warn("erase: left in place", { path: join(dir, entry), code });
    }
  }
  // A mount point (another device than its parent's) stays: unmounting is the platform's.
  if (st.dev !== lstatSync(dirname(dir)).dev) return;
  try {
    rmdirSync(dir);
  } catch (err) {
    log.warn("erase: folder left in place", { path: dir, code: (err as NodeJS.ErrnoException).code });
  }
}

/** A folder KrewBot may wipe: absolute, not the root, the home folder or one of its parents. */
function assertOwnDir(dir: string, home: string): void {
  const h = resolve(home);
  const depth = dir.split(sep).filter(Boolean).length;
  if (!isAbsolute(dir) || depth < 2 || dir === h || h.startsWith(`${dir}${sep}`)) throw new Error(`Refusing to erase ${dir}`);
}
