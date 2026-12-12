// A plain send (plain-send.ts) runs on the server's side: the server starts the system's
// curl itself, where the agent's command would have run (its folder, its sandbox on a Mac, its user on a hosted
// machine), with every word and the vault's values in curl's config on stdin, so no value is ever in a process's
// arguments or environment, and nothing the agent can call hands one out. Its output is masked as it comes, into a
// file the agent can read but not write, and the engine runs a short command in place of the agent's that waits for
// that file and prints it: the engine's own timeout and stop still apply to the call, and the agent's command stays
// what the model and the app see.
import { closeSync, mkdirSync, openSync, readdirSync, rmSync, writeSync } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { constants as os } from "node:os";
import { join } from "node:path";
import { lowPriority } from "../core/low-priority.ts";
import { writeInside } from "../core/no-links.ts";
import { systemBin } from "../core/system-bin.ts";
import { disclaimed } from "../runtime/disclaim.ts";
import { CURL_ARGS, SYSTEM_BIN } from "./plain-send.ts";

const MASK = Buffer.from("••••");
/** Above this much output a send is stopped (the server and the engine would hold it all): the agent saves it with -o. */
export const PLAIN_OUTPUT_CAP = 50 * 1024 * 1024;
/** How long a finished send's result stays for its command to print it. */
const KEEP_MS = 10 * 60_000;

/** Masks a stream chunk by chunk, as bytes (binary output stays as it is): a value split across two chunks is still found. */
export class StreamMask {
  private carry = Buffer.alloc(0);
  private readonly masks: Buffer[];
  private readonly keep: number;

  constructor(mask: string[]) {
    this.masks = [...new Set(mask)]
      .filter(Boolean)
      .map((m) => Buffer.from(m))
      .sort((a, b) => b.length - a.length);
    this.keep = Math.max(1, ...this.masks.map((m) => m.length)) - 1;
  }

  push(chunk: Uint8Array): Buffer {
    return this.run(Buffer.concat([this.carry, chunk]), false);
  }

  end(): Buffer {
    return this.run(this.carry, true);
  }

  private run(buf: Buffer, last: boolean): Buffer {
    // Only what a later chunk can't change goes out: the last (longest value − 1) bytes wait.
    const cut = last ? buf.length : Math.max(0, buf.length - this.keep);
    const out: Buffer[] = [];
    let p = 0;
    for (;;) {
      let at = -1;
      let len = 0;
      for (const m of this.masks) {
        const i = buf.indexOf(m, p);
        if (i !== -1 && (at === -1 || i < at)) {
          at = i;
          len = m.length;
        }
      }
      if (at === -1 || at >= cut) break;
      out.push(buf.subarray(p, at), MASK);
      p = at + len;
    }
    const stop = Math.max(p, cut);
    out.push(buf.subarray(p, stop));
    this.carry = Buffer.from(buf.subarray(stop));
    return Buffer.concat(out);
  }
}

export interface PlainRun {
  /** What the engine runs in place of the agent's command: waits for the masked result, prints it, exits with curl's code. */
  command: string;
  /** Stops curl if it's still running (the call was stopped, timed out or failed). */
  stop(): void;
  /** curl ended and its result is written. */
  done: Promise<void>;
}

export interface PlainStart {
  /** curl's config (plainConfig): the only place the values are. */
  config: string;
  mask: string[];
  /** The call's folder: where the agent's command would have run. */
  cwd: string;
  /** curl's whole environment (the engine's PATH, HOME, LANG and TMPDIR, nothing of the server's). */
  env: Record<string, string>;
  /** The agent's sandbox (a Mac): curl runs inside it too. */
  sandboxProfile?: string;
}

/**
 * The server's plain sends. `dir` is a folder the agent reads but never writes (its sandbox's read-only list on a Mac,
 * the server's 2750 on a hosted machine). `as`: on a hosted machine curl runs as the engine user, through sudo, from a
 * root-owned copy that user can run but not read (container/Dockerfile): the kernel then keeps that user out of the
 * process (no /proc fd, environ or mem, no core dump), so the config on its stdin stays out of the agent's reach.
 */
export class PlainRuns {
  private readonly running = new Set<PlainRun>();

  constructor(
    readonly dir: string,
    private readonly as?: { user: string; curl: string },
  ) {
    mkdirSync(dir, { recursive: true, mode: 0o750 });
    // A previous server's results: their calls are long over.
    for (const f of readdirSync(dir)) rmSync(join(dir, f), { force: true, recursive: true });
  }

