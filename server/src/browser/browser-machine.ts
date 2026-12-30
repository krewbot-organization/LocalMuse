// The browser machine (design §14, browser machine): a hosted assistant's own second machine, with a dedicated CPU,
// where a browser session runs when the assistant's shared CPU was throttled. By default Chrome runs on the assistant
// itself; a NEW session goes to the browser machine only if the assistant was throttled within the last 60 minutes,
// browser credit remains and no start failed in the last 10 minutes. A session never moves mid-way (no reloads, no
// broken harness connections, no change of outbound address while a page is open). The cloud starts, suspends and
// meters it; the assistant asks through its gateway link (`lm-browser-start`, `lm-browser-idle`). Anything that goes
// wrong while starting: the session runs here, silently. The logins stay on the assistant: copied over into the
// browser machine's memory at the start, back before every suspend and at the end (logins-pack.ts). While the
// assistant is throttled right now, a start that fails for a while is asked again instead (Chrome here would crawl).
import { THROTTLE_EVERY_MS } from "../core/throttle.ts";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { JWK } from "jose";
import { logger } from "../core/log.ts";
import { AUTH_HEADER, BROWSER_PORT, signRequest, type MachineIdentity } from "../browser-machine/auth.ts";
import { decryptResult, newEcdhKey } from "../move/crypto.ts";
import { creditOf, type BrowserCredit, type GatewayAnswer, type GatewayKind } from "../relay/gateway.ts";
import type { VideoFeedback, VideoTrack } from "../relay/video-track.ts";
import { Cdp, GoneError } from "./cdp.ts";
import { setCookies, type Engine } from "./chrome.ts";
import { cookieParams, keepCookies, packProfile, pendingCookies, takePack, type PackCookie } from "./logins-pack.ts";
import { Adapter, FlvFrames, pictureSize, TIERS, type Region, type ScreenVideo } from "./screen-video.ts";
import { Tab } from "./tab.ts";

const log = logger("browser");

/** A session goes to the browser machine only within this long after the assistant was last throttled. */
export const THROTTLE_WINDOW_MS = 60 * 60_000;
/**
 * After a cold start (an update), the machine's CPU credit is back at its starting level (about 100 CPU seconds on a
 * 2 GB assistant, measured 2026-12-21) and only grows while it's awake: new sessions go to the browser machine until
 * the server has been awake this long (owner, 2026-12-21), counted by the throttle meter's looks, so time suspended
 * doesn't count. A server starts with its machine, so the count starts at a cold start.
 */
export const COLD_START_AWAKE_MS = 60 * 60_000;
/** Throttled this long without a break, a session running here moves to the browser machine (owner, 2026-12-21). */
export const MOVE_AFTER_MS = 2 * 60_000;
/** A move that couldn't start (no credit, a failed start) is tried again after this. */
export const MOVE_RETRY_MS = 10 * 60_000;
/** After a start that failed, sessions run here for this long (not while throttled now). */
export const BACKOFF_MS = 10 * 60_000;
/** Throttled now: a throttled window ended within this (the meter looks every 10 s). */
export const THROTTLED_NOW_MS = 60_000;
/** Throttled now, a start that failed for a while (not a refusal for credit) is asked again for about this long. */
export const RETRY_MS = 60_000;
/** The pause between two such asks. */
export const RETRY_EVERY_MS = 2000;
/** No activity for this long: the logins come back and the browser machine may be suspended. */
export const BROWSER_IDLE_MS = 60_000;
/** The cloud's answer to a start, at most (it waits for the machine itself up to 20 s). */
export const START_TIMEOUT_MS = 30_000;
/** The agent answering after the cloud said started. */
export const AGENT_TIMEOUT_MS = 15_000;
/** A dropped connection to the browser machine reopened within this, or the session is lost. */
export const RECONNECT_MS = 30_000;
/** A pull of the logins before the assistant sleeps, at most. */
export const SLEEP_PULL_MS = 10_000;

/** What the cloud grants (decrypted from its answer to `lm-browser-start`). */
export interface BrowserGrant {
  address: string;
  port: number;
  generation: number;
  /** The per-assistant key (base64url, 32 bytes): the server's alone, never the agent's shell's. */
  key: string;
  credit: BrowserCredit;
}

/** `browser-machine.json`, in the server's own state folder (0600, never shared with the agent). */
export interface MachineState {
  /** When a throttled window last ended (ms, wall clock: time asleep counts towards the window). */
  lastThrottledAt?: number;
  /** The logins' version: a pack is taken only if its version is higher. */
  version: number;
  /**
   * The session on the browser machine and the logins' version here when its copy was made (or last taken back): a
   * copy comes back only while the version here is still that one (newer logins here always win).
   */
  session?: { id: string; base: number };
  /** When a start last failed (ms). */
  failedAt?: number;
  /** The last grant (the address and key the server connects with). */
  grant?: BrowserGrant;
  /** The browser credit as the cloud last said. */
  credit?: BrowserCredit;
  /** A start was refused for credit (no_credit, cap_reached): local until the cloud's word says some is left. */
  creditOut?: boolean;
}

