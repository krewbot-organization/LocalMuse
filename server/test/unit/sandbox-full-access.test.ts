// Full access still has a floor the kernel holds (security review 2026-12-06): KrewBot's own data folder (secret.key
// with it) stays closed but for the engine's folders, every shell startup file and git's config stay read-only, and
// the user's own files aren't deleted, so `rm -fr ~` can't wipe the home folder. A command the user allowed on its
// card may delete. Run under the real profile (macOS only), in a throwaway home folder, removed after.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fullAccessProfile, type SandboxPaths } from "../../src/permissions/sandbox.ts";

let home: string;
let paths: SandboxPaths;
const run = (profile: string, cmd: string) => {
  const file = join(home, "..", `${home.split("/").pop()}.sb`);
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
    const data = join(home, "Library/Application Support/KrewBot");
    for (const d of [
      "Documents/notes",
      "Downloads",
      "Desktop",
      "KrewBot/workspace",
      "Library/Caches",
      ".config/fish",
      `${data}/engines`,
      `${data}/run`,
    ])
      mkdirSync(join(home, d.startsWith("/") ? d.slice(home.length + 1) : d), { recursive: true });
    writeFileSync(join(home, "Documents/notes/a.txt"), "mine");
    writeFileSync(join(home, "Downloads/b.zip"), "x");
    writeFileSync(join(data, "secret.key"), "key");
    writeFileSync(join(data, "krewbot.sqlite"), "db");
    writeFileSync(join(data, "run/wrapper.sh"), "echo run");
    paths = {
      home,
      writable: [join(home, "KrewBot/workspace")],
      engineState: join(data, "engines"),
      readable: [],
      protectedPaths: [join(data, "krewbot.sqlite"), join(data, "secret.key")],
      readOnly: [join(data, "run")],
      dataDir: data,
    };
  });
  afterAll(() => {
    rmSync(home, { recursive: true, force: true });
    rmSync(`${home}.sb`, { force: true });
  });

  test("KrewBot's data folder is closed but for the engine's own folders", () => {
    const p = fullAccessProfile(paths);
    const data = paths.dataDir!;
    expect(run(p, `cat '${data}/secret.key'`).exitCode).not.toBe(0);
    expect(run(p, `ls '${data}'`).exitCode).not.toBe(0);
    expect(run(p, `echo x > '${data}/new-file'`).exitCode).not.toBe(0);
    expect(run(p, `echo s > '${paths.engineState}/session' && cat '${paths.engineState}/session'`).stdout.toString()).toBe("s\n");
    expect(run(p, `cat '${data}/run/wrapper.sh'`).stdout.toString()).toBe("echo run");
    expect(run(p, `echo x >> '${data}/run/wrapper.sh'`).exitCode).not.toBe(0);
  });

  test("startup files and git's config are read-only; other files in the home folder are open", () => {
    const p = fullAccessProfile(paths);
    for (const f of [".zshenv", ".zlogin", ".bash_login", ".config/fish/config.fish", ".gitconfig"]) {
      const r = run(p, `echo 'x' >> '${home}/${f}'`);
      expect([f, r.exitCode === 0]).toEqual([f, false]);
      expect(existsSync(join(home, f))).toBe(false);
    }
    expect(run(p, `echo ok > '${home}/Documents/notes/new.txt'`).exitCode).toBe(0);
    expect(run(p, `echo ok > '${home}/.npmrc-test' && rm '${home}/.npmrc-test'`).exitCode).toBe(0);
  });

  test("a wipe of the home folder deletes none of the user's files; the card's command can", () => {
    const p = fullAccessProfile(paths);
    run(p, `rm -fr '${home}/Documents' '${home}/Downloads' '${home}/Desktop'; rm -fr '${home}/KrewBot/workspace/'*`);
    expect(existsSync(join(home, "Documents/notes/a.txt"))).toBe(true);
    expect(existsSync(join(home, "Downloads/b.zip"))).toBe(true);
    expect(existsSync(join(home, "Desktop"))).toBe(true);
    // Its own scratch and caches are still its own to delete.
    expect(run(p, `mkdir -p '${home}/Library/Caches/x' && rm -r '${home}/Library/Caches/x'`).exitCode).toBe(0);
    const card = fullAccessProfile(paths, { card: true });
    expect(run(card, `rm '${home}/Downloads/b.zip'`).exitCode).toBe(0);
    expect(existsSync(join(home, "Downloads/b.zip"))).toBe(false);
    // The card's command still can't reach KrewBot's data.
    expect(run(card, `cat '${paths.dataDir}/secret.key'`).exitCode).not.toBe(0);
  });
});
