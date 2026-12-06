import { existsSync } from "node:fs";

// Programs the server runs itself, outside any sandbox (git, ps, security, tar…), are run from the system's own
// folders: never found by name on PATH, whose Homebrew folders the agent's sandbox can write, so a program put
// there would run as the server.
const DIRS = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"];
const found = new Map<string, string>();

/** The system's own copy of a program, by its full path; the bare name only when no system folder has it. */
export function systemBin(name: string, dirs = DIRS): string {
  let path = dirs === DIRS ? found.get(name) : undefined;
  if (!path) {
    path = dirs.map((d) => `${d}/${name}`).find((p) => existsSync(p)) ?? name;
    if (dirs === DIRS) found.set(name, path);
  }
  return path;
}