/** The cloud's refusals that mean the credit is used up (any other one: this session runs here, with the backoff). */
const CREDIT_OUT = new Set(["no_credit", "cap_reached"]);

class CreditOutError extends Error {}

/** The grant in the cloud's answer, checked. */
export function grantOf(v: unknown): BrowserGrant | undefined {
  if (!v || typeof v !== "object") return undefined;
  const g = v as Record<string, unknown>;
  const credit = creditOf(g.credit);
  if (typeof g.address !== "string" || !/^[0-9a-fA-F:.]{2,45}$/.test(g.address)) return undefined;
  if (
    !Number.isInteger(g.port) ||
    (g.port as number) < 1 ||
    (g.port as number) > 65535 ||
    !Number.isSafeInteger(g.generation) ||
    typeof g.key !== "string" ||
    !credit
  )
    return undefined;
  if (Buffer.from(g.key, "base64url").length !== 32) return undefined;
  return {
    address: g.address,
    port: g.port as number,
    generation: g.generation as number,
    key: g.key,
    credit,
  };
}

export interface BrowserMachineOptions {
  /** browser-machine.json. */
  file: string;
  /** KrewBot's Chromium profile (the logins' home). */
  profileDir: string;
  /** A folder of the server's own for packs on their way in (on the volume, next to the profile). */
  scratch: string;
  /** This assistant's id (the key check binds to it). */
  aid: string;
  /** A hosted assistant (a gateway). Elsewhere nothing here runs. */
  hosted: () => boolean;
  gateway: { send(kind: GatewayKind, claims?: Record<string, unknown>, timeoutMs?: number): Promise<GatewayAnswer> };
  /** Lets the server's user reach this address (the firewall's one browser address); default: nothing to do. */
  allowAddress?: (address: string) => Promise<void>;
  /** The page size. */
  viewport: { width: number; height: number };
  now?: () => number;
  fetch?: typeof fetch;
  windowMs?: number;
  backoffMs?: number;
  idleMs?: number;
  startTimeoutMs?: number;
  agentTimeoutMs?: number;
  reconnectMs?: number;
  /** How often the idle check runs (default 5 s). */
  checkEveryMs?: number;
  retryMs?: number;
  retryEveryMs?: number;
}

/** A browser machine started and answering, with no session yet: the move's first half (Browsers.move). */
export interface ReadyMachine {
  /** The session: the logins (as they are now) go over, then its Chromium is the engine. */
  open(): Promise<Engine>;
  /** Not used after all: it may be suspended again. */
  cancel(): void;
}

/** Signed requests to one browser machine. */
export class MachineClient {
  constructor(
    private id: MachineIdentity,
    private base: string,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  static of(aid: string, g: BrowserGrant, fetcher?: typeof fetch): MachineClient {
    return new MachineClient({ aid, generation: g.generation, key: g.key }, baseOf(g), fetcher);
  }

  /** A newer grant for the same session (a resume): the address, key or generation may have changed. */
  update(aid: string, g: BrowserGrant): void {
    this.id = { aid, generation: g.generation, key: g.key };
    this.base = baseOf(g);
  }

  headers(method: string, path: string): Record<string, string> {
    return { [AUTH_HEADER]: signRequest(this.id, method, path) };
  }

  request(method: string, path: string, o: { body?: BodyInit; timeoutMs?: number } = {}): Promise<Response> {
    return this.fetcher(this.base + path, {
      method,
      headers: this.headers(method, path),
      ...(o.body !== undefined ? { body: o.body } : {}),
      signal: AbortSignal.timeout(o.timeoutMs ?? 10_000),
    } as RequestInit);
  }

  async health(timeoutMs = 5000): Promise<{ generation: number; chromium: string; session: { id: string; version: number } | null }> {
    const r = await this.request("GET", "/v1/health", { timeoutMs });
    if (!r.ok) throw new Error(`the browser machine answered ${r.status}`);
    return (await r.json()) as { generation: number; chromium: string; session: { id: string; version: number } | null };
  }

  /** A WebSocket to `path`, once open (refused or 10 s without opening: an error). */
  socket(path: string): Promise<WebSocket> {
    const url = this.base.replace(/^http/, "ws") + path;
    return new Promise((resolve, reject) => {
      const ws = new WebSocket(url, { headers: this.headers("GET", path) } as unknown as string[]);
      ws.binaryType = "arraybuffer";
      const timer = setTimeout(() => {
        ws.close();
        reject(new Error("the browser machine didn't open the connection"));
      }, 10_000);
      ws.onopen = () => {
        clearTimeout(timer);
        resolve(ws);
      };
      ws.onerror = () => {
        clearTimeout(timer);
        reject(new Error("the browser machine refused the connection"));
      };
    });
  }
}

const baseOf = (g: { address: string; port: number }) => `http://${g.address.includes(":") ? `[${g.address}]` : g.address}:${g.port}`;

/** What the agent is told when the browser machine went away under a session. */
export const MACHINE_LOST =
  "The browser stopped: the machine it ran on went away, and its pages are gone. Open the page again if the task still needs it";

export class BrowserMachines {
  private state: MachineState;
  private current?: RemoteEngine;
  /** Time awake since this server started (the throttle meter's count; hosted Linux only). */
  private awakeMs = 0;
  /** The throttle meter runs (a hosted Linux machine): only then is a start a cold start that counts. */
  private metered = false;
  /** When this run of throttled windows began (none more than THROTTLED_NOW_MS apart). */
  private throttledSince?: number;
  /** No move before this (one couldn't start). */
  private moveAfter = 0;
  /** Starts that failed (the server's metrics). */
  failures = 0;
  private readonly now: () => number;

