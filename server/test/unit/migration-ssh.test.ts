// The move's ssh (live migration, design §17) connects and nothing more: no agent forwarding, no LocalCommand, and
// no forwarding from the user's ssh config on commands; the data tunnel keeps its own -L.
import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Ssh } from "../../src/migration/ssh.ts";

const dir = mkdtempSync(join(tmpdir(), "krewbot-ssh-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

test("commands go without agent forwarding, local commands or forwardings", async () => {
  const log = join(dir, "argv");
  const bin = join(dir, "ssh");
  writeFileSync(bin, `#!/bin/sh\nprintf '%s\\n' "$@" > "${log}"\n`);
  chmodSync(bin, 0o755);
  expect((await new Ssh("root@vps.example:2222", bin).run("true")).code).toBe(0);
  const argv = readFileSync(log, "utf8").trim().split("\n");
  for (const o of ["ForwardAgent=no", "PermitLocalCommand=no", "ClearAllForwardings=yes", "BatchMode=yes"])
    expect(argv[argv.indexOf(o) - 1]).toBe("-o");
  // Options before the host: ssh reads what follows it as the command.
  expect(argv.slice(-2)).toEqual(["root@vps.example", "true"]);
});

test("the tunnel still forwards (an ssh that honors ClearAllForwardings)", async () => {
  const server: Server = createServer((s) => s.end("hi")).listen(0, "127.0.0.1");
  await new Promise((r) => server.once("listening", r));
  const remotePort = (server.address() as { port: number }).port;
  const tunnel = await new Ssh("root@vps.example", join(import.meta.dir, "../support/fake-host/ssh")).tunnel(remotePort);
  try {
    expect(tunnel.localPort).toBeGreaterThan(0);
  } finally {
    tunnel.close();
    server.close();
  }
}, 30_000);
