import { existsSync, mkdirSync } from "node:fs";
import type { Subprocess } from "bun";
import { logger } from "../core/log.ts";
import type { TailscaleState } from "../protocol/models.ts";

const log = logger("tailscale");
export const NAME_PREFIX = "krewbot";
export const MAX_NUMBER = 10;

/** What the rest of the server needs from Tailscale. */
export interface TailscaleControl {
  state(): TailscaleState;
  /** Start sign-in (returns the state with the login link), or sign in with an auth key. */
  login(authKey?: string): Promise<TailscaleState>;
  onChange(listener: (s: TailscaleState) => void): () => void;
  stop(): Promise<void>;
}

/**
 * Prefers the machine's own Tailscale (decision of 2026-11-08): while it has a Tailscale address, the
 * server is reached there (the LAN listener binds it, with the pinned certificate) and the bundled node
 * isn't started. Without one, the bundled node runs as before. Checked every `everyMs`.
 */
export class PreferSystemTailscale implements TailscaleControl {
  private listeners = new Set<(s: TailscaleState) => void>();
  private bundledStarted = false;
  private last: string;
  private timer?: ReturnType<typeof setInterval>;

  constructor(
    private readonly bundled: TailscaleControl & { start(authKey?: string): void },
    private readonly systemAddresses: () => string[],
    everyMs = 10_000,
    /** Whether the built-in node may run (settings.json tailscale.enabled); the machine's own is used regardless. */
    private readonly enabled: () => boolean = () => true,
  ) {
    this.last = JSON.stringify(this.state());
    bundled.onChange(() => this.changed());
    this.timer = setInterval(() => this.check(), everyMs);
  }

  /** The state it starts in is nobody's news: listeners hear of changes from here on. */
  start(authKey?: string): void {
    if (!this.systemAddresses().length && this.enabled()) this.ensureBundled(authKey);
    this.last = JSON.stringify(this.state());
  }

  state(): TailscaleState {
    const enabled = this.enabled();
    const [address] = this.systemAddresses();
    if (address) return { state: "running", via: "system", address, enabled };
    if (!this.bundledStarted) return { state: "off", enabled };
    return { ...this.bundled.state(), via: "bundled", enabled };
  }

  async login(authKey?: string): Promise<TailscaleState> {
    if (this.systemAddresses().length) return this.state();
    this.ensureBundled(authKey);
    return { ...(await this.bundled.login(authKey)), via: "bundled", enabled: this.enabled() };
  }

  /** settings.json tailscale.enabled changed: start the built-in node, or stop it. */
  async enabledChanged(): Promise<void> {
    if (this.enabled()) return this.check();
    if (this.bundledStarted) {
      this.bundledStarted = false;
      await this.bundled.stop();
    }
    this.changed();
  }

  onChange(listener: (s: TailscaleState) => void) {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    await this.bundled.stop();
  }

  private check(authKey?: string) {
    if (!this.systemAddresses().length && this.enabled()) this.ensureBundled(authKey);
    this.changed();
  }

  private ensureBundled(authKey?: string) {
    if (this.bundledStarted || !this.enabled()) return;
    this.bundledStarted = true;
    this.bundled.start(authKey);
  }

  private changed() {
    const now = this.state();
    const key = JSON.stringify(now);
    if (key === this.last) return;
    this.last = key;
    for (const l of this.listeners) l(now);
  }
}

/** Used when the helper isn't available (tests, or a build without it). */
export class NoTailscale implements TailscaleControl {
  constructor(private readonly reason = "Tailscale isn't available in this build") {}
  state(): TailscaleState {
    return { state: "off", error: this.reason };
  }
  async login() {
    return this.state();
  }
  onChange() {
    return () => {};
  }
  async stop() {}
}

/**
 * The server node's name (design §4): the lowest `krewbotN` not used by another node on the tailnet.
 * Returns undefined when 1…10 are all taken.
 */
export function lowestFreeName(peers: string[]): string | undefined {
  const taken = new Set(peers.map((p) => p.toLowerCase()));
  for (let n = 1; n <= MAX_NUMBER; n++) if (!taken.has(`${NAME_PREFIX}${n}`)) return `${NAME_PREFIX}${n}`;
  return undefined;
}

/** Decide whether the node must move to another name, given its current DNS name and its peers. */
export function nameToMoveTo(desired: string, dnsName: string, peers: string[]): string | undefined {
  const label = dnsName.split(".")[0]!.toLowerCase();
  if (label === desired.toLowerCase()) return undefined; // got the name we asked for
  // Tailscale gave us a suffixed name (e.g. krewbot1-1): another node holds `desired`.
  const next = lowestFreeName([...peers, desired]);
  return next && next !== desired ? next : undefined;
}

