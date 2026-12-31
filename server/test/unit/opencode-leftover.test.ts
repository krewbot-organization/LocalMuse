// A server that crashed or was killed left its OpenCode running for good, on the same data as the next one (seen
// 2026-12-31: four of them, up to 93 minutes after their server). The next start ends it first, and only it.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineOn } from "../support/opencode-owner.ts";

const root = realpathSync(mkdtempSync(join(tmpdir(), "lm-oc-left-")));
const pids = new Set<number>();
afterAll(() => {
  for (const pid of pids) if (runs(pid)) process.kill(pid, "SIGKILL");
  rmSync(root, { recursive: true, force: true });
});

function runs(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}
const folder = (name: string) => {
  const dir = join(root, name);
  mkdirSync(dir);
  return dir;
};
const notes = (dir: string) => readdirSync(join(dir, "notes")).filter((n) => n.endsWith(".pid"));

/** A server in a process of its own with its OpenCode up. */
async function server(dir: string, program?: string) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "../support/opencode-owner.ts"), dir, ...(program ? [program] : [])], {
    stdout: "pipe",
    stderr: "inherit",
  });
  pids.add(proc.pid);
  const { value } = await proc.stdout.getReader().read();
  const opencode = Number(new TextDecoder().decode(value));
  expect(opencode).toBeGreaterThan(1);
  pids.add(opencode);
  const crash = async () => {
    proc.kill("SIGKILL");
    await proc.exited;
    await Bun.sleep(300);
  };
  return { opencode, crash };
}

/** A stand-in OpenCode that keeps a file in its data folder open, and doesn't stop when asked. */
const stubborn = join(root, "opencode");
writeFileSync(
  stubborn,
  `#!/usr/bin/env bun
const { openSync, mkdirSync } = require("node:fs");
process.on("SIGTERM", () => {});
mkdirSync(process.env.XDG_DATA_HOME, { recursive: true });
openSync(process.env.XDG_DATA_HOME + "/opencode.db", "w");
const port = Number(process.argv.find((a) => a.startsWith("--port=")).slice(7));
Bun.serve({ port, hostname: "127.0.0.1", fetch: () => Response.json({}) });
`,
);
chmodSync(stubborn, 0o755);

test("OpenCode left by a killed server is ended before the next one starts", async () => {
  const dir = folder("real");
  const old = await server(dir);
  await old.crash();
  expect(runs(old.opencode)).toBe(true); // the fault: it outlives its server
  const next = await engineOn(dir).start();
  pids.add(next.pid);
  expect(runs(old.opencode)).toBe(false);
  expect(notes(dir)).toEqual([`opencode-${next.pid}.pid`]);
  next.kill();
}, 90_000);

test("one that doesn't stop when asked is killed; another KrewBot's, and a live server's, are left alone", async () => {
  const dir = folder("ours");
  const [old, other, live] = [await server(dir, stubborn), await server(folder("other"), stubborn), await server(dir, stubborn)];
  await old.crash();
  await other.crash();
  // The other one's pid, noted here as if ours had had it before: the same program, another data folder.
  writeFileSync(join(dir, "notes", `opencode-${other.opencode}.pid`), JSON.stringify({ server: 1_999_999, executable: stubborn }));
  // A note whose process is something else by now.
  writeFileSync(join(dir, "notes", `opencode-${process.pid}.pid`), JSON.stringify({ server: 1_999_999, executable: stubborn }));
  const next = await engineOn(dir, stubborn).start();
  pids.add(next.pid);
  expect([old, other, live].map((s) => runs(s.opencode))).toEqual([false, true, true]);
  expect(notes(dir).sort()).toEqual([`opencode-${live.opencode}.pid`, `opencode-${next.pid}.pid`].sort());
}, 90_000);
