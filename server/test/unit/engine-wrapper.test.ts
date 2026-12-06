// The engine wrappers the server runs every turn (design §9, container): they must sit where only the
// server user can write, never in a folder shared with the engine user, or the agent could replace one with
// its own script and have the server run it.
import { expect, test } from "bun:test";
import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { engineWrapper, engineWrapperDir } from "../../src/core/engine-user.ts";
import { resolvePaths } from "../../src/core/paths.ts";

test("engine wrappers live in a 0700 folder of the server's, outside every folder shared with the agent", () => {
  const data = mkdtempSync(join(tmpdir(), "lm-wrap-"));
  const paths = resolvePaths(data, join(data, "user"));
  const wrapper = engineWrapper(paths, "/opt/krewbot/bin/claude", "agent");
  expect(dirname(wrapper)).toBe(engineWrapperDir(paths));
  for (const shared of [paths.run, paths.userDir, paths.engineState, join(data, "home")])
    expect(wrapper.startsWith(`${shared}/`)).toBe(false);
  expect(statSync(engineWrapperDir(paths)).mode & 0o777).toBe(0o700);
  expect(statSync(wrapper).mode & 0o777).toBe(0o700);
});