  constructor(readonly o: BrowserMachineOptions) {
    this.now = o.now ?? Date.now;
    this.state = this.read();
  }

  /** The session running on the browser machine now, if any. */
  get remote(): RemoteEngine | undefined {
    return this.current;
  }

  get version(): number {
    return this.state.version;
  }

  get lastThrottledAt(): number | undefined {
    return this.state.lastThrottledAt;
  }

  /** The throttle meter saw a throttled window end now. */
  /** The throttle meter started: from now on its count says how long the server has been awake. */
  meterStarted(): void {
    this.metered = true;
  }

  /** The throttle meter's count of time awake. */
  awake(ms: number): void {
    this.awakeMs += ms;
  }

  throttled(at: number): void {
    const last = this.state.lastThrottledAt;
    // Its window began a look earlier.
    // A server started while throttled has no start of its own run yet: this window begins it.
    if (this.throttledSince === undefined || last === undefined || at - last >= THROTTLED_NOW_MS)
      this.throttledSince = at - THROTTLE_EVERY_MS;
    this.save({ lastThrottledAt: at });
  }

  /** The cloud's word on the credit (a heartbeat's answer): past credit + cap, the remote session ends at once. */
  creditUpdate(c: BrowserCredit): void {
    this.save({ credit: c, ...(c.usedSeconds < c.creditSeconds ? { creditOut: false } : {}) });
    if (this.current && c.usedSeconds >= c.creditSeconds + c.capSeconds) {
      log.info("browser machine: credit and its 30 more minutes used up; ending the session");
      void this.current.end(
        "Browser credit used up: this browser closed. Open the page again to carry on (on the assistant's own machine).",
      );
    }
  }

  /** A throttled window ended within the last minute: Chrome here would crawl. */
  throttledNow(): boolean {
    const t = this.state.lastThrottledAt;
    return t !== undefined && this.now() - t < THROTTLED_NOW_MS;
  }

  /** Why a new session runs here, or undefined when it goes to the browser machine. */
  localReason(): string | undefined {
    if (!this.o.hosted()) return "not hosted";
    const now = this.now();
    const t = this.state.lastThrottledAt;
    const coldStart = this.metered && this.awakeMs < COLD_START_AWAKE_MS;
    if (!coldStart && (t === undefined || now - t >= (this.o.windowMs ?? THROTTLE_WINDOW_MS))) return "not throttled lately";
    const c = this.state.credit;
    if ((c && c.usedSeconds >= c.creditSeconds) || this.state.creditOut) return "no browser credit left";
    if (this.state.failedAt !== undefined && now - this.state.failedAt < (this.o.backoffMs ?? BACKOFF_MS) && !this.throttledNow())
      return "a start failed lately";
    return undefined;
  }

  /** Why a new session goes to the browser machine (once localReason says it may), for the log. */
  remoteReason(): "cold start" | "throttled lately" | "other" {
    if (this.metered && this.awakeMs < COLD_START_AWAKE_MS) return "cold start";
    const t = this.state.lastThrottledAt;
    if (t !== undefined && this.now() - t < (this.o.windowMs ?? THROTTLE_WINDOW_MS)) return "throttled lately";
    return "other";
  }

  /**
   * A session running here should move to the browser machine: throttled for MOVE_AFTER_MS without a break (owner,
   * 2026-12-21: an assistant must not stay stuck with Chrome on its throttled machine), with credit left, and no move
   * that couldn't start in the last MOVE_RETRY_MS.
   */
  wantsMove(): boolean {
    return this.throttledNow() && this.throttledSince !== undefined && this.now() - this.throttledSince >= MOVE_AFTER_MS && this.canMove();
  }

