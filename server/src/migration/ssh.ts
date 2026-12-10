// The migration target is reached with this Mac's own ssh and keys (decisions of 2026-11-08): commands,
// and a tunnel the data goes through. BatchMode: never a password prompt the server can't answer. Never the
// user's ssh-agent or a LocalCommand from their ssh config: the target only gets this one login.
import { createServer } from "node:net";
import type { Subprocess } from "bun";
import { systemBin } from "../core/system-bin.ts";

export interface SshResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** `user@host`, `host`, or a name from ~/.ssh/config. No options, no spaces: it's passed as one argument. */
export function validSshTarget(target: string): boolean {
  return /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9._-]+(?::\d{1,5})?$/.test(target) && !target.startsWith("-");
}

export class Ssh {
  /** ssh itself; tests point this at a fake. */
  constructor(
    readonly target: string,
    private readonly bin = systemBin("ssh"),
  ) {
    if (!validSshTarget(target)) throw new Error(`Not an SSH address: ${target}`);
  }

  private base(): string[] {
    const [hostPart, port] = this.target.split(":");
    return [
      this.bin,
      "-o",
      "BatchMode=yes",
      "-o",
      "StrictHostKeyChecking=accept-new",
      "-o",
      "ConnectTimeout=15",
      "-o",
      "ServerAliveInterval=15",
      "-o",
      "ForwardAgent=no",
      "-o",
      "PermitLocalCommand=no",
      ...(port ? ["-p", port] : []),
      hostPart!,
    ];
  }

  /** Run a shell command on the target; `input` goes to its stdin. */
  async run(command: string, input?: string): Promise<SshResult> {
    // No forwardings from the user's ssh config on commands (not on the tunnel: it would drop its own -L).
    const base = this.base();
    const p = Bun.spawn([...base.slice(0, -1), "-o", "ClearAllForwardings=yes", base.at(-1)!, command], {
      stdin: input === undefined ? "ignore" : "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env: process.env,
    });
    if (input !== undefined && p.stdin) {
      p.stdin.write(input);
      await p.stdin.end();
    }
    const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
    return { code, stdout, stderr };
  }

  /** Forward a free local port to `remotePort` on the target's loopback. */
  async tunnel(remotePort: number): Promise<Tunnel> {
    const localPort = await freePort();
    const p = Bun.spawn(
      [
        ...this.base().slice(0, -1),
        "-N",
        "-o",
        "ExitOnForwardFailure=yes",
        "-L",
        `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`,
        this.base().at(-1)!,
      ],
      {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        env: process.env,
      },
    );
    const tunnel = new Tunnel(p, localPort);
    await tunnel.ready();
    return tunnel;
  }
}

export class Tunnel {
  constructor(
    private readonly proc: Subprocess<"ignore", "ignore", "pipe">,
    readonly localPort: number,
  ) {}

  get base(): string {
    return `http://127.0.0.1:${this.localPort}`;
  }

  /** Resolves once the local port accepts connections; throws if ssh exits first. */
  async ready(timeoutMs = 20_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.proc.exitCode !== null)
        throw new Error(`The SSH tunnel didn't start: ${(await new Response(this.proc.stderr).text()).trim().slice(0, 300)}`);
      if (await canConnect(this.localPort)) return;
      await Bun.sleep(200);
    }
    this.close();
    throw new Error("The SSH tunnel didn't start in time");
  }

  close(): void {
    this.proc.kill();
  }
}

async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

async function canConnect(port: number): Promise<boolean> {
  try {
    const sock = await Bun.connect({ hostname: "127.0.0.1", port, socket: { data() {} } });
    sock.end();
    return true;
  } catch {
    return false;
  }
}
