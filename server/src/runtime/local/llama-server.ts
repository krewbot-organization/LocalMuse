// llama.cpp's llama-server, bundled with the Mac app: one child process for the loaded model, on 127.0.0.1 with a
// random port and key per start, sandboxed on its own profile (it reads the models, listens locally, connects nowhere).
// A model whose entry names the ds4 engine runs on DwarfStar's ds4-server instead, the same way (it takes no key), and
// one on lamq on LookAtMyQuant's `lamq serve` (lamq.ts), the same way too.
import { existsSync, mkdirSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomToken } from "../../core/ids.ts";
import { logger } from "../../core/log.ts";
import { lowPriority } from "../../core/low-priority.ts";
import { systemBin } from "../../core/system-bin.ts";
import { modelServerProfile } from "../../permissions/sandbox.ts";
import { loadOmlx, omlxInterpreter, omlxLaunch } from "./omlx.ts";
import { runtimeRoot } from "./lamq.ts";
import { ADVISED_MEMORY_GB, ds4Args, lamqArgs, settingsArgs, type LocalModelSpec } from "./models.ts";

const log = logger("local-engine");
/** A big model takes a while to map and warm up. */
const LOAD_TIMEOUT_MS = 10 * 60_000;
/**
 * lamq's prompt snapshots kept, about one per recent chat: Qwen4's stay in memory (~0.4 GB each at 30K tokens with the
 * q8_0 cache), so two, the chat in use and one other.
 */
const LAMQ_SNAPSHOTS = 2;

/** The bundled binary: KREWBOT_LLAMA_SERVER_BIN, else `llama/llama-server` next to the server; undefined when there's none. */
export function findLlamaServer(): string | undefined {
  const bin = process.env.KREWBOT_LLAMA_SERVER_BIN ?? join(dirname(process.execPath), "llama", "llama-server");
  return existsSync(bin) ? bin : undefined;
}

/** DwarfStar's ds4-server: KREWBOT_DS4_SERVER_BIN, else `ds4/ds4-server` next to the server (its Metal shaders beside it). */
export function findDs4Server(): string | undefined {
  const bin = process.env.KREWBOT_DS4_SERVER_BIN ?? join(dirname(process.execPath), "ds4", "ds4-server");
  return existsSync(bin) ? bin : undefined;
}

export interface Loaded {
  /** llama-server's address, e.g. http://127.0.0.1:53111 */
  url: string;
  key: string;
  exited: Promise<number>;
  stop(): void;
}

/**
 * Starts llama-server (or ds4-server) on `file` and resolves once it serves (its /health says ok). Fails when it exits first (out
 * of memory, a bad file) or doesn't load in time.
 */
