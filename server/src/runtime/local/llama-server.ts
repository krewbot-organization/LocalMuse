// llama.cpp's llama-server, bundled with the Mac app: one child process for the loaded model, on 127.0.0.1 with a
// random port and key per start, sandboxed on its own profile (it reads the models, listens locally, connects nowhere).
// A model whose engine is lamq (LookAtMyQuant's MLX runtime) starts `lamq serve` instead, on the same terms.
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomToken } from "../../core/ids.ts";
import { logger } from "../../core/log.ts";
import { lowPriority } from "../../core/low-priority.ts";
import { systemBin } from "../../core/system-bin.ts";
import { modelServerProfile } from "../../permissions/sandbox.ts";
import { settingsArgs, type LocalModelSpec } from "./models.ts";

const log = logger("llama-server");
/** A big model takes a while to map and warm up. */
const LOAD_TIMEOUT_MS = 10 * 60_000;
/**
 * lamq's prompt snapshots kept, about one per recent chat. Qwen4's stay in memory (~0.4 GB each at 30K tokens with
 * the q8_0 cache; only Inkling's go to --prompt-cache-dir), so two: the chat in use and one other.
 */
const LAMQ_SNAPSHOTS = 2;

/** The bundled binary: KREWBOT_LLAMA_SERVER_BIN, else `llama/llama-server` next to the server; undefined when there's none. */
export function findLlamaServer(): string | undefined {
  const bin = process.env.KREWBOT_LLAMA_SERVER_BIN ?? join(dirname(process.execPath), "llama", "llama-server");
  return existsSync(bin) ? bin : undefined;
}

/**
 * lamq: KREWBOT_LAMQ_BIN, else `lamq/bin/lamq` next to the server (a Python environment with its interpreter);
 * undefined when there's none.
 */
export function findLamq(): string | undefined {
  const bin = process.env.KREWBOT_LAMQ_BIN ?? join(dirname(process.execPath), "lamq", "bin", "lamq");
  return existsSync(bin) ? bin : undefined;
}

/** What lamq's sandbox lets it read and run: its environment, and the Python that environment is made from. */
function lamqDirs(binary: string): string[] {
  const env = dirname(dirname(realpathSync(binary)));
  let home: string | undefined;
  try {
    home = readFileSync(join(env, "pyvenv.cfg"), "utf8").match(/^home\s*=\s*(.+)$/m)?.[1]?.trim();
  } catch {
    // A self-contained environment: nothing outside it.
  }
  return home ? [env, dirname(realpathSync(home))] : [env];
}

/** lamq's folder for a model whose first tar is `tar`: its path without .tar. */
export const lamqFolder = (tar: string) => tar.replace(/\.tar$/, "");

/**
 * lamq's model folder, unpacked from its tars (in order, into one folder) once, and again when any SHA-256 changed.
 * Called after the tars' check, so the folder is what was checked.
 */
export async function unpackLamq(tars: { path: string; sha256: string }[]): Promise<string> {
  const dir = lamqFolder(tars[0]!.path);
  const mark = join(dir, ".krewbot-sha256");
  const want = tars.map((t) => t.sha256).join("\n");
  if (existsSync(mark) && readFileSync(mark, "utf8") === want) return dir;
  const part = `${dir}.part`;
  rmSync(part, { recursive: true, force: true });
  mkdirSync(part);
  for (const t of tars) {
    const p = Bun.spawn([systemBin("tar"), "-xf", t.path, "-C", part], { stdout: "ignore", stderr: "pipe" });
    if ((await p.exited) !== 0) {
      const err = (await new Response(p.stderr).text()).slice(0, 300);
      rmSync(part, { recursive: true, force: true });
      throw new Error(`tar: ${err}`);
    }
  }
  writeFileSync(join(part, ".krewbot-sha256"), want);
  rmSync(dir, { recursive: true, force: true });
  renameSync(part, dir);
  return dir;
}

export interface Loaded {
  /** llama-server's address, e.g. http://127.0.0.1:53111 */
  url: string;
  key: string;
  exited: Promise<number>;
  stop(): void;
}

/**
 * Starts llama-server on `file` and resolves once it serves (its /health says ok). Fails when it exits first (out
 * of memory, a bad file) or doesn't load in time.
 */
