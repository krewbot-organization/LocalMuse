// A KrewBot server's OpenCode engine in a process of its own, for tests that kill it: starts OpenCode on <folder> and
// prints its pid. bun opencode-owner.ts <folder> [program]
import { join } from "node:path";
import { OpenCodeEngine } from "../../src/runtime/opencode/opencode-engine.ts";

export function engineOn(dir: string, executable?: string) {
  const engine = new OpenCodeEngine({
    stateDir: join(dir, "state"),
    runDir: join(dir, "run"),
    notesDir: join(dir, "notes"),
    pluginDir: join(dir, "plugin"),
    configDir: join(dir, "opencode-config"),
    executable,
    provider: () => "opencode-free",
    fastModel: () => undefined,
    mcpCatalogToken: "t",
  } as never) as any;
  const start = async (): Promise<{ pid: number; kill(): void }> =>
    (await engine.serve([engine.executable], dir, engine.env({}, "pw"), "pw", false)).proc;
  return { start };
}

if (import.meta.main) {
  const [dir, executable] = process.argv.slice(2);
  console.log((await engineOn(dir!, executable).start()).pid);
  setInterval(() => {}, 60_000);
}
