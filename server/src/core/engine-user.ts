// The container's engine user (design §6, §9): the server runs as one system user and the engines (and
// so the agent's commands) as another, so the agent can't read the secrets file, its key, the database
// or the host token. The engines start through `sudo -u <user>`, allowed in the image only for the engine
// binaries. Folders the agent works in (and its home) are shared through a group; everything else stays
// private.
import { chmodSync, chownSync, existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Paths } from "./paths.ts";
import { logger } from "./log.ts";
import { lowPriority } from "./low-priority.ts";
import { systemBin } from "./system-bin.ts";

const log = logger("engine-user");

/**
 * Where the engine wrappers live: the server user's alone (0700), never a folder shared with the engine
 * user, or the agent could swap a wrapper for its own script and have the server run it as itself.
 */
export function engineWrapperDir(paths: Paths): string {
  return join(paths.dataDir, "engine-bin");
}

/**
 * The OpenCode guard plugin's folder (security audit 2026-12-03, #8): the server's; the engine user reads it (OpenCode
 * loads the plugin as that user) but can't write it or replace it (the data folder is traverse-only for it).
 */
export function guardPluginDir(paths: Paths): string {
  return join(paths.dataDir, "opencode-guard");
}

/**
 * The results of plain vault sends (vault/plain-run.ts), masked: the server's, which the engine user reads (the
 * command in place of the agent's prints one) but never writes, like the guard plugin's folder.
 */
export function plainRunDir(paths: Paths): string {
  return join(paths.dataDir, "vault-runs");
}

/**
 * OpenCode's global config folder (its OPENCODE_CONFIG_DIR, where it loads plugins and an opencode.json from): the
 * server's and empty, locked like the guard plugin's, so nothing the agent writes loads in a later OpenCode.
 */
export function opencodeConfigDir(paths: Paths): string {
  return join(paths.dataDir, "opencode-config");
}

/**
 * The OpenCodes running now (opencode/leftover.ts): the server's alone. The engine user and the agent's sandbox don't
 * reach it: a link or a pipe planted there would have the server write over a file, or wait on it, at its next start.
 */
export function opencodeNotesDir(paths: Paths): string {
  return join(paths.dataDir, "opencode-running");
}

/** A script that runs `binary` as `user`, keeping the environment the server gives it. */
export function engineWrapper(paths: Paths, binary: string, user: string): string {
  const name = binary.split("/").pop()!;
  const dir = engineWrapperDir(paths);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, `${name}-as-${user}`);
  writeFileSync(path, `#!/bin/sh\nexec sudo -n -E -H -u '${user}' '${binary}' "$@"\n`, { mode: 0o700 });
  chmodSync(path, 0o700);
  return path;
}

/**
 * The engine user's home: inside the data folder, so what the agent installs for itself (`~/.local`,
 * pip/uv/npm user prefixes, its own tools and dotfiles) survives restarts and image upgrades. The image
 * sets the user's home to this path; the server creates it, shared like the other engine folders.
 */
export function engineHome(paths: Paths): string {
  return join(paths.dataDir, "home");
}

/**
 * Private files stay the server user's alone (0600/0700); the folders the engine uses (the user folder,
 * engine state, generated plugins) are group-shared with `group`'s id and setgid, so new files there
 * stay shared. The data folder itself is traverse-only for others.
 */
export function shareWithEngine(paths: Paths, gid: number): void {
  process.umask(0o007);
  chmodSync(paths.dataDir, 0o711);
  for (const dir of [paths.attachments, paths.certs, join(paths.dataDir, "tailscale")]) if (existsSync(dir)) chmodSync(dir, 0o700);
  for (const f of readdirSync(paths.dataDir)) {
    const p = join(paths.dataDir, f);
    if (statSync(p).isFile()) chmodSync(p, f === "secret.key" ? 0o400 : 0o600);
  }
  mkdirSync(engineHome(paths), { recursive: true });
  for (const dir of [paths.userDir, paths.engineState, paths.run, engineHome(paths)]) shareTree(dir, gid);
  // Read-only for the engine user; setgid, so the plugin rewritten before each start (and each send's result) stays
  // readable to it.
  for (const dir of [guardPluginDir(paths), plainRunDir(paths), opencodeConfigDir(paths)]) {
    if (!existsSync(dir)) continue;
    chownSync(dir, process.getuid!(), gid);
    if (Bun.spawnSync([systemBin("chmod"), "2750", dir]).exitCode !== 0) throw new Error(`Couldn't share ${dir} with the engine user`);
    for (const f of readdirSync(dir)) {
      chownSync(join(dir, f), process.getuid!(), gid);
      chmodSync(join(dir, f), 0o640);
    }
  }
}

/** How long a turn's end waits for the agent's files to be shared: they're the agent's, so it could hold that up. */
const SHARE_MS = 5_000;

/**
 * Shares the files the engine user made in the user folder and left the server out of (container/share-files.sh, run as
 * that user), at start and after each turn. One run at a time, never waited for longer than `ms`.
 */
export function shareMade(paths: Paths, user: string, gid: number, ms = SHARE_MS, command = shareCommand): () => Promise<void> {
  let last: Promise<void> = Promise.resolve();
  let next: Promise<void> | undefined;
  return async () => {
    // One already running may have passed what this turn made: another comes after it, for all who ask meanwhile.
    next ??= last.then(async () => {
      next = undefined;
      try {
        await Bun.spawn(lowPriority(command(user, paths.userDir, gid)), { stdin: "ignore", stdout: "ignore", stderr: "ignore" }).exited;
      } catch (err) {
        log.warn("couldn't share the agent's files", { error: String(err) });
      }
    });
    last = next;
    await Promise.race([next, Bun.sleep(ms)]);
  };
}

function shareCommand(user: string, dir: string, gid: number): string[] {
  return ["sudo", "-n", "-u", user, "/opt/krewbot/bin/share-files.sh", dir, String(gid)];
}

/**
 * Shares what the server user owns; what the engine user made (OpenCode's own folders) is already its. Another file
 * system inside (the hosted storage folder, set up shared at boot) is left as it is: walking it would touch every file.
 */
function shareTree(dir: string, gid: number, dev = statSync(dir).dev) {
  if (statSync(dir).uid !== process.getuid!() || statSync(dir).dev !== dev) return;
  chownSync(dir, process.getuid!(), gid);
  // Bun's chmod drops the setgid bit, which keeps new files in the shared group: use chmod itself.
  if (Bun.spawnSync([systemBin("chmod"), "2770", dir]).exitCode !== 0) throw new Error(`Couldn't share ${dir} with the engine user`);
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) shareTree(p, gid, dev);
    else if (statSync(p).uid === process.getuid!()) {
      chownSync(p, process.getuid!(), gid);
      chmodSync(p, (statSync(p).mode & 0o700) | ((statSync(p).mode & 0o700) >> 3));
    }
  }
}