export async function startLlama(o: {
  binary: string;
  model: LocalModelSpec;
  /** Tokens per conversation. */
  context: number;
  /** The model's (first) file: llama-server finds a split model's other parts beside it. lamq: its unpacked folder. */
  file: string;
  slotsDir: string;
  /** Where its sandbox profile is written; undefined: no sandbox (not macOS, or tests). */
  runDir?: string;
  /** Its pid, for stopLeftover() after KrewBot was killed before it could stop it. */
  pidFile?: string;
}): Promise<Loaded> {
  mkdirSync(o.slotsDir, { recursive: true });
  const key = randomToken(24);
  const port = await freePort();
  const lamq = o.model.engine === "lamq";
  // lamq batches up to `slots` conversations itself and shares their common prefix; its prompt snapshots go on disk
  // (in the slots folder) the way llama-server's slot files do, so a chat gone back to isn't read again.
  const lamqArgs = [
    "serve",
    o.file,
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--context",
    String(o.context),
    "--max-batch",
    String(o.model.slots),
    "--model-id",
    o.model.id,
    // Half the memory per token of the default 16-bit cache.
    "--global-kv",
    "q8_0",
    "--prompt-cache",
    String(LAMQ_SNAPSHOTS),
    "--prompt-cache-dir",
    join(o.slotsDir, "lamq"),
    ...settingsArgs(o.model),
  ];
  const args = [
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--jinja",
    // The model's tested sampling and reasoning (the list's settings): llama-server's defaults when it has none.
    ...settingsArgs(o.model),
    // llama-server splits the context across its slots: each conversation gets `context`.
    "-c",
    String(o.context * o.model.slots),
    "-np",
    String(o.model.slots),
    // Reads a long prompt ~6% faster on Apple chips than the default 512, for ~0.7 GB more.
    "-ub",
    "2048",
    "-b",
    "2048",
    "--slot-save-path",
    o.slotsDir,
    "--no-webui",
    "--offline",
    "-m",
    o.file,
  ];
  // lamq's entry point is a /bin/sh shim that execs its environment's Python: that Python runs it directly, so the
  // sandbox needn't allow a shell.
  let cmd = lamq ? [join(dirname(o.binary), "python"), "-I", o.binary, ...lamqArgs] : [o.binary, ...args];
  if (o.runDir) {
    const profile = join(o.runDir, "llama-server.sb");
    const bins = lamq ? lamqDirs(o.binary) : [dirname(o.binary)];
    writeFileSync(profile, modelServerProfile({ bins, models: dirname(o.file), slots: o.slotsDir }), { mode: 0o600 });
    cmd = ["/usr/bin/sandbox-exec", "-f", profile, ...cmd];
  }
  // The key goes in its environment, not its arguments (which `ps` shows every user).
  const proc = Bun.spawn(lowPriority(cmd), {
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      ...(lamq
        ? // Never the network: the model is on disk; Hugging Face's cache goes in the slots folder it may write.
          // LAMQ_SINGLE_CLIENT (our patch, apps/scripts/patches): KrewBot is its one client, so the prompt snapshots
          // a key otherwise turns off stay on.
          { LAMQ_API_KEY: key, LAMQ_SINGLE_CLIENT: "1", HF_HUB_OFFLINE: "1", HF_HOME: join(o.slotsDir, "hf") }
        : { LLAMA_API_KEY: key }),
    },
    // lamq's libraries read their working folder: one its sandbox lets it read.
    ...(lamq ? { cwd: o.slotsDir } : {}),
    stdout: "ignore",
    stderr: "pipe",
  });
  const pidFile = o.pidFile;
  if (pidFile) {
    writeFileSync(pidFile, String(proc.pid));
    void proc.exited.then(() => {
      if (existsSync(pidFile) && readFileSync(pidFile, "utf8") === String(proc.pid)) rmSync(pidFile, { force: true });
    });
  }
  const tail: string[] = [];
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of proc.stderr as unknown as AsyncIterable<Uint8Array>) {
      for (const line of decoder.decode(chunk).split("\n")) {
        if (!line.trim()) continue;
        tail.push(line.slice(0, 300));
        if (tail.length > 20) tail.shift();
      }
    }
  })();
  const url = `http://127.0.0.1:${port}`;
  const loaded: Loaded = { url, key, exited: proc.exited, stop: () => proc.kill() };
  for (const deadline = Date.now() + LOAD_TIMEOUT_MS; ; await Bun.sleep(250)) {
    if (proc.exitCode !== null) {
      log.warn("llama-server exited while loading", { code: proc.exitCode, log: tail.join("\n") });
      throw new Error(`llama-server exited (${proc.exitCode})`);
    }
    // /health answers 503 while the model loads. llama-server needs no key for it; lamq does.
    if (
      await fetch(`${url}/health`, { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(1000) }).then(
        (r) => r.ok,
        () => false,
      )
    )
      break;
    if (Date.now() > deadline) {
      proc.kill();
      throw new Error("llama-server didn't load the model in time");
    }
  }
  void proc.exited.then((code) => {
    if (code !== 0 && code !== 143 && proc.signalCode !== "SIGTERM") log.warn("llama-server stopped", { code, log: tail.join("\n") });
  });
  log.info("model loaded", { model: o.model.id, port });
  return loaded;
}

/**
 * The llama-server a killed KrewBot left running (the Mac app kills a server that doesn't stop in time): stopped,
 * if the pid is still ours (it names our slots folder: the pid may since be another process's).
 */
export function stopLeftover(pidFile: string, slotsDir: string) {
  let pid: number;
  try {
    pid = Number(readFileSync(pidFile, "utf8"));
  } catch {
    return;
  }
  rmSync(pidFile, { force: true });
  if (!Number.isInteger(pid) || pid <= 1) return;
  const cmd = Bun.spawnSync([systemBin("ps"), "-o", "command=", "-p", String(pid)]).stdout.toString();
  if (!cmd.includes(`--slot-save-path ${slotsDir}`) && !cmd.includes(`--prompt-cache-dir ${join(slotsDir, "lamq")}`)) return;
  log.warn("stopping a llama-server left running", { pid });
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // gone already
  }
}

async function freePort(): Promise<number> {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}
