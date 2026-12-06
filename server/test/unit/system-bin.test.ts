// The programs the server runs itself, outside any sandbox, are the system's own: never one found on a PATH whose
// Homebrew folders the agent can write (a `git` put there would run as the server after every turn).
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { systemBin } from "../../src/core/system-bin.ts";

const SRC = join(import.meta.dir, "../../src");

function sources(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? sources(path) : path.endsWith(".ts") ? [path] : [];
  });
}

describe("systemBin", () => {
  test("a program in a system folder is run by its full path, whatever comes first on PATH", () => {
    const planted = mkdtempSync(join(tmpdir(), "krewbot-path-"));
    writeFileSync(join(planted, "ls"), "#!/bin/sh\necho planted\n");
    chmodSync(join(planted, "ls"), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${planted}:${path}`;
    try {
      expect(Bun.which("ls", { PATH: process.env.PATH })).toBe(join(planted, "ls"));
      expect(systemBin("ls")).toBe("/bin/ls");
    } finally {
      process.env.PATH = path;
    }
  });

  test("a program no system folder has keeps its name", () => {
    expect(systemBin("krewbot-no-such-program")).toBe("krewbot-no-such-program");
    expect(systemBin("ls", ["/nonexistent"])).toBe("ls");
  });

  test("the server starts no program by a bare name", () => {
    const bare: string[] = [];
    for (const file of sources(SRC)) {
      const text = readFileSync(file, "utf8");
      for (const m of text.matchAll(/Bun\.spawn(?:Sync)?\(\s*\[\s*"([a-z][\w-]*)"/g)) bare.push(`${file.slice(SRC.length + 1)}: ${m[1]}`);
    }
    expect(bare).toEqual([]);
  });
});

test("the Tailscale command line is never one found on PATH", () => {
  const planted = mkdtempSync(join(tmpdir(), "krewbot-path-"));
  writeFileSync(join(planted, "tailscale"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(planted, "tailscale"), 0o755);
  const p = Bun.spawnSync(
    ["bun", "-e", `import { tailscaleCli } from "${join(SRC, "tailscale/system-cert.ts")}"; console.log(String(tailscaleCli()))`],
    { env: { ...process.env, PATH: `${planted}:${process.env.PATH}` }, stdout: "pipe" },
  );
  expect(p.stdout.toString().trim()).not.toBe(join(planted, "tailscale"));
});