  /**
   * A move could start now, whatever the CPU: hosted, credit left, and no move that couldn't start in the last
   * MOVE_RETRY_MS. The memory watchdog's move (owner, 2026-12-27) asks only this.
   */
  canMove(): boolean {
    return !this.moveBlock();
  }

  /** Why a move can't start now, for the log (owner, 2026-12-28); undefined when it can. */
  moveBlock(): string | undefined {
    const c = this.state.credit;
    if (!this.o.hosted()) return "not hosted";
    if (this.state.creditOut || (c && c.usedSeconds >= c.creditSeconds)) return "no browser credit left";
    if (this.now() < this.moveAfter) return "a browser machine start failed in the last 10 minutes";
    return undefined;
  }

  /**
   * The browser machine started and answering, for a move: undefined when it can't (no credit, a failed start), and
   * then no other try for MOVE_RETRY_MS. Nothing here changes until its `open`.
   */
  async ready(): Promise<ReadyMachine | undefined> {
    const sessionId = crypto.randomUUID();
    let grant: BrowserGrant | undefined;
    try {
      grant = await this.grant("new", sessionId);
      await this.o.allowAddress?.(grant.address);
      const client = MachineClient.of(this.o.aid, grant, this.o.fetch);
      const chromium = await this.waitForAgent(client);
      let used = false;
      return {
        open: async () => {
          used = true;
          // Not opened: the machine may sleep again (as after a failed start).
          await this.openSession(client, sessionId).catch((err) => {
            void this.idle(sessionId, true, this.now());
            throw err;
          });
          const engine = new RemoteEngine(this, client, sessionId);
          this.current = engine;
          log.info("browser session: moved to the browser machine", { sessionId, chromium });
          return engine;
        },
        cancel: () => {
          if (!used) void this.idle(sessionId, true, this.now());
        },
      };
    } catch (err) {
      this.moveAfter = this.now() + MOVE_RETRY_MS;
      if (!(err instanceof CreditOutError)) this.failures++;
      log.warn("browser machine: couldn't start for a move; trying again later", {
        reason: err instanceof Error ? err.message : String(err),
      });
      if (grant) void this.idle(sessionId, true, this.now());
      return undefined;
    }
  }

  /** A move failed half-way (the session couldn't open): no other try for MOVE_RETRY_MS. */
  moveFailed(): void {
    this.moveAfter = this.now() + MOVE_RETRY_MS;
    this.failures++;
  }

  /**
   * A new session: on the browser machine when it should and can (an Engine), else undefined (run it here). A failure
   * is logged, counted and means local, silently; but while throttled now, a start that failed (anything but a refusal
   * for credit) is asked again, the same session, for about a minute, and then this throws: the action fails, and the
   * next one asks again.
   */
  async open(): Promise<Engine | undefined> {
    const why = this.localReason();
    if (why) {
      if (this.o.hosted()) log.debug("browser session: local", { why });
      return undefined;
    }
    const sessionId = crypto.randomUUID();
    const remoteWhy = this.remoteReason();
    const until = Date.now() + (this.o.retryMs ?? RETRY_MS);
    let grant: BrowserGrant | undefined;
    for (;;) {
      try {
        grant = await this.grant("new", sessionId);
        await this.o.allowAddress?.(grant.address);
        const client = MachineClient.of(this.o.aid, grant, this.o.fetch);
        const chromium = await this.waitForAgent(client);
        await this.openSession(client, sessionId);
        const engine = new RemoteEngine(this, client, sessionId);
        this.current = engine;
        log.info("browser session: on the browser machine", { sessionId, chromium, why: remoteWhy });
        return engine;
      } catch (err) {
        if (err instanceof CreditOutError) {
          log.info("browser machine: no credit, local");
          return undefined;
        }
        this.failures++;
        const reason = err instanceof Error ? err.message : String(err);
        if (this.throttledNow()) {
          if (Date.now() < until) {
            log.warn("browser machine: couldn't start, asking again (throttled here)", { reason });
            await Bun.sleep(this.o.retryEveryMs ?? RETRY_EVERY_MS);
            continue;
          }
          log.warn("browser machine: couldn't start; not local while throttled", { reason });
          if (grant) void this.idle(sessionId, true, this.now());
          throw new Error(
            "The browser couldn't start: this assistant's machine is short of CPU right now and its browser machine didn't come up in time. Try again.",
            { cause: err },
          );
        }
        this.save({ failedAt: this.now() });
        log.warn("browser machine: couldn't start, local", { reason });
        // Started but not usable: it may be suspended again.
        if (grant) void this.idle(sessionId, true, this.now());
        return undefined;
      }
    }
  }

