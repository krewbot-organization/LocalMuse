// The agent's processes don't inherit KrewBot.app's macOS permissions (security review 2026-12-06): on a Mac the
// engine starts through krewbot-disclaim, next to the server binary, which becomes the engine in place (same process,
// so the server's kill reaches it). The real helper, built here from its source (macOS only), in a throwaway folder.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeEngine } from "../../src/runtime/claude/claude-engine.ts";
import { disclaimed, disclaimHelper } from "../../src/runtime/disclaim.ts";

const source = join(import.meta.dir, "../../../apps/Mac/Helpers/krewbot-disclaim.c");
let dir: string;
let helper: string;
const execPath = process.execPath;

describe.skipIf(process.platform !== "darwin")("krewbot-disclaim", () => {
  beforeAll(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "lm-disclaim-")));
    helper = join(dir, "krewbot-disclaim");
    const cc = Bun.spawnSync(["/usr/bin/perl", "-e", "alarm 60; exec @ARGV", "/usr/bin/clang", "-O2", "-o", helper, source], {
      stderr: "pipe",
    });
    expect(cc.stderr.toString()).toBe("");
    // As in KrewBot.app: the helper next to the server binary.
    Object.defineProperty(process, "execPath", { value: join(dir, "krewbot-server"), configurable: true });
  });
  afterAll(() => {
    Object.defineProperty(process, "execPath", { value: execPath, configurable: true });
    rmSync(dir, { recursive: true, force: true });
  });

  test("it becomes the program in place, and refuses to run it any other way", () => {
    const p = Bun.spawnSync(["/usr/bin/perl", "-e", "alarm 10; exec @ARGV", helper, "/bin/sh", "-c", "echo $$; exit 3"], {
      stdout: "pipe",
    });
    expect(p.exitCode).toBe(3);
    // perl execs the helper, which execs sh: one process all along.
    expect(Number(p.stdout.toString().trim())).toBe(p.pid);
    const missing = Bun.spawnSync([helper, join(dir, "nothing")], { stderr: "pipe" });
    expect(missing.exitCode).toBe(127);
  });

  test("the sandboxed engine starts through it", async () => {
    expect(disclaimHelper()).toBe(helper);
    expect(disclaimed(["/bin/sh"])).toEqual([helper, "/bin/sh"]);
    const engine = new ClaudeEngine({ configDir: join(dir, "config"), runDir: join(dir, "run"), executable: "/bin/sh" });
    const script = await (engine as unknown as { sandboxWrapper(profile: string): Promise<string> }).sandboxWrapper(
      "(version 1)\n(allow default)\n",
    );
    expect(readFileSync(script, "utf8")).toStartWith(`#!/bin/sh\nexec '${helper}' '/usr/bin/sandbox-exec' '-f' `);
    const run = Bun.spawnSync(["/usr/bin/perl", "-e", "alarm 10; exec @ARGV", script, "-c", "echo engine-ran"], { stdout: "pipe" });
    expect(run.stdout.toString()).toBe("engine-ran\n");
  });
});
