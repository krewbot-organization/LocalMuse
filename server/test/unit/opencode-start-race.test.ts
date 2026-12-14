// Two OpenCodes starting at once on a fresh state folder race on its database setup and one exits 1 (seen on a new
// hosted assistant: the model list's short-lived OpenCode and the welcome turn's). The engine starts them one at a time:
// the next starts only once the one before answers.
import { expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { OpenCodeEngine } from "../../src/runtime/opencode/opencode-engine.ts";

test("OpenCode processes start one at a time", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-oc-race-"));
  const events = join(dir, "events");
  writeFileSync(events, "");
  // A stand-in OpenCode: notes its start, takes 300 ms to answer (its database setup), then notes it's ready.
  const fake = join(dir, "opencode");
  writeFileSync(
    fake,
    `#!/usr/bin/env bun
const { appendFileSync } = require("node:fs");
const port = Number(process.argv.find((a) => a.startsWith("--port=")).slice(7));
appendFileSync(${JSON.stringify(events)}, "start\\n");
await Bun.sleep(300);
Bun.serve({ port, hostname: "127.0.0.1", fetch: () => Response.json({}) });
appendFileSync(${JSON.stringify(events)}, "ready\\n");
`,
  );
  chmodSync(fake, 0o755);
  const engine = new OpenCodeEngine({
    stateDir: join(dir, "state"),
    runDir: dir,
    pluginDir: join(dir, "plugin"),
    configDir: join(dir, "opencode-config"),
    executable: fake,
    provider: () => "opencode-free",
    fastModel: () => undefined,
    mcpCatalogToken: "t",
  } as never);
  const serve = () => (engine as any).serve([fake], dir, { PATH: process.env.PATH! }, "pw", false);
  const started = await Promise.all([serve(), serve()]);
  for (const s of started) s.proc.kill();
  expect(readFileSync(events, "utf8").trim().split("\n")).toEqual(["start", "ready", "start", "ready"]);
}, 30_000);
