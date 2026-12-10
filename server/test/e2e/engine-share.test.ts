// The container's engines run as their own user (design §6): every folder and file they need must be shared
// with its group when the server starts, including the ones the engines make themselves. Found live: the
// OpenCode guard plugin was written owner-only after sharing, so OpenCode (as the engine user) couldn't load
// it, and every KrewBot tool failed with "can only be used during a chat turn".
import { expect, test } from "bun:test";
import { statSync } from "node:fs";
import { join } from "node:path";
import { startTestServer } from "../support/harness.ts";

test("on a fresh data folder the engines' own folders and the guard plugin are shared with the engine user", async () => {
  // Sharing sets the process umask (the server's whole life); the other test files share this process.
  const umask = process.umask();
  const t = await startTestServer({ onMac: false, sandbox: false, engineUser: { name: "agent", gid: process.getgid!() } });
  try {
    const state = join(t.dirs.dataDir, "engines");
    for (const dir of ["opencode", "claude"]) expect(statSync(join(state, dir)).mode & 0o070).toBe(0o070);
    // The guard plugin (security audit #8): the server's, the engine user reads it and can't write it or its folder.
    const plugin = join(t.dirs.dataDir, "opencode-guard");
    expect(statSync(plugin).mode & 0o7777).toBe(0o2750);
    expect(statSync(join(plugin, "index.js")).mode & 0o777).toBe(0o640);
    expect(statSync(join(plugin, "index.js")).gid).toBe(process.getgid!());
    // OpenCode's config folder the same way: the server's, read-only for the engine user.
    expect(statSync(join(t.dirs.dataDir, "opencode-config")).mode & 0o7777).toBe(0o2750);
    // A friend session's own engine folders too (found live on a hosted machine: OpenCode, as the engine
    // user, couldn't start in its owner-only folders, so every friend conversation failed at once).
    const friend = join(state, "friends", "state");
    for (const dir of ["opencode", "opencode/run", "opencode/tmp", "tmp"]) expect(statSync(join(friend, dir)).mode & 0o070).toBe(0o070);
  } finally {
    await t.stop();
    process.umask(umask);
  }
});
