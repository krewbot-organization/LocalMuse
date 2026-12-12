// Full access still has a floor the kernel holds (security review 2026-12-06): KrewBot's secrets (secret.key with
// them) stay closed while the engine's own folder works, every shell startup file and git's config stay read-only, the
// user's own files aren't deleted (`rm -fr ~` can't wipe the home folder), and no Apple Events. A command the user
// allowed on its card may edit those files, delete and drive apps; credentials and KrewBot's secrets stay closed to it.
// Run under the real profile (macOS only), in a throwaway home folder, removed after.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fullAccessProfile, sandboxedProfile, type SandboxPaths } from "../../src/permissions/sandbox.ts";

let home: string;
let data: string;
let paths: SandboxPaths;
const run = (profile: string, cmd: string) => {
  const file = `${home}.sb`;
  writeFileSync(file, profile);
  return Bun.spawnSync(["/usr/bin/perl", "-e", "alarm 20; exec @ARGV", "/usr/bin/sandbox-exec", "-f", file, "/bin/sh", "-c", cmd], {
    stderr: "pipe",
    stdout: "pipe",
    env: { PATH: "/usr/bin:/bin", HOME: home },
  });
};

describe.skipIf(process.platform !== "darwin")("full access", () => {
  beforeAll(() => {
    home = realpathSync(mkdtempSync(join(tmpdir(), "lm-full-home-")));
    data = join(home, "Library/Application Support/KrewBot");
    for (const d of ["Documents/notes", "Downloads", "Desktop", "KrewBot/workspace", "Library/Caches", ".config/fish", ".config/git"])
      mkdirSync(join(home, d), { recursive: true });
    for (const d of ["engines", "run"]) mkdirSync(join(data, d), { recursive: true });
    writeFileSync(join(home, "Documents/notes/a.txt"), "mine");
    writeFileSync(join(home, "Downloads/b.zip"), "x");
    writeFileSync(join(data, "secret.key"), "key");
    writeFileSync(join(data, "krewbot.sqlite"), "db");
    paths = {
      home,
      writable: [join(home, "KrewBot/workspace")],
      engineState: join(data, "engines"),
      readable: [],
      protectedPaths: [join(data, "krewbot.sqlite"), join(data, "secret.key")],
      readOnly: [join(data, "run")],
    };
  });
  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(`${home}.sb`, { force: true });
  });

  test("KrewBot's secrets are closed; the engine's own folder works", () => {
    const p = fullAccessProfile(paths);
    expect(run(p, `cat '${data}/secret.key'`).exitCode).not.toBe(0);
    expect(run(p, `cat '${data}/krewbot.sqlite'`).exitCode).not.toBe(0);
    expect(run(p, `echo s > '${data}/engines/session' && cat '${data}/engines/session'`).stdout.toString()).toBe("s\n");
  });

  test("startup files and git's config are read-only; other files in the home folder are open", () => {
    const p = fullAccessProfile(paths);
    for (const f of [".zshenv", ".zlogin", ".bash_login", ".config/fish/config.fish", ".gitconfig", ".config/git/config"]) {
      const r = run(p, `echo 'x' >> '${home}/${f}'`);
      expect([f, r.exitCode === 0]).toEqual([f, false]);
      expect(existsSync(join(home, f))).toBe(false);
    }
    expect(run(p, `echo ok > '${home}/Documents/notes/new.txt'`).exitCode).toBe(0);
    expect(run(p, `echo ok > '${home}/.npmrc-test' && rm '${home}/.npmrc-test'`).exitCode).toBe(0);
  });

  test("a wipe of the home folder deletes none of the user's files", () => {
    const p = fullAccessProfile(paths);
    run(p, `rm -fr '${home}/Documents' '${home}/Downloads' '${home}/Desktop'`);
    expect(existsSync(join(home, "Documents/notes/a.txt"))).toBe(true);
    expect(existsSync(join(home, "Downloads/b.zip"))).toBe(true);
    expect(existsSync(join(home, "Desktop"))).toBe(true);
    // A folder of its own in the home folder (not one of the user's) is still its own to delete, and its caches.
    expect(run(p, `mkdir -p '${home}/old-project/src' && rm -r '${home}/old-project'`).exitCode).toBe(0);
    // Its own caches are still its own to delete.
    expect(run(p, `mkdir -p '${home}/Library/Caches/x' && rm -r '${home}/Library/Caches/x'`).exitCode).toBe(0);
  });

  test("the card's command may edit startup files and delete, never read KrewBot's secrets or add a launchd job", () => {
    const card = fullAccessProfile(paths, { card: true });
    expect(run(card, `git config --file '${home}/.config/git/config' user.name Alex`).exitCode).toBe(0);
    expect(readFileSync(join(home, ".config/git/config"), "utf8")).toContain("Alex");
    expect(run(card, `echo 'export X=1' >> '${home}/.zshenv'`).exitCode).toBe(0);
    expect(run(card, `rm '${home}/Downloads/b.zip'`).exitCode).toBe(0);
    expect(existsSync(join(home, "Downloads/b.zip"))).toBe(false);
    expect(run(card, `cat '${data}/secret.key'`).exitCode).not.toBe(0);
    expect(run(card, `mkdir -p '${home}/Library/LaunchAgents' && echo x > '${home}/Library/LaunchAgents/a.plist'`).exitCode).not.toBe(0);
  });

  // Commands approved on run_outside_sandbox's card run in a folder of their own: the agent can't plant anything there.
  test("only the card's command writes the crossings' folder", () => {
    const crossings = join(home, "Library/Caches/krewbot-crossings");
    mkdirSync(crossings, { recursive: true });
    const withRuns = { ...paths, runFolder: crossings };
    expect(run(fullAccessProfile(withRuns), `echo x > '${crossings}/planted'`).exitCode).not.toBe(0);
    expect(run(sandboxedProfile(withRuns), `echo x > '${crossings}/planted'`).exitCode).not.toBe(0);
    expect(run(fullAccessProfile(withRuns, { card: true }), `mkdir '${crossings}/a' && echo x > '${crossings}/a/out'`).exitCode).toBe(0);
  });
});

test("the crossings' folder is closed to the agent's writes in its profiles, open to the card's", () => {
  const p: SandboxPaths = {
    home: "/Users/u",
    writable: [],
    engineState: "/e",
    readable: [],
    protectedPaths: [],
    runFolder: "/Users/u/runs",
  };
  // It appears only in a write deny.
  const denied = (profile: string) => profile.includes('(subpath "/Users/u/runs")');
  expect(denied(sandboxedProfile(p))).toBe(true);
  expect(denied(fullAccessProfile(p))).toBe(true);
  expect(denied(fullAccessProfile(p, { card: true }))).toBe(false);
});
