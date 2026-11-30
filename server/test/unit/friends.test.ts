import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { cleanName, GIVE_UP_MS, nextRetryAt } from "../../src/friends/friends.ts";
import { friendSessionProfile } from "../../src/permissions/sandbox.ts";

describe("friends", () => {
  test("retries come 1, 5 and 15 minutes after a message, then hourly, each within ±10%", () => {
    const t0 = 1_000_000_000;
    const at = (now: number) => nextRetryAt(t0, now) - t0;
    for (let i = 0; i < 50; i++) {
      expect(at(t0)).toBeGreaterThanOrEqual(54_000);
      expect(at(t0)).toBeLessThanOrEqual(66_000);
      expect(at(t0 + 61_000)).toBeGreaterThanOrEqual(270_000);
      expect(at(t0 + 16 * 60_000)).toBeGreaterThanOrEqual(3600_000 - 360_000);
      expect(at(t0 + 5 * 3600_000 + 1)).toBeGreaterThanOrEqual(6 * 3600_000 - 360_000);
    }
    expect(GIVE_UP_MS).toBe(3 * 24 * 3600_000);
  });

  test("names from the other side lose control characters, quotes and line breaks", () => {
    expect(cleanName('Mar"co‮\n<b>Rossi</b>')).toBe("Marco bRossi/b");
    expect(cleanName("  a   b  ")).toBe("a b");
    expect(cleanName("x".repeat(100))).toHaveLength(60);
  });

  test("a friend session's sandbox denies by default: only its own folders, no other file or network", () => {
    const p = friendSessionProfile({ folders: ["/Users/a/friends"], readable: ["/opt/engine"], protectedPaths: ["/Users/a/db"], tmp: [] });
    expect(p).toContain("(deny default)");
    expect(p).not.toContain("(allow default)");
    expect(p).toContain('(allow process-exec (subpath "/opt/engine"))');
    expect(p).toContain('(remote ip "localhost:*")');
    expect(p).not.toContain("remote tcp");
    expect(friendSessionProfile({ folders: [], readable: [], protectedPaths: [], tmp: [], remote: { port: 443 } })).toContain(
      '(allow network-outbound (remote tcp "*:443"))',
    );
  });

  test.skipIf(process.platform !== "darwin")("under that sandbox, a process reads and writes only its own folders", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "friend-sb-")));
    const own = join(base, "own");
    const other = join(base, "other");
    mkdirSync(own);
    mkdirSync(other);
    writeFileSync(join(other, "secret"), "no");
    const profile = friendSessionProfile({ folders: [own], readable: ["/bin"], protectedPaths: [], tmp: [] });
    const run = (cmd: string) =>
      Bun.spawnSync(["/usr/bin/sandbox-exec", "-p", profile, "/bin/sh", "-c", cmd], { stderr: "pipe", stdout: "pipe" });
    try {
      expect(run(`echo hi > '${own}/f' && /bin/cat '${own}/f'`).stdout.toString()).toBe("hi\n");
      expect(run(`/bin/cat '${other}/secret'`).exitCode).not.toBe(0);
      expect(run(`echo x > '${other}/new'`).exitCode).not.toBe(0);
      expect(run(`/bin/ls '${homedir()}'`).exitCode).not.toBe(0);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});