export async function startLlama(o: {
  binary: string;
  signal?: AbortSignal;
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
  /** The list's chat template for it, written to a file (in the models folder, which its sandbox reads). */
  chatTemplateFile?: string;
  /**
   * The stable context (settings.json model.stableContext): llama-server keeps no host prompt cache (the gate saves each
   * conversation's cache to disk); ds4-server keeps its prefix cache on disk, in the slots folder.
   */
  stable?: boolean;
  /** The Mac's memory: under ADVISED_MEMORY_GB llama-server keeps no prompt cache in RAM. */
  memoryGB?: number;
}): Promise<Loaded> {
  mkdirSync(o.slotsDir, { recursive: true });
  const key = randomToken(24);
  const port = await freePort();
  const ds4 = o.model.engine === "ds4";
  const lamq = o.model.engine === "lamq";
  const mlx = o.model.engine === "omlx" ? omlxLaunch(o, port, key, diskSize(o.slotsDir)) : undefined;
  const name = mlx ? "omlx" : ds4 ? "ds4-server" : lamq ? "lamq" : "llama-server";
  const args = mlx
    ? mlx.args
    : ds4
      ? [
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
          ...ds4Args(o.model, o.context, dirname(o.file)),
          ...(o.stable ? ds4DiskCache(o.slotsDir) : []),
          "-m",
          o.file,
        ]
      : lamq
        ? [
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
            // Half the memory per token of its default 16-bit cache.
            "--global-kv",
            "q8_0",
            // Its prompt snapshots (a chat gone back to isn't read again); those it writes to disk go in the slots folder.
            "--prompt-cache",
            String(LAMQ_SNAPSHOTS),
            "--prompt-cache-dir",
            join(o.slotsDir, "lamq"),
            ...lamqArgs(o.model),
          ]
        : [
            "--host",
            "127.0.0.1",
            "--port",
            String(port),
            "--jinja",
            // The model's tested sampling and reasoning (the list's settings) and its draft: llama-server's defaults when it has none.
            ...settingsArgs(o.model, dirname(o.file)),
            // llama-server splits the context across its slots: each conversation gets `context`.
            "-c",
            String(o.context * o.model.slots),
            "-np",
            String(o.model.slots),
            // Reads a long prompt ~6% faster on Apple chips than the default 512, for ~0.7 GB more; the list's ubatch comes first.
            "-ub",
            String(o.model.settings?.ubatch ?? 2048),
            "-b",
            String(Math.max(2048, o.model.settings?.ubatch ?? 0)),
            "--slot-save-path",
            o.slotsDir,
            // No host prompt cache: the gate saves each conversation's cache to disk, and this RAM isn't in the fit check
            // (the stable context); a Mac with little memory keeps none either (up to 8 GiB by default, on top of the model).
            ...(o.stable || (o.memoryGB !== undefined && o.memoryGB < ADVISED_MEMORY_GB) ? ["--cache-ram", "0"] : []),
            ...(o.chatTemplateFile ? ["--chat-template-file", o.chatTemplateFile] : []),
            "--no-webui",
            "--offline",
            "-m",
            o.file,
          ];
  // lamq's bin/lamq is a script its runtime's Python runs (isolated: no user site, no PYTHON* variables), so the
  // sandbox needn't allow a shell; it may run and read its runtime's folder only.
  const interpreter = mlx && omlxInterpreter(o.binary);
  let cmd = interpreter
    ? [interpreter.executable, "-I", "-B", o.binary, ...args]
    : lamq
      ? [join(dirname(o.binary), "python3"), "-I", o.binary, ...args]
      : [o.binary, ...args];
  if (o.runDir) {
    const profile = join(o.runDir, "llama-server.sb");
    const binDir = mlx || lamq ? runtimeRoot(o.binary) : dirname(o.binary);
    writeFileSync(
      profile,
      modelServerProfile({
        binDir,
        privateTemp: !!mlx,
        metalCache: interpreter?.metalCache,
        models: dirname(o.file),
        slots: mlx ? join(o.slotsDir, "omlx") : o.slotsDir,
      }),
      {
        mode: 0o600,
      },
    );
    cmd = ["/usr/bin/sandbox-exec", "-f", profile, ...cmd];
  }
  // The key goes in its environment, not its arguments (which `ps` shows every user). ds4-server takes none; its
  // one-instance lock goes in our folder, not /tmp/ds4.lock, which another user's or tool's ds4 may hold.
  const proc = Bun.spawn(lowPriority(cmd), {
    env: {
      PATH: mlx ? "/usr/bin:/bin" : (process.env.PATH ?? "/usr/bin:/bin"),
      ...(mlx
        ? mlx.env
        : ds4
          ? { DS4_LOCK_FILE: join(o.slotsDir, "ds4.lock") }
          : lamq
            ? // Never the network (the model is on disk; Hugging Face's cache goes in the slots folder it may write).
              // LAMQ_SINGLE_CLIENT, our patch (apps/scripts/patches): KrewBot is the one client of a key made for this
              // start, so the prompt snapshots lamq turns off for any keyed server stay on.
              { LAMQ_API_KEY: key, LAMQ_SINGLE_CLIENT: "1", HF_HUB_OFFLINE: "1", HF_HOME: join(o.slotsDir, "hf") }
            : { LLAMA_API_KEY: key }),
    },
    // lamq's libraries read their working folder: one its sandbox lets it read.
    ...(mlx ? { cwd: mlx.env.HOME } : lamq ? { cwd: o.slotsDir } : {}),
    stdout: "ignore",
    stderr: "pipe",
  });
  const stop = () => {
    if (proc.exitCode !== null || proc.signalCode) return;
    proc.kill();
    const timer = setTimeout(() => {
      if (proc.exitCode === null && !proc.signalCode) proc.kill("SIGKILL");
    }, 5000);
    void proc.exited.then(() => clearTimeout(timer));
  };
  const pidFile = o.pidFile;
  if (pidFile) {
    try {
      writeFileSync(pidFile, String(proc.pid));
    } catch (error) {
      stop();
      await proc.exited;
      throw error;
    }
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
        tail.push(line.replaceAll(key, "[redacted]").slice(0, 300));
        if (tail.length > 20) tail.shift();
      }
    }
  })();
  const url = `http://127.0.0.1:${port}`;
  const loaded: Loaded = { url, key, exited: proc.exited, stop };
  const signal = AbortSignal.any([AbortSignal.timeout(LOAD_TIMEOUT_MS), ...(o.signal ? [o.signal] : [])]);
  try {
    for (const deadline = Date.now() + LOAD_TIMEOUT_MS; ; await Bun.sleep(250)) {
      signal.throwIfAborted();
      if (proc.exitCode !== null || proc.signalCode) {
        log.warn(`${name} exited while loading`, { code: proc.exitCode, log: tail.join("\n") });
        throw new Error(`${name} exited (${proc.exitCode})`);
      }
      // llama-server's /health answers 503 while the model loads, and needs no key; ds4-server listens once loaded;
      // lamq's /health needs its key.
      if (
        await fetch(`${url}${ds4 || mlx ? "/v1/models" : "/health"}`, {
          redirect: "error",
          ...(lamq || mlx ? { headers: { authorization: `Bearer ${key}` } } : {}),
          signal: AbortSignal.timeout(1000),
        }).then(
          (r) => {
            void r.body?.cancel();
            return r.ok || (!!mlx && (r.status === 401 || r.status === 403));
          },
          () => false,
        )
      )
        break;
      if (Date.now() > deadline) {
        throw new Error(`${name} didn't load the model in time`);
      }
    }
    if (mlx) await loadOmlx(url, key, basename(o.file), signal);
  } catch (error) {
    stop();
    await proc.exited;
    throw error;
  }
  void proc.exited.then((code) => {
    if (code !== 0 && code !== 143 && proc.signalCode !== "SIGTERM") log.warn(`${name} stopped`, { code, log: tail.join("\n") });
  });
  log.info("model loaded", { model: o.model.id, engine: name, port });
  return loaded;
}

