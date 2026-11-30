// The guard that keeps tests from opening anything on the developer's Mac (test/support/no-open.ts, preloaded):
// `open` from the test process, by name or by path, sync or not, and `open` found on the PATH by a child process.
// It asks `open -h`, which opens nothing even if the guard were broken.
import { describe, expect, test } from "bun:test";
import { allowOpen, isOpen, refusedOpens } from "../support/no-open.ts";

test("open is recognized by name or path, nothing else is", () => {
  expect(isOpen(["open", "https://example.com"])).toBe(true);
  expect(isOpen(["/usr/bin/open", "-g", "-a", "Google Chrome"])).toBe(true);
  expect(isOpen(["opencode", "serve"])).toBe(false);
  expect(isOpen(["/bin/sh", "-c", "true"])).toBe(false);
  expect(isOpen([])).toBe(false);
});

describe.skipIf(process.platform !== "darwin")("on a Mac", () => {
  test("Bun.spawn and Bun.spawnSync of open are refused, with what was asked", () => {
    const before = refusedOpens().length;
    expect(() => Bun.spawn(["/usr/bin/open", "-h"], { stdout: "ignore", stderr: "ignore" })).toThrow("tests never open apps or pages");
    expect(() => Bun.spawnSync({ cmd: ["open", "-h"], stdout: "ignore", stderr: "ignore" })).toThrow("tests never open apps or pages");
    expect(refusedOpens().slice(before)).toEqual(["/usr/bin/open -h", "open -h"]);
    // Everything else still runs.
    expect(Bun.spawnSync(["true"]).exitCode).toBe(0);
  });

  test("a child process (an engine, a script) finds a stand-in open on its PATH that refuses", () => {
    const r = Bun.spawnSync(["/bin/sh", "-c", "open -h"], { stdout: "pipe", stderr: "pipe" });
    expect(r.exitCode).toBe(1);
    expect(r.stderr.toString()).toContain("refused: open -h");
  });

  test("a test can opt in, and back out", () => {
    allowOpen(true);
    try {
      expect(() => Bun.spawnSync(["open", "-h"], { stdout: "ignore", stderr: "ignore" })).not.toThrow();
    } finally {
      allowOpen(false);
    }
    expect(() => Bun.spawnSync(["open", "-h"], { stdout: "ignore", stderr: "ignore" })).toThrow("tests never open apps or pages");
  });
});
