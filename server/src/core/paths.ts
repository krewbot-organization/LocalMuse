import { mkdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Where everything lives (design §17).
 * - dataDir: private server state (database, attachments, certs, engine state). Mac: ~/Library/Application Support/KrewBot;
 *   elsewhere: $XDG_DATA_HOME/krewbot (~/.local/share/krewbot)
 * - userDir: the visible folder with the wiki, workspace, skills and spaces: ~/KrewBot
 * In the container both are under /data.
 */
export interface Paths {
  dataDir: string;
  userDir: string;
  db: string;
  attachments: string;
  certs: string;
  engineState: string;
  run: string;
  /** The memory's git history (security audit 2026-12-03, #5): private, the folder holds only the pages. */
  memoryHistory: string;
  memory: string;
  workspace: string;
  skills: string;
  /** Spaces (design §16): one folder per page. */
  spaces: string;
  /** Hosted: the person's cloud storage, mounted here at boot; never made by the server. */
  storage: string;
}

export function defaultDirs(): { dataDir: string; userDir: string } {
  if (process.env.KREWBOT_DATA_DIR) {
    return {
      dataDir: process.env.KREWBOT_DATA_DIR,
      userDir: process.env.KREWBOT_USER_DIR ?? join(process.env.KREWBOT_DATA_DIR, "files"),
    };
  }
  const home = homedir();
  const dataDir =
    process.platform === "darwin"
      ? join(home, "Library/Application Support/KrewBot")
      : join(process.env.XDG_DATA_HOME || join(home, ".local/share"), "krewbot");
  return { dataDir, userDir: join(home, "KrewBot") };
}

export function resolvePaths(dataDir: string, userDir: string): Paths {
  const p: Paths = {
    dataDir,
    userDir,
    db: join(dataDir, "krewbot.sqlite"),
    attachments: join(dataDir, "attachments"),
    certs: join(dataDir, "certs"),
    engineState: join(dataDir, "engines"),
    run: join(dataDir, "run"),
    memoryHistory: join(dataDir, "memory.git"),
    memory: join(userDir, "memory"),
    workspace: join(userDir, "workspace"),
    skills: join(userDir, "skills"),
    spaces: join(userDir, "spaces"),
    storage: join(userDir, "storage"),
  };
  for (const dir of [p.dataDir, p.attachments, p.certs, p.engineState, p.run, p.memory, p.workspace, p.skills, p.spaces]) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return p;
}

/**
 * The storage folder for large files, as a list: empty when there's none to use. Hosted: the cloud
 * storage, only when it's mounted (its own file system; never made here, so nothing spills onto the volume). On a Mac
 * or the person's own server: a plain folder, made like the other user folders; when that can't be (a dangling link,
 * a file in its place), it's left out and said, and the server still starts.
 */
export function storageFolders(paths: Paths, hosted: boolean, warn: (msg: string, data: Record<string, unknown>) => void): string[] {
  if (!hosted) {
    try {
      mkdirSync(paths.storage, { recursive: true, mode: 0o700 });
    } catch (err) {
      warn("the storage folder can't be made: left out", { path: paths.storage, code: (err as NodeJS.ErrnoException).code });
      return [];
    }
    return statSync(paths.storage, { throwIfNoEntry: false })?.isDirectory() ? [paths.storage] : [];
  }
  const mounted = statSync(paths.storage, { throwIfNoEntry: false })?.dev;
  return mounted !== undefined && mounted !== statSync(paths.userDir).dev ? [paths.storage] : [];
}

/** What the hosted boot's storage step did (container/storage.sh): `on`, a repair (`shm`, `wal`, `backup`) or `off` at a step. */
export interface StorageBoot {
  /** This boot's (the kernel's): the cloud alerts once per boot. */
  bootId: string;
  result: string;
  step?: string;
}

/** The storage step's report for this boot; undefined when it wrote none (no storage folder, not hosted). */
export function storageBoot(file = "/run/krewbot/storage.json", bootIdFile = "/proc/sys/kernel/random/boot_id"): StorageBoot | undefined {
  try {
    const { result, step } = JSON.parse(readFileSync(file, "utf8"));
    return { bootId: readFileSync(bootIdFile, "utf8").trim(), result, ...(step ? { step } : {}) };
  } catch {
    return undefined;
  }
}
