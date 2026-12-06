// A stand-in for a frozen Chrome (the hosted incident of 2026-12-04): it ignores SIGTERM, and so do the processes it
// started (a renderer; a zygote with a child of its own). It answers every DevTools call with {}, Browser.close too,
// and goes on running. Nothing draws: no window on the developer's Mac.
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const CDP = `
const port = Number(process.argv.find((a) => a.startsWith("--remote-debugging-port="))?.split("=")[1]);
Bun.serve({
  hostname: "127.0.0.1",
  port,
  fetch(req, server) {
    if (new URL(req.url).pathname === "/json/version")
      return Response.json({ webSocketDebuggerUrl: "ws://127.0.0.1:" + port + "/devtools/browser/fake" });
    return server.upgrade(req) ? undefined : new Response("no", { status: 400 });
  },
  websocket: { message: (ws, m) => ws.send(JSON.stringify({ id: JSON.parse(String(m)).id, result: {} })) },
});
`;

/** Writes the fake into `dir`; returns the executable to launch as Chrome (with --remote-debugging-port). */
export function fakeChrome(dir: string): string {
  writeFileSync(join(dir, "cdp.ts"), CDP);
  const exe = join(dir, "chrome");
  writeFileSync(
    exe,
    `#!/bin/sh
trap '' TERM
sleep 600 &
sh -c 'sleep 600 & wait' &
exec "${process.execPath}" "${join(dir, "cdp.ts")}" "$@"
`,
  );
  chmodSync(exe, 0o755);
  return exe;
}

export const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
