// llama.cpp's llama-server, bundled with the Mac app: one child process for the loaded model, on 127.0.0.1 with a
// random port and key per start, sandboxed on its own profile (it reads the models, listens locally, connects nowhere).
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { randomToken } from "../../core/ids.ts";
import { logger } from "../../core/log.ts";
import { modelServerProfile } from "../../permissions/sandbox.ts";
import type { LocalModelSpec } from "./models.ts";

const log = logger("llama-server");
/** A big model takes a while to map and warm up. */
const LOAD_TIMEOUT_MS = 10 * 60_000;

/** The bundled binary: KREWBOT_LLAMA_SERVER_BIN, else `llama/llama-server` next to the server; undefined when there's none. */
export function findLlamaServer(): string | undefined {
  const bin = process.env.KREWBOT_LLAMA_SERVER_BIN ?? join(dirname(process.execPath), "llama", "llama-server");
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
 * Starts llama-server on `file` and resolves once it serves (its /health says ok). Fails when it exits first (out
 * of memory, a bad file) or doesn't load in time.
 */
export async function startLlama(o: {
  binary: string;
  model: LocalModelSpec;
  /** Tokens per conversation. */
  context: number;
  file: string;
  slotsDir: string;
  /** Where its sandbox profile is written; undefined: no sandbox (not macOS, or tests). */
  runDir?: string;
}): Promise<Loaded> {
  mkdirSync(o.slotsDir, { recursive: true });
  const key = randomToken(24);
  const port = await freePort();
  const args = [
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--jinja",
    ...(o.model.reasoning ? ["--reasoning", o.model.reasoning] : []),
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
  let cmd = [o.binary, ...args];
  if (o.runDir) {
    const profile = join(o.runDir, "llama-server.sb");
    writeFileSync(profile, modelServerProfile({ binDir: dirname(o.binary), models: dirname(o.file), slots: o.slotsDir }), { mode: 0o600 });
    cmd = ["/usr/bin/sandbox-exec", "-f", profile, ...cmd];
  }
  // The key goes in its environment, not its arguments (which `ps` shows every user).
  const proc = Bun.spawn(cmd, { env: { PATH: process.env.PATH ?? "/usr/bin:/bin", LLAMA_API_KEY: key }, stdout: "ignore", stderr: "pipe" });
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
    // /health answers 503 while the model loads, and needs no key.
    if (
      await fetch(`${url}/health`, { signal: AbortSignal.timeout(1000) }).then(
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

async function freePort(): Promise<number> {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}