/**
 * The llama-server a killed KrewBot left running (the Mac app kills a server that doesn't stop in time): stopped,
 * if the pid is still ours (it names a model in our models folder: the pid may since be another process's). Any engine.
 */
/**
 * ds4-server's disk prefix cache (its --kv-disk-dir / --kv-disk-space-mb), in the slots folder (its sandbox writes
 * there): the smaller of 10 GiB and 5% of the disk, like the gate's saved caches.
 */
export function ds4DiskCache(slotsDir: string, diskBytes = diskSize(slotsDir)): string[] {
  const dir = join(slotsDir, "ds4-kv");
  mkdirSync(dir, { recursive: true });
  const mb = Math.floor(Math.min(10 * 2 ** 30, diskBytes * 0.05) / 2 ** 20);
  return mb > 0 ? ["--kv-disk-dir", dir, "--kv-disk-space-mb", String(mb)] : [];
}

function diskSize(dir: string): number {
  try {
    const s = statfsSync(dir);
    return s.blocks * s.bsize;
  } catch {
    return 0;
  }
}

// oMLX replaces argv with "omlx-server" on macOS. Match the private working directory too:
// another copy, even one the same person started, must never be stopped by this app.
export function ownsOmlx(pid: number, modelsDir: string): boolean {
  if (process.platform !== "darwin" || !Number.isSafeInteger(pid) || pid <= 1) return false;
  const cwd = Bun.spawnSync([systemBin("lsof"), "-nP", "-a", "-p", String(pid), "-d", "cwd", "-Fn"]);
  return (
    cwd.exitCode === 0 &&
    cwd.stdout
      .toString()
      .split("\n")
      .includes("n" + join(modelsDir, "slots", "omlx", "home"))
  );
}

export function stopLeftover(pidFile: string, modelsDir: string) {
  let pid: number;
  try {
    pid = Number(readFileSync(pidFile, "utf8"));
  } catch {
    return;
  }
  rmSync(pidFile, { force: true });
  if (!Number.isInteger(pid) || pid <= 1) return;
  const cmd = Bun.spawnSync([systemBin("ps"), "-ww", "-o", "command=", "-p", String(pid)]).stdout.toString();
  if (
    !cmd.includes(`-m ${modelsDir}/`) &&
    !cmd.includes(` serve ${modelsDir}/`) &&
    !cmd.includes(` serve --base-path ${modelsDir}/slots/omlx/`) &&
    !(cmd.trim() === "omlx-server" && ownsOmlx(pid, modelsDir))
  )
    return;
  log.warn("stopping a model server left running", { pid });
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
