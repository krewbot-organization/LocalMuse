// The browser machine's agent (design §14, browser machine): the one process its assistant's server talks to, on port
// 8801 of its private address, every request signed with the per-assistant key (auth.ts). It unpacks the logins into
// memory (a tmpfs: nothing lands on this machine's disk), starts Chromium on them driven over a pipe (no port), relays
// CDP message for message (the pipe outlives the WebSocket: an assistant's suspend kills its sockets, and the events
// meanwhile are kept), encodes the live view next to Chromium, and hands the logins back. Run by bun as user
// `browser`; started by container/browser-entrypoint.sh.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Server, ServerWebSocket } from "bun";
import { logger } from "../core/log.ts";
import { lowPriority } from "../core/low-priority.ts";
import { chromeArgs, chromeSandboxWorks } from "../browser/chrome.ts";
import { cookieParams, packProfile, unpackInto, type PackCookie } from "../browser/logins-pack.ts";
import { encoderArgs, pictureSize, type Region } from "../browser/screen-video.ts";
import { AUTH_HEADER, BROWSER_PORT, RequestCheck, type MachineIdentity } from "./auth.ts";

const log = logger("browser-machine");

/** Events and answers kept while no WebSocket is open, at most (then the oldest go). */
export const BUFFER_BYTES = 5 * 1024 * 1024;

export interface AgentOptions {
  identity: MachineIdentity;
  /** The address to listen on (its private address only). */
  hostname: string;
  port?: number;
  /** The tmpfs the session lives in: the profile, Chromium's home and its temp files, all wiped at the end. */
  root: string;
  /** Chromium's executable. */
  chrome: string;
  /** The X display Chromium draws on and the encoder reads. */
  display?: string;
  /** ffmpeg, for the live view (absent: no video). */
  ffmpeg?: string;
  /** Chromium's own sandbox (default: where user namespaces work). */
  sandbox?: boolean;
  viewport?: { width: number; height: number };
  /** The Chromium version (health), before a session tells its own. */
  chromium?: string;
  now?: () => number;
  /** Tests: what the encoder reads instead of the screen. */
  encoderInput?: (region: Region, fps: number) => string[];
}

type Socket = ServerWebSocket<{ kind: "cdp" | "video" }>;

interface Session {
  id: string;
  version: number;
  proc: ChildProcess;
  toChrome: Writable;
  ws?: Socket;
  buffer: string[];
  bufferBytes: number;
  /** Ids sent to Chromium → the assistant's id, or the agent's own call. */
  calls: Map<number, number | { resolve(v: any): void; reject(e: Error): void }>;
  next: number;
  exited: boolean;
  /** Being closed on purpose (DELETE): its exit isn't a loss. */
  closing?: boolean;
}

const VIEWPORT = { width: 1280, height: 832 };

export class BrowserAgent {
  private readonly check: RequestCheck;
  private session?: Session;
  /** The last session's wipe, which a new one waits for. */
  private wiping: Promise<void> = Promise.resolve();
  private chromium: string;
  server?: Server<{ kind: "cdp" | "video" }>;

  constructor(private readonly o: AgentOptions) {
    this.check = new RequestCheck(o.identity, o.now);
    this.chromium = o.chromium ?? "";
  }

  get profile(): string {
    return join(this.o.root, "profile");
  }

  start(): Server<{ kind: "cdp" | "video" }> {
    const videos = new Map<Socket, ReturnType<BrowserAgent["video"]>>();
    this.server = Bun.serve<{ kind: "cdp" | "video" }>({
      hostname: this.o.hostname,
      port: this.o.port ?? BROWSER_PORT,
      idleTimeout: 0,
      fetch: (req, server) => this.handle(req, server),
      websocket: {
        open: (ws) => {
          if (ws.data.kind === "video") videos.set(ws, this.video(ws));
          else this.attach(ws);
        },
        message: (ws, m) => {
          if (ws.data.kind === "video") videos.get(ws)?.message(String(m));
          else this.fromAssistant(ws, String(m));
        },
        close: (ws) => {
          if (ws.data.kind === "video") {
            videos.get(ws)?.stop();
            videos.delete(ws);
          } else if (this.session?.ws === ws) this.session.ws = undefined;
        },
        maxPayloadLength: 64 * 1024 * 1024,
      },
    });
    log.info("browser machine agent listening", { port: this.o.port ?? BROWSER_PORT });
    return this.server;
  }

