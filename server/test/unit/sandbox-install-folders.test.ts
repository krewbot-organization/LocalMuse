// The sandbox closes the install folders for writing (/usr/local, /opt/homebrew, /Users/Shared, /Applications):
// what's put there runs later outside the sandbox. Installs go through run_outside_sandbox's card, and the agent is
// told so when one is blocked. Run under the real profile (macOS only), with a throwaway file name, removed after.
import { describe, expect, test } from "bun:test";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sandboxHint } from "../../src/permissions/access.ts";
import { accessSummary } from "../../src/permissions/access-text.ts";
import { INSTALL_FOLDERS, sandboxedProfile } from "../../src/permissions/sandbox.ts";

const writable = (d: string) => {
  try {
    accessSync(d, constants.W_OK);
    return true;
  } catch {
    return false;
  }
};

describe.skipIf(process.platform !== "darwin")("the install folders, sandboxed", () => {
  test("a write in each is refused; the workspace and /tmp stay open", () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "lm-install-home-")));
    const ws = join(home, "KrewBot/workspace");
    const profile = sandboxedProfile({ home, writable: [ws], engineState: join(home, "engine"), readable: [], protectedPaths: [] });
    for (const d of ["/usr/local", "/opt/homebrew", "/Users/Shared", "/Applications"]) expect(profile).toContain(`(subpath "${d}")`);
    const file = join(home, "p.sb");
    writeFileSync(file, profile);
    const name = `krewbot-sandbox-test-${process.pid}-${Date.now()}`;
    const run = (cmd: string) => Bun.spawnSync(["/usr/bin/sandbox-exec", "-f", file, "/bin/sh", "-c", cmd], { stderr: "pipe" });
    let tried = 0;
    try {
      for (const folder of INSTALL_FOLDERS) {
        // The folder itself or its bin/, wherever this account can write without the sandbox.
        const dir = [folder, `${folder}/bin`].find((d) => existsSync(d) && writable(d));
        if (!dir) continue;
        tried++;
        const p = run(`echo x > '${dir}/${name}'`);
        expect(p.exitCode).not.toBe(0);
        expect(p.stderr.toString()).toContain("Operation not permitted");
        expect(existsSync(`${dir}/${name}`)).toBe(false);
      }
      expect(run(`echo x > '${tmpdir()}/${name}'`).exitCode).toBe(0);
      // ~/Applications (an Always by path covers apps there) is in the home folder, closed too.
      mkdirSync(join(home, "Applications"));
      expect(run(`echo x > '${home}/Applications/${name}'`).exitCode).not.toBe(0);
      expect(existsSync(join(home, "Applications", name))).toBe(false);
      expect(tried).toBeGreaterThan(0); // /Users/Shared is writable on every Mac
    } finally {
      for (const folder of INSTALL_FOLDERS) for (const d of [folder, `${folder}/bin`]) rmSync(`${d}/${name}`, { force: true });
      rmSync(`${tmpdir()}/${name}`, { force: true });
      rmSync(home, { recursive: true, force: true });
    }
  });
});

test("a blocked install tells the agent to use the card", () => {
  const hint = sandboxHint(
    "Error: Permission denied @ dir_s_mkdir - /usr/local/Cellar/x: Operation not permitted",
    ["/Users/alex"],
    ["/Users/alex/KrewBot/workspace"],
  );
  expect(hint).toContain("run_outside_sandbox");
  expect(accessSummary({ sandboxed: true, onMac: true })).toContain("run the install with run_outside_sandbox");
});