  /** A grant from the cloud through the gateway link. */
  async grant(open: "new" | "resume", sessionId: string): Promise<BrowserGrant> {
    const key = await newEcdhKey();
    const timeout = this.o.startTimeoutMs ?? START_TIMEOUT_MS;
    const r = await Promise.race([
      this.o.gateway.send("lm-browser-start", { sessionId, open, resultKey: key.publicJwk as JWK }, timeout),
      Bun.sleep(timeout).then((): GatewayAnswer => ({ ok: false, error: "timeout" })),
    ]);
    if (!r.ok) {
      const credit = creditOf(r.body?.credit);
      if (credit) this.save({ credit });
      if (CREDIT_OUT.has(r.error)) {
        this.save({ creditOut: true });
        throw new CreditOutError(`refused: ${r.error}`);
      }
      throw new Error(`refused: ${r.error}`);
    }
    if (typeof r.body.box !== "string" || r.body.request === undefined) throw new Error("the grant came without its box");
    const grant = grantOf(JSON.parse(await decryptResult(r.body.box, key.privateKey, String(r.body.request))));
    if (!grant) throw new Error("the grant isn't one");
    this.save({ grant, credit: grant.credit, creditOut: false });
    return grant;
  }

  /** The agent answers within AGENT_TIMEOUT_MS after the cloud said started. */
  private async waitForAgent(client: MachineClient): Promise<string> {
    const until = Date.now() + (this.o.agentTimeoutMs ?? AGENT_TIMEOUT_MS);
    let last = "";
    while (Date.now() < until) {
      try {
        // Its Chromium's version is the agent's word (the grant doesn't carry it).
        return (await client.health(Math.max(500, Math.min(3000, until - Date.now())))).chromium;
      } catch (err) {
        last = err instanceof Error ? err.message : String(err);
        await Bun.sleep(250);
      }
    }
    throw new Error(`the browser machine's agent didn't answer (${last})`);
  }