interface HelperOptions {
  binary: string;
  stateDir: string;
  /** The server's tailnet listener the helper proxies to. */
  target: string;
  /** Persisted node name (read/write). */
  loadName(): string | undefined;
  saveName(name: string): void;
}

/** Runs and supervises the bundled `krewbot-tailscale` helper. */
export class TsnetHelper implements TailscaleControl {
  private proc: Subprocess<"ignore", "pipe", "pipe"> | undefined;
  private current: TailscaleState = { state: "starting" };
  private listeners = new Set<(s: TailscaleState) => void>();
  private stopping = false;
  private restarts = 0;
  private restartTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(private readonly opts: HelperOptions) {}

  static available(binary: string): boolean {
    return existsSync(binary);
  }

  start(authKey?: string): void {
    mkdirSync(this.opts.stateDir, { recursive: true, mode: 0o700 });
    const name = this.opts.loadName() ?? `${NAME_PREFIX}1`;
    this.stopping = false;
    this.proc = Bun.spawn([this.opts.binary, "--dir", this.opts.stateDir, "--hostname", name, "--target", this.opts.target], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      // Only the auth key is passed; nothing of KrewBot's environment goes to the helper.
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: this.opts.stateDir, ...(authKey ? { TS_AUTHKEY: authKey } : {}) },
    });
    const proc = this.proc;
    void this.readLines(proc, name);
    void proc.exited.then((code) => {
      if (this.stopping || this.proc !== proc) return;
      log.warn("helper exited", { code });
      // Keep the helper's own explanation (e.g. "enable HTTPS in the admin panel") when it gave one.
      const said = this.current.state === "error" ? this.current.error : undefined;
      this.set({ state: "error", error: said ?? `Tailscale stopped (exit ${code})` });
      if (this.restarts++ < 5) this.restartTimer = setTimeout(() => this.start(), 2000 * this.restarts);
    });
  }

  private async readLines(proc: NonNullable<typeof this.proc>, name: string) {
    const decoder = new TextDecoder();
    let buf = "";
    for await (const chunk of proc.stdout) {
      buf += decoder.decode(chunk, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) this.handleLine(line, name);
      }
    }
  }

  private handleLine(line: string, name: string) {
    let msg: { state: string; loginUrl?: string; dnsName?: string; peers?: string[]; error?: string };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    if (msg.state === "running" && msg.dnsName) {
      this.restarts = 0;
      const move = nameToMoveTo(name, msg.dnsName, msg.peers ?? []);
      if (move) {
        log.info("name taken on the tailnet; moving", { from: msg.dnsName, to: move });
        this.opts.saveName(move);
        void this.restart();
        return;
      }
      if (!this.opts.loadName()) this.opts.saveName(name);
      this.set({ state: "running", dnsName: msg.dnsName });
    } else if (msg.state === "needs_login") {
      this.set(msg.loginUrl ? { state: "needs_login", loginUrl: msg.loginUrl } : { state: "needs_login" });
    } else if (msg.state === "error") {
      this.set({ state: "error", error: msg.error ?? "Unknown error" });
    } else {
      this.set({ state: "starting" });
    }
  }

  state(): TailscaleState {
    return this.current;
  }

  async login(authKey?: string): Promise<TailscaleState> {
    if (authKey) {
      await this.restart(authKey);
      return this.waitFor((s) => s.state === "running" || s.state === "error", 30_000);
    }
    if (this.current.state === "needs_login" && this.current.loginUrl) return this.current;
    return this.waitFor((s) => s.state !== "starting", 15_000);
  }

  onChange(l: (s: TailscaleState) => void) {
    this.listeners.add(l);
    return () => this.listeners.delete(l);
  }

  async stop(): Promise<void> {
    await this.kill();
    this.set({ state: "off" });
  }

  private async kill(): Promise<void> {
    this.stopping = true;
    clearTimeout(this.restartTimer);
    this.proc?.kill();
    await this.proc?.exited;
    this.proc = undefined;
  }

  /** Not reported as off in between: devices see starting, then running. */
  private async restart(authKey?: string) {
    await this.kill();
    this.set({ state: "starting" });
    this.start(authKey);
  }

  private set(s: TailscaleState) {
    if (JSON.stringify(s) === JSON.stringify(this.current)) return;
    this.current = s;
    for (const l of this.listeners) l(s);
  }

  private waitFor(pred: (s: TailscaleState) => boolean, timeoutMs: number): Promise<TailscaleState> {
    if (pred(this.current)) return Promise.resolve(this.current);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        off();
        resolve(this.current);
      }, timeoutMs);
      const off = this.onChange((s) => {
        if (pred(s)) {
          clearTimeout(timer);
          off();
          resolve(s);
        }
      });
    });
  }
}