  async stop(): Promise<void> {
    await this.server?.stop(true);
    if (this.session) await this.closeSession().catch(() => {});
  }

  private async handle(req: Request, server: Server<{ kind: "cdp" | "video" }>): Promise<Response | undefined> {
    const url = new URL(req.url);
    if (!this.check.check(req.headers.get(AUTH_HEADER), req.method, url.pathname + url.search)) {
      log.warn("refused a request without the key", { path: url.pathname });
      return new Response("forbidden", { status: 403, headers: { connection: "close" } });
    }
    const s = this.session;
    try {
      if (req.method === "GET" && url.pathname === "/v1/health")
        return Response.json({
          generation: this.o.identity.generation,
          chromium: this.chromium,
          session: s ? { id: s.id, version: s.version } : null,
        });
      if (req.method === "POST" && url.pathname === "/v1/session") {
        const id = url.searchParams.get("id") ?? "";
        if (!/^[A-Za-z0-9-]{8,64}$/.test(id)) return Response.json({ error: "bad_session" }, { status: 400 });
        if (s) return Response.json({ session: { id: s.id, version: s.version } }, { status: 409 });
        return Response.json(await this.openSession(id, req.body));
      }
      if (req.method === "GET" && url.pathname === "/v1/logins") {
        if (!s) return Response.json({ error: "no_session" }, { status: 404 });
        return this.pack(s, (await this.call<{ cookies: PackCookie[] }>(s, "Storage.getCookies")).cookies);
      }
      if (req.method === "DELETE" && url.pathname === "/v1/session") {
        if (!s) return Response.json({ error: "no_session" }, { status: 404 });
        return await this.closeSession();
      }
      if (req.method === "GET" && url.pathname === "/v1/cdp") {
        if (!s || url.searchParams.get("session") !== s.id) return Response.json({ error: "no_session" }, { status: 404 });
        return server.upgrade(req, { data: { kind: "cdp" } }) ? undefined : new Response("upgrade", { status: 400 });
      }
      if (req.method === "GET" && url.pathname === "/v1/video")
        return server.upgrade(req, { data: { kind: "video" } }) ? undefined : new Response("upgrade", { status: 400 });
    } catch (err) {
      log.warn("request failed", { path: url.pathname, error: String(err) });
      return Response.json({ error: String(err instanceof Error ? err.message : err) }, { status: 500 });
    }
    return new Response("not found", { status: 404 });
  }

