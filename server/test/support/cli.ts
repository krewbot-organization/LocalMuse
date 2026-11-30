// Runs the real `krewbot` CLI against a test server, as a person or an agent would.
import type { TestServer } from "./harness.ts";

export function spawnCli(t: TestServer, args: string[], stdin?: string) {
  return Bun.spawn(["bun", "src/main.ts", ...args], {
    env: {
      ...process.env,
      KREWBOT_DATA_DIR: t.dirs.dataDir,
      KREWBOT_USER_DIR: t.dirs.userDir,
      KREWBOT_PORT: String(t.app.ports.internal),
    },
    stdin: stdin === undefined ? "pipe" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
}

export async function cli(t: TestServer, args: string[], stdin?: string) {
  const p = spawnCli(t, args, stdin ?? "");
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  return { out, err, code };
}