  /**
   * Sends the logins and opens the session. A session the browser machine still has (this server restarted with one
   * open, or another start's): its logins come back first if newer, then it's closed.
   */
  private async openSession(client: MachineClient, sessionId: string): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      const old = (await client.health()).session;
      if (old) {
        log.info("browser machine: an earlier session is still open; taking its logins and closing it", { session: old.id });
        await this.pull(client, old.id, "DELETE", "/v1/session").catch((err) =>
          log.warn("couldn't close it cleanly", { error: String(err) }),
        );
      }
      this.save({ session: { id: sessionId, base: this.state.version } });
      const pack = packProfile(
        this.o.profileDir,
        { version: this.state.version, cookies: pendingCookies(this.o.profileDir) },
        join(this.o.scratch, "out"),
      );
      const path = `/v1/session?id=${encodeURIComponent(sessionId)}`;
      const r = await client.request("POST", path, { body: pack.stream, timeoutMs: 120_000 });
      await pack.done.catch((err) => log.warn("packing the logins failed", { error: String(err) }));
      if (r.ok) return;
      if (r.status !== 409) throw new Error(`the browser machine refused the session (${r.status})`);
    }
    throw new Error("the browser machine kept another session open");
  }

  /**
   * A pack from the browser machine (`GET /v1/logins` or `DELETE /v1/session`), taken if newer and only if the logins
   * here haven't changed since that session's copy was made.
   */
  async pull(client: MachineClient, sessionId: string, method: "GET" | "DELETE", path: string, timeoutMs = 120_000): Promise<void> {
    const r = await client.request(method, path, { timeoutMs });
    if (!r.ok) throw new Error(`the browser machine answered ${r.status}`);
    const s = this.state.session;
    if (s?.id !== sessionId || s.base !== this.state.version) {
      await r.body?.cancel();
      log.warn("browser machine: refused its copy of the logins, they changed here since", { local: this.state.version, base: s?.base });
      return;
    }
    const t = await takePack(r.body, this.o.profileDir, this.state.version, join(this.o.scratch, "in"));
    if (t.taken) {
      this.save({ version: t.version, session: { id: sessionId, base: t.version } });
      log.info("browser machine: logins taken", { version: t.version });
    } else log.warn("browser machine: refused an older copy of the logins", { version: t.version, local: t.local });
  }

  /** Tells the cloud the browser machine may be suspended (`done`: the session ended). */
  async idle(sessionId: string, done: boolean, lastActivityAt: number): Promise<void> {
    const r = await this.o.gateway.send("lm-browser-idle", { sessionId, done, lastActivityAt: Math.floor(lastActivityAt / 1000) });
    if (!r.ok) log.warn("browser machine: the cloud didn't take the idle word", { error: r.error });
  }

  /** The remote session is over (closed, ended or lost). */
  ended(engine: RemoteEngine, lost: boolean): void {
    if (this.current === engine) this.current = undefined;
    if (lost) {
      this.failures++;
      this.save({ failedAt: this.now() });
    }
  }

  /**
   * The local engine for a hosted session: the logins a browser-machine session left (its cookies) are set at its
   * launch, once, and when it ends the logins' version goes up (they changed here).
   */
  local(engine: Engine): Engine {
    if (!this.o.hosted()) return engine;
    const cookies = pendingCookies(this.o.profileDir, true);
    const set = cookies.length
      ? engine.cdp
          .send("Storage.setCookies", { cookies: cookieParams(cookies) })
          .catch((err) => log.warn("couldn't set the logins' cookies", { error: String(err) }))
      : Promise.resolve();
    let bumped = false;
    const bump = () => {
      if (bumped) return;
      bumped = true;
      this.save({ version: this.state.version + 1 });
    };
    engine.onClose(bump);
    return {
      get cdp() {
        return engine.cdp;
      },
      pid: engine.pid,
      shared: engine.shared,
      keepAlive: engine.keepAlive,
      newTab: async (guard, url) => {
        await set;
        return engine.newTab(guard, url);
      },
      setCookies: (c) => engine.setCookies(c),
      close: async () => {
        // Its cookies as Chromium has them (its session cookies would end with it, and the last persistent ones may not
        // be on disk yet): kept for the next launch, here or on the browser machine. A throttled machine's Chrome is slow
        // to answer (it's why a session moves), so it gets 20 s; a frozen one still doesn't hold the close up for long.
        const r = await Promise.race([
          engine.cdp.send<{ cookies: PackCookie[] }>("Storage.getCookies").catch(() => undefined),
          Bun.sleep(20_000).then(() => undefined),
        ]);
        if (r?.cookies.length) keepCookies(this.o.profileDir, r.cookies);
        await engine.close();
        bump();
      },
      onClose: (fn) => engine.onClose(fn),
    };
  }

  /** The heartbeat's claim: the session and whether it was used in the last minute. */
  heartbeatClaims(): Record<string, unknown> {
    const e = this.current;
    return e ? { browser: { sessionId: e.sessionId, active: e.active() } } : {};
  }

  /**
   * The assistant is going to sleep: the logins come back first, then the browser machine is suspended (not stopped),
   * whatever the activity (a live view included): asleep, nothing here uses it.
   */
  async beforeSleep(): Promise<void> {
    await this.current?.suspend(SLEEP_PULL_MS, true);
  }

  read(): MachineState {
    try {
      const s = JSON.parse(readFileSync(this.o.file, "utf8")) as MachineState;
      return { ...s, version: Number(s.version) || 0 };
    } catch {
      return { version: 0 };
    }
  }

  /**
   * The change holds in memory at once; the file follows. A file that can't be written (a full disk, a permission)
   * is logged and the server goes on: the state is written again with the next change.
   */
  save(change: Partial<MachineState>): void {
    this.state = { ...this.state, ...change };
    try {
      mkdirSync(dirname(this.o.file), { recursive: true, mode: 0o700 });
      const tmp = `${this.o.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.state), { mode: 0o600 });
      chmodSync(tmp, 0o600);
      renameSync(tmp, this.o.file);
    } catch (err) {
      log.warn("browser machine: couldn't save its state; kept in memory", { error: String(err) });
    }
  }

  /** The file exists (a hosted server that used it). */
  get known(): boolean {
    return existsSync(this.o.file);
  }
}

/**
 * An Engine whose Chromium runs on the browser machine: CDP over a WebSocket that's reopened when it drops (an
 * assistant suspend kills its sockets; the browser machine keeps Chromium's pipe, so targets and session ids stay
 * valid), activity tracked for the idle suspend, the live view encoded over there and forwarded through here.
 */
export class RemoteEngine implements Engine {
  readonly cdp: Cdp & { park(): void };
  readonly pid = undefined;
  readonly shared = false;
  readonly keepAlive = false;
  readonly screenVideo: ScreenVideo;
  private lastActivity: number;
  private videos = 0;
  private suspended = false;
  private transition?: Promise<void>;
  private finished = false;
  private closeHandlers = new Set<() => void>();
  private readonly timer: ReturnType<typeof setInterval>;
  private readonly now: () => number;

  constructor(
    private readonly m: BrowserMachines,
    readonly client: MachineClient,
    readonly sessionId: string,
  ) {
    this.now = m.o.now ?? Date.now;
    this.lastActivity = this.now();
    this.cdp = Cdp.reconnecting(() => this.connect("/v1/cdp?session=" + encodeURIComponent(sessionId)), {
      graceMs: m.o.reconnectMs ?? RECONNECT_MS,
      closedReason: MACHINE_LOST,
    });
    this.cdp.onSend = () => this.touch();
    this.cdp.onClose(() => {
      const lost = !this.finished;
      this.finished = true;
      clearInterval(this.timer);
      if (lost) log.warn("browser machine: the session was lost");
      m.ended(this, lost);
      for (const fn of this.closeHandlers) fn();
    });
    this.screenVideo = new RemoteScreenVideo(this);
    this.timer = setInterval(() => void this.idleCheck(), m.o.checkEveryMs ?? 5000);
  }

  /** Activity: a CDP call the gate or the browsers sent, or the live view running. */
  touch(): void {
    this.lastActivity = this.now();
  }

  /** Used in the last minute (the heartbeat's `active`). */
  active(): boolean {
    return this.videos > 0 || this.now() - this.lastActivity < (this.m.o.idleMs ?? BROWSER_IDLE_MS);
  }

  get isSuspended(): boolean {
    return this.suspended;
  }

  videoStarted(): void {
    this.videos++;
    this.touch();
  }

  videoStopped(): void {
    this.videos = Math.max(0, this.videos - 1);
    this.touch();
  }

  private async idleCheck(): Promise<void> {
    if (this.finished || this.suspended || this.transition || this.videos) return;
    if (this.now() - this.lastActivity < (this.m.o.idleMs ?? BROWSER_IDLE_MS)) return;
    await this.suspend();
  }

  /**
   * No activity for a minute (or the assistant goes to sleep): the logins come back (a live copy is good only after a
   * quiet minute, which this waited for), the connection is parked and the cloud is told it may suspend the machine.
   * Activity meanwhile calls the suspend off, unless the assistant is going to sleep.
   */
  async suspend(pullMs = 60_000, sleeping = false): Promise<void> {
    // Going to sleep: after an idle suspend or a resume under way, whatever it decided.
    if (sleeping) await this.transition?.catch(() => {});
    if (this.finished || this.suspended) return this.transition;
    return (this.transition ??= (async () => {
      const startedAt = this.lastActivity;
      await this.m
        .pull(this.client, this.sessionId, "GET", "/v1/logins", pullMs)
        .catch((err) => log.warn("browser machine: couldn't pull the logins", { error: String(err) }));
      if (!sleeping && this.lastActivity !== startedAt && this.now() - this.lastActivity < (this.m.o.idleMs ?? BROWSER_IDLE_MS)) return;
      this.suspended = true;
      this.cdp.park();
      log.info("browser machine: idle, asking for its suspend", { sessionId: this.sessionId });
      await this.m.idle(this.sessionId, false, this.lastActivity);
    })().finally(() => (this.transition = undefined)));
  }

  /** Resumes a suspended session (a grant for it again); a refusal ends the session. */
  async awake(): Promise<void> {
    await this.transition;
    if (!this.suspended) return;
    await (this.transition ??= (async () => {
      try {
        const g = await this.m.grant("resume", this.sessionId);
        this.client.update(this.m.o.aid, g);
        await this.m.o.allowAddress?.(g.address);
        this.suspended = false;
        log.info("browser machine: resumed", { sessionId: this.sessionId });
      } catch (err) {
        throw new GoneError(`couldn't resume it: ${err instanceof Error ? err.message : String(err)}`);
      }
    })().finally(() => (this.transition = undefined)));
  }

  /** A socket to the browser machine for this session: resumed first, and only while it still has the session. */
  async connect(path: string): Promise<WebSocket> {
    await this.awake();
    const h = await this.client.health();
    if (h.session?.id !== this.sessionId) throw new GoneError("the browser machine no longer has this session");
    return this.client.socket(path);
  }

  async newTab(guard: () => number[], _url?: string): Promise<Tab> {
    const { targetId } = await this.cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank" });
    // Pages there can never reach the agent's own port either.
    const tab = await Tab.attach(this.cdp, targetId, () => [...guard(), BROWSER_PORT], { hosted: true });
    await tab.fitWindow(this.m.o.viewport).catch((err) => log.debug("couldn't size the window", { error: String(err) }));
    return tab;
  }

  setCookies(cookies: Parameters<Engine["setCookies"]>[0]): Promise<void> {
    return setCookies(this.cdp, cookies);
  }

  /** The session ends (no page left): resumed if asleep, closed with its final logins, and the cloud told. */
  async close(): Promise<void> {
    await this.finish();
  }

  /** Ends the session now with this reason for the agent (credit used up). */
  async end(reason: string): Promise<void> {
    await this.finish(reason);
  }

  private async finish(reason?: string): Promise<void> {
    if (this.finished) return;
    this.finished = true;
    clearInterval(this.timer);
    try {
      await this.awake();
      // The agent closes the CDP socket with the session: not a drop to reconnect after.
      this.cdp.park();
      await this.m.pull(this.client, this.sessionId, "DELETE", "/v1/session");
    } catch (err) {
      log.warn("browser machine: couldn't close the session cleanly", { error: String(err) });
    }
    this.m.ended(this, false);
    void this.m.idle(this.sessionId, true, this.lastActivity);
    if (reason) this.cdp.end(reason);
    else this.cdp.close();
  }

  onClose(fn: () => void): void {
    this.closeHandlers.add(fn);
  }
}