  /** The logins into the tmpfs, then Chromium on them, then the pack's cookies (session cookies included). */
  private async openSession(id: string, body: ReadableStream<Uint8Array> | null): Promise<{ chromium: string }> {
    await this.wiping;
    this.wipe();
    const meta = await unpackInto(body, this.profile);
    const home = join(this.o.root, "home");
    mkdirSync(join(home, "tmp"), { recursive: true, mode: 0o700 });
    const args = chromeArgs(
      this.profile,
      { exe: this.o.chrome, hosted: true, viewport: this.o.viewport ?? VIEWPORT, sandbox: this.o.sandbox ?? chromeSandboxWorks() },
      true,
      "linux",
    );
    const [exe, ...argv] = lowPriority([this.o.chrome, ...args]);
    // Chromium's home, caches and temp files in the tmpfs too: nothing of a session reaches the disk.
    const proc = spawn(exe!, argv, {
      stdio: ["ignore", "ignore", "pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        HOME: home,
        XDG_CONFIG_HOME: join(home, ".config"),
        XDG_CACHE_HOME: join(home, ".cache"),
        TMPDIR: join(home, "tmp"),
        ...(this.o.display ? { DISPLAY: this.o.display } : {}),
      },
    });
    let err = "";
    proc.stderr!.on("data", (b: Buffer) => (err = (err + b.toString()).slice(-1000)));
    const s: Session = {
      id,
      version: meta.version,
      proc,
      toChrome: proc.stdio[3] as Writable,
      buffer: [],
      bufferBytes: 0,
      calls: new Map(),
      next: 0,
      exited: false,
    };
    this.session = s;
    proc.on("exit", (code) => {
      s.exited = true;
      for (const c of s.calls.values()) if (typeof c !== "number") c.reject(new Error("Chromium exited"));
      if (this.session !== s || s.closing) return;
      log.warn("Chromium exited: the session is gone", { code, error: err.trim().split("\n").slice(-3).join(" | ") });
      this.session = undefined;
      s.ws?.close(1011, "Chromium exited");
      this.wiping = this.wiping.then(() => this.wipe());
    });
    let partial = "";
    const from = proc.stdio[4] as Readable;
    from.setEncoding("utf8");
    from.on("data", (chunk: string) => {
      const parts = chunk.split("\0");
      partial += parts[0];
      for (const part of parts.slice(1)) {
        this.fromChrome(s, partial);
        partial = part;
      }
    });
    (proc.stdio[3] as Writable).on("error", () => {});
    try {
      const v = await this.call<{ product: string }>(s, "Browser.getVersion", {}, 60_000);
      this.chromium = v.product;
      if (meta.cookies.length) await this.call(s, "Storage.setCookies", { cookies: cookieParams(meta.cookies) });
    } catch (e) {
      if (this.session === s) await this.closeSession().catch(() => {});
      throw new Error(`Chromium didn't start: ${e instanceof Error ? e.message : String(e)}`, { cause: e });
    }
    log.info("session open", { version: meta.version, cookies: meta.cookies.length });
    return { chromium: this.chromium };
  }

  /** The logins now, as a stream; the version goes up by one with each pack. */
  private pack(s: Session, cookies: PackCookie[]): Response {
    s.version += 1;
    const p = packProfile(this.profile, { version: s.version, cookies }, join(this.o.root, "pack"));
    void p.done.catch((err) => log.warn("packing failed", { error: String(err) }));
    return new Response(p.stream, { headers: { "content-type": "application/x-tar" } });
  }

  /** Chromium closed (it writes everything as it goes), the final pack in the answer, then the tmpfs wiped. */
  private async closeSession(): Promise<Response> {
    const s = this.session!;
    const cookies = await this.call<{ cookies: PackCookie[] }>(s, "Storage.getCookies")
      .then((r) => r.cookies)
      .catch(() => [] as PackCookie[]);
    s.closing = true;
    await this.call(s, "Browser.close", {}, 5000).catch(() => {});
    for (let i = 0; i < 50 && !s.exited; i++) await Bun.sleep(100);
    if (!s.exited) killTree(s.proc.pid);
    this.session = undefined;
    s.ws?.close(1000, "session closed");
    s.version += 1;
    const p = packProfile(this.profile, { version: s.version, cookies }, join(this.o.root, "pack"));
    this.wiping = p.done.catch(() => {}).then(() => this.wipe());
    log.info("session closed", { version: s.version });
    return new Response(p.stream, { headers: { "content-type": "application/x-tar" } });
  }

  /** Empties the tmpfs (the mount itself stays). */
  private wipe(): void {
    if (!existsSync(this.o.root)) {
      mkdirSync(this.o.root, { recursive: true, mode: 0o700 });
      return;
    }
    for (const f of readdirSync(this.o.root)) rmSync(join(this.o.root, f), { recursive: true, force: true });
  }

