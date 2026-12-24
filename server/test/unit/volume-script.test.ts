// The hosted volume's boot step (container/volume.sh): never starts without its key, and moves the data from
// before into the encrypted folder file by file. The mount itself needs Linux and FUSE (checked on staging).
import { expect, test } from "bun:test";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const SCRIPT = resolve(import.meta.dir, "../../../container/volume.sh");
const run = (args: string[], env: Record<string, string> = {}) => {
  const r = Bun.spawnSync(["sh", SCRIPT, ...args], { env: { PATH: process.env.PATH!, ...env } });
  return { code: r.exitCode, out: r.stdout.toString() + r.stderr.toString() };
};

test("without its key the assistant doesn't start", () => {
  const r = run([], { KREWBOT_KEY_FILE: join(tmpdir(), "no-such-key") });
  expect(r.code).not.toBe(0);
  expect(r.out).toContain("volume: no key: not starting");
});

test("the data from before moves in whole, the encrypted folder stays, nothing plain is left", () => {
  const dir = mkdtempSync(join(tmpdir(), "volume-"));
  const from = join(dir, "from");
  const to = join(dir, "to");
  mkdirSync(join(from, ".krewbot-volume"), { recursive: true });
  writeFileSync(join(from, ".krewbot-volume", "gocryptfs.conf"), "settings");
  mkdirSync(join(from, "home", ".local"), { recursive: true });
  writeFileSync(join(from, "chats.db"), "chat", { mode: 0o600 });
  linkSync(join(from, "chats.db"), join(from, "chats-link.db"));
  writeFileSync(join(from, "home", ".local", "tool"), "tool");
  mkdirSync(to);
  const r = run(["--migrate", from, to]);
  expect(r.code).toBe(0);
  expect(readFileSync(join(to, "chats.db"), "utf8")).toBe("chat");
  expect(statSync(join(to, "chats.db")).mode & 0o777).toBe(0o600);
  expect(statSync(join(to, "chats.db")).ino).toBe(statSync(join(to, "chats-link.db")).ino);
  expect(readFileSync(join(to, "home", ".local", "tool"), "utf8")).toBe("tool");
  expect(existsSync(join(to, ".krewbot-volume"))).toBe(false);
  expect(readdirSync(from)).toEqual([".krewbot-volume"]);
  expect(readFileSync(join(from, ".krewbot-volume", "gocryptfs.conf"), "utf8")).toBe("settings");
  // Run again (a reboot): nothing to do.
  expect(run(["--migrate", from, to])).toEqual({ code: 0, out: "" });
});

test("the image encrypts the volume before anything else touches /data", () => {
  const entry = readFileSync(resolve(import.meta.dir, "../../../container/Dockerfile"), "utf8");
  const volume = entry.indexOf("volume.sh || exit 1");
  expect(volume).toBeGreaterThan(0);
  for (const later of ["firewall.sh", "storage.sh", "chown krewbot:krewbot /data"])
    expect(entry.indexOf(later, volume)).toBeGreaterThan(volume);
});

test("the image's gocryptfs is 2.6 or later (2.5.1 lets concurrent calls run as the wrong user)", () => {
  const entry = readFileSync(resolve(import.meta.dir, "../../../container/Dockerfile"), "utf8");
  expect(entry).toMatch(/apt-get install [^\n]*-t "\$VERSION_CODENAME-backports" gocryptfs/);
  expect(entry).toContain("gocryptfs -version | grep -Eq '^gocryptfs v?2\\.([6-9]|[1-9][0-9])\\.'");
  // Not also from the stable release in the main install.
  expect(entry).not.toMatch(/fuse3 gocryptfs/);
});
