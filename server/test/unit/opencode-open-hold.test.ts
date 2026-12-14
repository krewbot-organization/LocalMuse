// A chat turn the engine never takes (OpenCode didn't start, exit 1 as on a fresh machine) still calls `live.closed`:
// the turn runner's open-chat hold and token go with it, so a hosted machine can hand over and sleep.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCodeEngine } from "../../src/runtime/opencode/opencode-engine.ts";

test("a turn that fails before OpenCode takes the chat closes it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-oc-"));
  const engine = new OpenCodeEngine({
    stateDir: join(dir, "state"),
    runDir: join(dir, "run"),
    pluginDir: join(dir, "plugin"),
    configDir: join(dir, "opencode-config"),
    executable: "/usr/bin/false",
    provider: () => "opencode-free",
    fastModel: () => undefined,
    mcpCatalogToken: "t",
  } as never);
  let closed = 0;
  const outcome = await engine.runTurn(
    {
      chatId: "c1",
      prompt: "hi",
      images: [],
      cwd: dir,
      signal: new AbortController().signal,
      mcp: { url: "http://127.0.0.1:1/mcp", token: "tok", listed: [] },
      live: { idleMs: 60_000, closed: () => closed++ },
    } as never,
    { session() {}, text() {}, tool() {}, toolResult() {} } as never,
  );
  expect(outcome).toMatchObject({ ok: false, error: expect.stringContaining("OpenCode didn't start") });
  expect(closed).toBe(1);
}, 30_000);