  /** The agent's own call to Chromium (its ids never reach the assistant). */
  private call<T = any>(s: Session, method: string, params: Record<string, unknown> = {}, timeoutMs = 30_000): Promise<T> {
    if (s.exited) return Promise.reject(new Error("Chromium isn't running"));
    const id = ++s.next;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        s.calls.delete(id);
        reject(new Error(`${method} timed out`));
      }, timeoutMs);
      s.calls.set(id, {
        resolve: (v) => (clearTimeout(timer), resolve(v)),
        reject: (e) => (clearTimeout(timer), reject(e)),
      });
      s.toChrome.write(`${JSON.stringify({ id, method, params })}\0`);
    });
  }

  /** A new CDP WebSocket replaces any other, and gets what was kept while none was open. */
  private attach(ws: Socket): void {
    const s = this.session;
    if (!s) return void ws.close(1011, "no session");
    if (s.ws && s.ws !== ws) s.ws.close(1000, "replaced");
    s.ws = ws;
    const kept = s.buffer;
    s.buffer = [];
    s.bufferBytes = 0;
    for (const m of kept) ws.send(m);
  }

  private fromAssistant(ws: Socket, text: string): void {
    const s = this.session;
    if (!s || s.ws !== ws || s.exited) return;
    let m: { id?: number } & Record<string, unknown>;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    if (typeof m.id !== "number") return;
    const id = ++s.next;
    s.calls.set(id, m.id);
    s.toChrome.write(`${JSON.stringify({ ...m, id })}\0`);
  }

  private fromChrome(s: Session, text: string): void {
    let m: { id?: number } & Record<string, unknown>;
    try {
      m = JSON.parse(text);
    } catch {
      return;
    }
    let out = text;
    if (typeof m.id === "number") {
      const c = s.calls.get(m.id);
      s.calls.delete(m.id);
      if (c === undefined) return;
      if (typeof c !== "number") {
        const e = m.error as { message?: string } | undefined;
        return e ? c.reject(new Error(e.message ?? "CDP error")) : c.resolve(m.result ?? {});
      }
      out = JSON.stringify({ ...m, id: c });
    }
    if (s.ws && s.ws.readyState === 1) {
      s.ws.send(out);
      return;
    }
    s.buffer.push(out);
    s.bufferBytes += out.length;
    while (s.bufferBytes > BUFFER_BYTES && s.buffer.length) s.bufferBytes -= s.buffer.shift()!.length;
  }

  /** The live view's encoder: started, restarted (a key frame, another rate) and stopped by the assistant. */
  private video(ws: Socket) {
    let proc: ChildProcess | undefined;
    let cfg: { region: Region; width: number; fps: number; kbps: number } | undefined;
    let restartedAt = 0;
    let pending: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;
    const start = () => {
      proc?.kill("SIGKILL");
      if (!cfg || !this.o.ffmpeg || stopped) return;
      restartedAt = Date.now();
      const size = pictureSize(cfg.region, cfg.width);
      const input = this.o.encoderInput?.(cfg.region, cfg.fps) ?? [
        ...["-f", "x11grab", "-draw_mouse", "0", "-framerate", String(cfg.fps), "-video_size", `${cfg.region.width}x${cfg.region.height}`],
        ...["-i", `${this.o.display ?? ":99"}+${cfg.region.x},${cfg.region.y}`],
      ];
      const [cmd, ...args] = lowPriority([
        this.o.ffmpeg,
        ...encoderArgs(input, cfg.region, size.width, { fps: cfg.fps, kbps: cfg.kbps } as never),
      ]);
      const p = spawn(cmd!, args, {
        stdio: ["ignore", "pipe", "ignore"],
        env: { ...process.env, ...(this.o.display ? { DISPLAY: this.o.display } : {}) },
      });
      proc = p;
      p.stdout!.on("data", (b: Buffer) => {
        if (proc === p && ws.readyState === 1) ws.send(b);
      });
      p.on("exit", () => {
        if (proc === p && !stopped) restart(1000);
      });
    };
    const restart = (after = Math.max(0, restartedAt + 1000 - Date.now())) => {
      if (stopped || pending) return;
      pending = setTimeout(() => {
        pending = undefined;
        start();
      }, after);
    };
    let tick = performance.now();
    const lag = setInterval(() => {
      const now = performance.now();
      const ms = Math.max(0, now - tick - 500);
      tick = now;
      if (ws.readyState === 1) ws.send(JSON.stringify({ type: "lag", ms: Math.round(ms) }));
    }, 500);
    const stop = () => {
      stopped = true;
      clearInterval(lag);
      clearTimeout(pending);
      proc?.kill("SIGKILL");
      proc = undefined;
    };
    return {
      stop,
      message: (text: string) => {
        let m: Record<string, unknown>;
        try {
          m = JSON.parse(text);
        } catch {
          return;
        }
        if (m.type === "start" && m.region && typeof m.fps === "number" && typeof m.kbps === "number") {
          cfg = {
            region: m.region as Region,
            width: Number(m.width) || (m.region as Region).width,
            fps: Math.min(15, m.fps),
            kbps: m.kbps,
          };
          restartedAt = 0;
          start();
        } else if (m.type === "keyframe") restart();
        else if (m.type === "tier" && cfg && typeof m.fps === "number" && typeof m.kbps === "number") {
          cfg = { ...cfg, fps: Math.min(15, m.fps), kbps: m.kbps };
          restart();
        } else if (m.type === "stop") stop();
      },
    };
  }
}