  start(o: PlainStart): PlainRun {
    const id = randomUUID();
    const base = join(this.dir, id);
    // Made here, never followed through a link (O_EXCL): the agent can't plant a file in their place.
    const open = (path: string) => openSync(path, "wx", 0o640);
    const out = open(`${base}.out`);
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    const command = [
      `f=${q(base)}`,
      `while [ ! -e "$f.end" ]; do [ -e "$f.out" ] || { echo "This call's result is gone: run it again." >&2; exit 1; }; /bin/sleep 0.1; done`,
      `/bin/cat "$f.out"`,
      `exit "$(/bin/cat "$f.end")"`,
    ].join("; ");
    let size = 0;
    let capped = false;
    let proc: Bun.Subprocess<"pipe", "pipe", "ignore"> | undefined;
    // stdout and stderr as one output, on one pipe (2>&1) in the order curl writes them, as both engines' shells give
    // it; masked as one, as the engines masked that output.
    const mask = new StreamMask(o.mask);
    const write = (data: Buffer) => {
      if (!data.length) return;
      size += data.length;
      writeSync(out, data);
    };
    const pump = async (stream: ReadableStream<Uint8Array>) => {
      for await (const chunk of stream) {
        if (capped) continue;
        write(mask.push(chunk));
        if (size > PLAIN_OUTPUT_CAP) {
          capped = true;
          proc?.kill();
        }
      }
    };
    const finish = (code: number, note?: string) => {
      write(mask.end());
      if (note) writeSync(out, `${note}\n`);
      closeSync(out);
      // In one step: the command never reads half of it.
      writeInside(this.dir, `${id}.end`, String(code), 0o640);
      setTimeout(() => {
        for (const ext of ["out", "end"]) rmSync(`${base}.${ext}`, { force: true });
      }, KEEP_MS).unref?.();
    };
    const run: PlainRun = { command, stop: () => proc?.kill(), done: Promise.resolve() };
    try {
      proc = Bun.spawn(lowPriority(this.command(o)), {
        cwd: this.as ? "/" : o.cwd,
        env: o.env,
        stdin: "pipe",
        stdout: "pipe",
        stderr: "ignore",
      });
    } catch (e) {
      finish(1, `curl couldn't start: ${e instanceof Error ? e.message : String(e)}`);
      return run;
    }
    const p = proc;
    p.stdin.write(o.config);
    void p.stdin.end();
    this.running.add(run);
    run.done = (async () => {
      try {
        await pump(p.stdout);
        await p.exited;
      } finally {
        this.running.delete(run);
        const signal = p.signalCode ? (os.signals as Record<string, number>)[p.signalCode] : undefined;
        if (capped)
          finish(
            1,
            `KrewBot stopped this reply after ${PLAIN_OUTPUT_CAP / 1024 / 1024} MB: save it to a file with -o, then read the part you need.`,
          );
        else finish(p.exitCode ?? (signal ? 128 + signal : 1));
      }
    })();
    return run;
  }

  /** Stops every send still running (the engine is going away). */
  stopAll(): void {
    for (const run of this.running) run.stop();
  }

  /** curl's command, which runs as work (lowPriority, at the spawn). */
  private command(o: PlainStart): string[] {
    if (this.as)
      // As the engine user, changing into the call's folder as that user (sudoers CWD=*): the server's own user often
      // can't enter it (an agent-made /tmp folder, mktemp -d). No core file can be dumped from it, not even after a
      // change by that user: the hard limit is 0.
      return [
        "/bin/sh",
        "-c",
        'ulimit -c 0 && exec "$@" 2>&1',
        "sh",
        systemBin("sudo"),
        "-n",
        "-H",
        "-u",
        this.as.user,
        "-D",
        o.cwd,
        this.as.curl,
        ...CURL_ARGS,
      ];
    const curl = [`${SYSTEM_BIN}/curl`, ...CURL_ARGS];
    // Inside the agent's own sandbox, and through krewbot-disclaim on a Mac (no KrewBot.app permissions), as its commands.
    const sandboxed = disclaimed(o.sandboxProfile ? ["/usr/bin/sandbox-exec", "-f", this.profileFile(o.sandboxProfile), ...curl] : curl);
    return ["/bin/sh", "-c", 'exec "$@" 2>&1', "sh", ...sandboxed];
  }

  private profileFile(profile: string): string {
    const name = `sandbox-${createHash("sha256").update(profile).digest("hex").slice(0, 16)}.sb`;
    writeInside(this.dir, name, profile, 0o600);
    return join(this.dir, name);
  }
}

/** curl's environment: only the engine's PATH, HOME, LANG and TMPDIR (no proxy, CA or key-log variable of the server's). */
export function curlEnv(tmpdir = process.env.TMPDIR): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of ["PATH", "HOME", "LANG"]) if (process.env[k]) env[k] = process.env[k]!;
  if (tmpdir) env.TMPDIR = tmpdir;
  return env;
}
