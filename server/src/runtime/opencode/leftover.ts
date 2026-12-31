// The OpenCode a crashed or killed server left running (on a Mac a child outlives its parent, and the Mac app kills a
// server that takes too long to stop): ended at the next start, before a new one uses the same data, as the local
// model's server is (stopLeftover). Each OpenCode started is noted in a folder of the server's until it exits.
import { readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../../core/log.ts";
import { systemBin } from "../../core/system-bin.ts";

const log = logger("opencode");

const NOTE = /^opencode-(\d+)\.pid$/;

/** Notes a started OpenCode: its pid, this server's, and its program. */
export function noteOpenCode(notesDir: string, proc: { pid: number; exited: Promise<number> }, executable: string): void {
  const note = join(notesDir, `opencode-${proc.pid}.pid`);
  try {
    writeFileSync(note, JSON.stringify({ server: process.pid, executable }), { mode: 0o600 });
  } catch (err) {
    log.warn("couldn't note the OpenCode started", { error: String(err) });
    return;
  }
  void proc.exited.then(() => rmSync(note, { force: true }));
}

/** Ends the noted OpenCodes whose server is gone: asked to stop, killed after `graceMs`. Nothing noted costs one folder read. */
export async function endLeftovers(notesDir: string, stateDir: string, graceMs = 2000): Promise<void> {
  const names = readdirSync(notesDir).filter((n) => NOTE.test(n));
  await Promise.all(
    names.map(async (name) => {
      const note = join(notesDir, name);
      const pid = Number(NOTE.exec(name)![1]);
      const { server, executable } = parse(note);
      const parent = pid > 1 ? await parentOf(pid) : undefined;
      // Another server's, still running on this data: its own to stop.
      if (parent !== undefined && parent === server) return;
      const ours = () => isOurs(pid, executable, stateDir);
      if (parent !== undefined && (await ours())) {
        log.warn("stopping an OpenCode left running", { pid });
        signal(pid, "SIGTERM");
        if (!(await gone(pid, graceMs)) && (await ours())) {
          signal(pid, "SIGKILL");
          await gone(pid, 1000);
        }
      }
      rmSync(note, { force: true });
    }),
  );
}

function parse(note: string): { server?: number; executable?: string } {
  try {
    return JSON.parse(readFileSync(note, "utf8")) as { server?: number; executable?: string };
  } catch {
    return {};
  }
}

/** The pid may be another process's by now, or a second KrewBot's: ours runs the noted program and has files open in this data folder. */
async function isOurs(pid: number, executable: string | undefined, stateDir: string): Promise<boolean> {
  if (!executable) return false;
  const command = await output("ps", "-ww", "-o", "command=", "-p", String(pid));
  if (!command.includes(`${executable} serve --port=`)) return false;
  const folder = realpathSync(stateDir) + "/";
  return (await openFiles(pid)).some((f) => f.startsWith(folder));
}

async function openFiles(pid: number): Promise<string[]> {
  if (process.platform !== "linux") {
    const lines = (await output("lsof", "-nP", "-a", "-p", String(pid), "-Fn")).split("\n");
    return lines.filter((l) => l.startsWith("n")).map((l) => l.slice(1));
  }
  try {
    const fds = `/proc/${pid}/fd`;
    return readdirSync(fds).flatMap((fd) => {
      try {
        return [readlinkSync(join(fds, fd))];
      } catch {
        return []; // closed meanwhile
      }
    });
  } catch {
    return []; // gone, or another user's
  }
}

async function parentOf(pid: number): Promise<number | undefined> {
  return Number(await output("ps", "-o", "ppid=", "-p", String(pid))) || undefined;
}

/** What a command printed, or nothing when it takes over 3 s (lsof can hang on a dead network disk): the start goes on. */
async function output(name: string, ...args: string[]): Promise<string> {
  const proc = Bun.spawn([systemBin(name), ...args], { stdout: "pipe", stderr: "ignore", timeout: 3000, killSignal: "SIGKILL" });
  return Promise.race([new Response(proc.stdout).text(), Bun.sleep(3500).then(() => "")]);
}

function signal(pid: number, name: "SIGTERM" | "SIGKILL"): void {
  try {
    process.kill(pid, name);
  } catch {
    // gone already
  }
}

async function gone(pid: number, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; ; await Bun.sleep(50)) {
    try {
      process.kill(pid, 0);
    } catch {
      return true;
    }
    if (Date.now() > end) return false;
  }
}