function killTree(pid: number | undefined): void {
  if (!pid) return;
  spawnSync("pkill", ["-KILL", "-P", String(pid)]);
  try {
    process.kill(pid, "SIGKILL");
  } catch {
    // gone
  }
}

/** This machine's private address (the cloud's private network, fdaa::/16): the only one the agent listens on. */
export function privateAddress(): string | undefined {
  for (const list of Object.values(networkInterfaces()))
    for (const a of list ?? []) if (a.family === "IPv6" && /^fdaa:/i.test(a.address)) return a.address;
  return undefined;
}

/** The Chromium the image installed (Playwright's), or KREWBOT_CHROME. */
export function findChromium(base = process.env.PLAYWRIGHT_BROWSERS_PATH ?? "/opt/ms-playwright"): string | undefined {
  if (process.env.KREWBOT_CHROME) return process.env.KREWBOT_CHROME;
  if (!existsSync(base)) return undefined;
  for (const d of readdirSync(base).filter((d) => d.startsWith("chromium-")))
    for (const sub of ["chrome-linux64/chrome", "chrome-linux/chrome"]) if (existsSync(join(base, d, sub))) return join(base, d, sub);
  return undefined;
}

if (import.meta.main) {
  const config = JSON.parse(readFileSync(process.env.KREWBOT_BROWSER_CONFIG ?? "/run/krewbot/browser.json", "utf8")) as {
    aid: string;
    generation: number;
    assistant: string;
    port?: number;
  };
  const key = readFileSync(process.env.KREWBOT_BROWSER_KEY ?? "/run/secrets/browser_key", "utf8").trim();
  const hostname = process.env.KREWBOT_BROWSER_LISTEN ?? privateAddress();
  if (!hostname) {
    log.error("no private address to listen on");
    process.exit(1);
  }
  const chrome = findChromium();
  if (!chrome) {
    log.error("no Chromium");
    process.exit(1);
  }
  const version = spawnSync(chrome, ["--version"], { encoding: "utf8" }).stdout?.trim() ?? "";
  const agent = new BrowserAgent({
    identity: { aid: config.aid, generation: config.generation, key },
    hostname,
    port: config.port ?? BROWSER_PORT,
    root: process.env.KREWBOT_BROWSER_ROOT ?? "/run/browser-profile",
    chrome,
    display: process.env.DISPLAY,
    ffmpeg: Bun.which("ffmpeg") ?? undefined,
    chromium: version,
  });
  agent.start();
  log.info("serving its assistant", { assistant: config.assistant, generation: config.generation });
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => void agent.stop().finally(() => process.exit(0)));
}