/**
 * The live view of a browser-machine session (design §14): the encoder runs next to Chromium over there; its FLV
 * comes over a WebSocket and goes on to the device's video track as a local stream's does. The device's NACKs arrive
 * here, so the rate is chosen here, from the loss and the browser machine's own timer lag.
 */
export class RemoteScreenVideo implements ScreenVideo {
  constructor(private readonly engine: RemoteEngine) {}

  stream(region: Region, maxWidth: number, track: VideoTrack, changed?: () => void) {
    const size = pictureSize(region, maxWidth);
    const adapt = new Adapter();
    const engine = this.engine;
    let ws: WebSocket | undefined;
    let stopped = false;
    let lag = 0;
    const send = (m: Record<string, unknown>) => {
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
    };
    const open = async () => {
      if (stopped) return;
      try {
        const sock = await engine.connect("/v1/video");
        if (stopped) return void sock.close();
        ws = sock;
        // Each encoder run over there (the start, a key frame, another rate) is a new FLV on the same socket: its
        // first message starts with the file's header, and it's read afresh, as a local restart's is.
        const reader = () => {
          let first = true;
          return new FlvFrames((nals) => {
            track.sendFrame(nals, performance.now());
            if (first) first = false;
            else changed?.();
          });
        };
        let flv = reader();
        sock.onmessage = (e) => {
          if (typeof e.data === "string") {
            const m = JSON.parse(e.data) as { type?: string; ms?: number };
            if (m.type === "lag" && typeof m.ms === "number") lag = m.ms;
            return;
          }
          const b = Buffer.from(e.data as ArrayBuffer);
          if (isFlvStart(b)) flv = reader();
          flv.push(b);
        };
        sock.onclose = () => {
          if (ws !== sock || stopped) return;
          ws = undefined;
          setTimeout(() => void open(), 1000);
        };
        const tier = TIERS[adapt.tier]!;
        sock.send(JSON.stringify({ type: "start", region, width: size.width, fps: tier.fps, kbps: tier.kbps }));
      } catch (err) {
        log.warn("browser machine: the live video couldn't start", { error: String(err) });
        if (!stopped) setTimeout(() => void open(), 2000);
      }
    };
    engine.videoStarted();
    track.onFeedback = (f: VideoFeedback) => {
      if ("keyframe" in f) return send({ type: "keyframe" });
      adapt.nacked(f.nacked);
    };
    const timer = setInterval(() => {
      // Frames as they arrive here: a starved encoder over there (or a slow link) steps down the same.
      if (adapt.step(performance.now(), track.packets, lag, track.frames)) {
        const t = TIERS[adapt.tier]!;
        log.info("live video: rate changed", { ...t, lagMs: Math.round(lag) });
        send({ type: "tier", fps: t.fps, kbps: t.kbps });
      }
    }, 500);
    void open();
    return {
      ...size,
      keyframe: () => send({ type: "keyframe" }),
      stop: () => {
        if (stopped) return;
        stopped = true;
        clearInterval(timer);
        track.onFeedback = undefined;
        send({ type: "stop" });
        ws?.close();
        engine.videoStopped();
      },
    };
  }
}

