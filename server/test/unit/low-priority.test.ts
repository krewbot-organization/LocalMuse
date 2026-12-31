// Work the server starts runs below the server on Linux (a hosted machine): nice 10 and oom_score_adj 500 above the
// server's own, so a
// machine throttled to its CPU baseline still gives the server what it needs first, and out of memory the kernel
// kills the work, not the server. A Mac is left as it was.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { getPriority, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { launchChrome } from "../../src/browser/chrome.ts";
import { lowPriority, WORK_NICE, workOomScoreAdj } from "../../src/core/low-priority.ts";

const linux = process.platform === "linux";

test("elsewhere than Linux the command is unchanged", () => {
  const argv = ["/usr/bin/git", "status", "--short"];
  expect(lowPriority(argv, "darwin")).toBe(argv);
  expect(lowPriority(argv, "linux")).toEqual(expect.arrayContaining(argv));
  expect(lowPriority(argv, "linux").slice(-3)).toEqual(argv);
});

test("the work's oom_score_adj is 500 above the server's own, at most 1000", () => {
  expect(workOomScoreAdj(0)).toBe(500);
  expect(workOomScoreAdj(300)).toBe(800);
  // A server started at 500 or more (some CI runners start every job there): the work is still above it.
  expect(workOomScoreAdj(500)).toBe(1000);
  expect(workOomScoreAdj(900)).toBe(1000);
  expect(workOomScoreAdj(-1000)).toBe(-500);
  expect(lowPriority(["true"], "linux", 600)[2]).toContain("echo 1000 > /proc/self/oom_score_adj");
});

describe.skipIf(!linux)("on Linux", () => {
  test("the started command and what it starts run at nice 10, oom_score_adj 500 above the server's; the server's own are untouched", async () => {
    // The server's own oom_score_adj is whatever it was started with (0 in the container; some CI runners start
    // every job at 500): starting work never changes it.
    const own = readFileSync("/proc/self/oom_score_adj", "utf8").trim();
    const ownNice = getPriority();
    // `nice` with no arguments prints its own niceness: a grandchild of the server, so inherited.
    const p = Bun.spawn(lowPriority(["sh", "-c", 'echo "$$"; nice; cat /proc/self/oom_score_adj']), { stdout: "pipe" });
    const [pid, nice, oom] = (await new Response(p.stdout).text()).trim().split("\n");
    expect(await p.exited).toBe(0);
    // The pid the server holds is the command's own (sh and nice exec into it), for killing and the stuck watch.
    expect(Number(pid)).toBe(p.pid);
    expect(Number(nice)).toBe(ownNice + WORK_NICE);
    expect(Number(oom)).toBe(Math.min(1000, Number(own) + 500));
    expect(Number(oom)).toBeGreaterThan(Number(own));
    expect(getPriority()).toBe(ownNice);
    expect(readFileSync("/proc/self/oom_score_adj", "utf8").trim()).toBe(own);
  });

  test("the browser runs below the server", async () => {
    const dir = mkdtempSync(join(tmpdir(), "chrome-low-"));
    const display = process.env.DISPLAY;
    process.env.DISPLAY ??= ":99";
    try {
      // A stand-in Chromium: notes its niceness and oom_score_adj, answers every command on fd 4.
      const exe = join(dir, "chromium");
      writeFileSync(
        exe,
        `#!/bin/bash\n{ nice; cat /proc/self/oom_score_adj; } > "${dir}/priority"\n# As Chromium does (measured in the image): its browser process puts itself back at 0.\necho 0 > /proc/self/oom_score_adj\nwhile IFS= read -r -d '' line <&3; do id=$(echo "$line" | sed -E 's/^\\{"id":([0-9]+).*/\\1/'); printf '{"id":%s,"result":{}}\\0' "$id" >&4; done\n`,
      );
      chmodSync(exe, 0o755);
      const engine = await launchChrome(join(dir, "profile"), { exe, viewport: { width: 800, height: 600 }, pipe: true });
      expect(await engine.cdp.send("Target.getTargets")).toEqual({});
      expect(readFileSync(join(dir, "priority"), "utf8").trim().split("\n")).toEqual([String(WORK_NICE), String(workOomScoreAdj())]);
      // It lowered itself back to the server's: raised again once it's up.
      expect(readFileSync(`/proc/${engine.pid}/oom_score_adj`, "utf8").trim()).toBe(String(workOomScoreAdj()));
      await engine.close();
    } finally {
      if (display === undefined) delete process.env.DISPLAY;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

// Every process the server starts goes through lowPriority, so a new one can't forget it. Left at the server's own
// priority: what is part of the server itself, and what runs only on a Mac. Synchronous spawns (spawnSync) are the
// server's own steps by nature: the server waits on them, so they stay at its priority.
const SERVER_OWN: Record<string, { calls: number; why: string }> = {
  "app.ts": { calls: 1, why: "opens a link in the Mac's browser (Mac only)" },
  "net/tls.ts": { calls: 1, why: "the server's own certificate, made once at its start" },
  "core/flush.ts": { calls: 1, why: "the server's own flush before a hand-over or shutdown, which must finish in time" },
  "runtime/opencode/leftover.ts": { calls: 1, why: "ps and lsof at the server's start, which the first OpenCode waits for" },
  "secrets/secret-store.ts": { calls: 2, why: "the Mac's Keychain (Mac only)" },
  "browser/chrome.ts": { calls: 2, why: "`open` and osascript for the person's Chrome (Mac only)" },
  "browser/chrome-access.ts": { calls: 2, why: "Mac permissions (Mac only)" },
  "browser/user-chrome.ts": { calls: 2, why: "the person's own Chrome (Mac only)" },
  "tailscale/tailscale.ts": { calls: 1, why: "the server's network link" },
  "tailscale/system-cert.ts": { calls: 1, why: "the server's own certificate" },
  "migration/ssh.ts": { calls: 2, why: "a move's ssh from the Mac (Mac only)" },
};

test("every process the server starts runs as work, except the server's own", () => {
  const src = join(import.meta.dir, "../../src");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((f) => {
      const p = join(dir, f);
      return statSync(p).isDirectory() ? files(p) : p.endsWith(".ts") ? [p] : [];
    });
  const unwrapped: Record<string, number> = {};
  for (const file of files(src)) {
    const text = readFileSync(file, "utf8");
    // Names a file takes from lowPriority: `const [cmd, ...args] = lowPriority(...)`.
    const names = [...text.matchAll(/const \[(\w+), \.\.\.(\w+)\] = lowPriority\(/g)].map((m) => m[1]!);
    for (const m of text.matchAll(/(?<![\w.])(?:Bun\.spawn|spawn)\(/g)) {
      const firstArg = text.slice(m.index + m[0].length, m.index + m[0].length + 200).trimStart();
      if (firstArg.startsWith("lowPriority(") || names.some((n) => firstArg.startsWith(`${n}!`) || firstArg.startsWith(`[${n}!`))) continue;
      const name = relative(src, file);
      unwrapped[name] = (unwrapped[name] ?? 0) + 1;
    }
  }
  expect(unwrapped).toEqual(Object.fromEntries(Object.entries(SERVER_OWN).map(([f, { calls }]) => [f, calls])));
});