/** The start of an FLV file as ffmpeg writes it: "FLV", version 1, flags, a 9-byte header, a zero first tag size. */
function isFlvStart(b: Buffer): boolean {
  return b.length >= 13 && b.toString("latin1", 0, 4) === "FLV\x01" && b.readUInt32BE(5) === 9 && b.readUInt32BE(9) === 0;
}

export type { PackCookie };

/** The root helper's socket (container/netd): it sets the one browser-machine address the server's user may reach. */
export const NETD_SOCKET = "/run/krewbot/netd.sock";

/**
 * Asks the root helper to let the server's user reach `address` (the firewall's only browser address). Where there's no
 * helper (no firewall: a Mac, a self-run container, tests), there's nothing to open.
 */
export async function netdAllow(address: string, socket = process.env.KREWBOT_NETD_SOCKET ?? NETD_SOCKET): Promise<void> {
  if (!existsSync(socket)) return;
  const answer = await new Promise<string>((resolve, reject) => {
    let got = "";
    const timer = setTimeout(() => reject(new Error("the firewall helper didn't answer")), 5000);
    void Bun.connect({
      unix: socket,
      socket: {
        open: (s) => void s.write(`${address}\n`),
        data: (_s, d) => {
          got += d.toString();
        },
        close: () => {
          clearTimeout(timer);
          resolve(got.trim());
        },
        error: (_s, err) => {
          clearTimeout(timer);
          reject(err);
        },
      },
    }).catch((err: unknown) => {
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    });
  });
  if (answer !== "ok") throw new Error(`the firewall helper refused the address (${answer || "no answer"})`);
}
