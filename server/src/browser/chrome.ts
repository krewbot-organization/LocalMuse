import { spawn } from "node:child_process";
import { accessSync, constants, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { logger } from "../core/log.ts";
import { lowPriority, raiseToWork } from "../core/low-priority.ts";
import type { Cookie } from "../protocol/models.ts";
import { treeOf } from "../turns/process-tree.ts";
import { Cdp, endpointFrom } from "./cdp.ts";
import type { ScreenVideo } from "./screen-video.ts";
import { Tab } from "./tab.ts";
import { systemBin } from "../core/system-bin.ts";

const log = logger("browser");

/** Where a real Chrome or Chromium usually is. KREWBOT_CHROME overrides the search. */
const CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/usr/bin/google-chrome",
  "/usr/bin/google-chrome-stable",
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
];

let namespaces: boolean | undefined;

/**
 * Whether Chrome's sandbox can work here. On Linux it needs user namespaces, which Docker blocks by default
 * (there the container is the boundary, design §9); a bare Linux machine usually has them. Checked once by
 * making one; root can't use the sandbox either. Other systems: always.
 */
export function chromeSandboxWorks(
  host: { platform: string; root: boolean; probe?: () => boolean } = { platform: process.platform, root: process.getuid?.() === 0 },
): boolean {
  if (host.platform !== "linux") return true;
  if (host.root) return false;
  const works = host.probe ? host.probe() : (namespaces ??= canMakeUserNamespace());
  if (!works) log.info("Chrome runs without its own sandbox: this machine doesn't allow user namespaces (a container?)");
  return works;
}

function canMakeUserNamespace(): boolean {
  try {
    // Mapping a user too: Ubuntu 24.04's AppArmor rule lets the namespace be made but not used, and that's
    // what stops Chromium's sandbox (checked in CI against Chromium itself, test/support/chrome-sandbox-check.ts).
    return (
      Bun.spawnSync([systemBin("unshare"), "--user", "--map-root-user", "true"], { stdout: "ignore", stderr: "ignore" }).exitCode === 0
    );
  } catch {
    return false; // no unshare: assume none
  }
}

export function findChrome(env: Record<string, string | undefined> = process.env): string | undefined {
  if (env.KREWBOT_CHROME) return existsSync(env.KREWBOT_CHROME) ? env.KREWBOT_CHROME : undefined;
  return CANDIDATES.find((p) => existsSync(p));
}

/**
 * A running browser the assistant opens tabs in: KrewBot's own Chrome (launched here), or later the
 * user's own Chrome (attached to). Everything goes over one raw CDP connection.
 */
export interface Engine {
  readonly cdp: Cdp;
  /** The browser's process, to bring its window up on a Mac. */
  readonly pid?: number;
  /** The user's own browser: never hidden or quit, and it has their logins (no cookie import). */
  readonly shared?: boolean;
  /** Kept connected while idle: a new connection would mean another Allow prompt. */
  readonly keepAlive?: boolean;
  /** A new tab for the assistant, set up (port guard, frames) and attached; url: the page it's for. */
  newTab(guard: () => number[], url?: string): Promise<Tab>;
  /** Cookies into the browser's profile (the Mac app's cookie import). */
  setCookies(cookies: Cookie[]): Promise<void>;
  /** Stops it (our own Chrome) or lets it go (the user's). */
  close(): Promise<void>;
  /** It went away under us (closed, crashed). */
  onClose(fn: () => void): void;
  /** Its screen as video, when it runs elsewhere (the browser machine): used instead of this machine's. */
  readonly screenVideo?: ScreenVideo;
}

export interface ChromeOptions {
  /** Path of the Chrome binary. */
  exe: string;
  viewport: { width: number; height: number };
  /** The hosted virtual screen has no user-accessible authenticator. */
  hosted?: boolean;
  /** Chrome's own sandbox (default on). */
  sandbox?: boolean;
  /** The DevTools port (default: one Chrome picks). The server picks it so the agent's sandbox can close it. */
  port?: number;
  /**
   * Driven over a pipe instead of a port (default on Linux; security audit 2026-12-03, #10): nothing else on the
   * machine can reach it. There's no sandbox for the agent there (a container), so a port would be the agent's
   * too. A Mac's Chrome starts through `open`, which can't hand it a pipe: it keeps its port, which the agent's
   * sandbox closes.
   */
  pipe?: boolean;
  /** The memory cgroup Chrome runs in (its `cgroup.procs`); default: browserCgroup(). */
  cgroup?: string;
}

/**
 * The browser's memory cap on a hosted machine (made by the container's browser-cgroup.sh, as root, before the server
 * starts): Chrome and every process it starts run in this v1 memory cgroup, limited to the machine's memory less what
 * the server, engines and storage need. Over it, the kernel reclaims and kills inside Chrome only (its renderers
 * first), so a page-heavy session can't thrash the whole machine (a 2 GB hosted assistant, 2026-12-04 and 2026-12-20).
 */
export const BROWSER_CGROUP = "/sys/fs/cgroup/memory/krewbot-browser/cgroup.procs";

/** The browser's memory cgroup where this server can join it; undefined elsewhere (a Mac, self-hosted Docker). */
export function browserCgroup(path = BROWSER_CGROUP): string | undefined {
  try {
    accessSync(path, constants.W_OK);
    return path;
  } catch {
    return undefined;
  }
}

/** A port on 127.0.0.1 that's free right now. */
export function freeLoopbackPort(): number {
  const s = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const port = s.port!;
  s.stop(true);
  return port;
}

/** Whether a port on 127.0.0.1 is free right now. */
export function loopbackPortFree(port: number): boolean {
  try {
    Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() }).stop(true);
    return true;
  } catch {
    return false;
  }
}

/**
 * Chrome's DevTools port (security review 2026-11-25): the agent's sandbox profiles deny connecting to it (and
 * binding it), since whoever reaches it drives the browser with no card. A few are reserved when the server
 * starts, all closed from the first turn, and each launch takes the first one free right now: one taken
 * meanwhile (the last Chrome still holding it, another app) doesn't stop Chrome, and the port it gets was
 * already closed in every running engine's profile. Only if all are taken is a new one picked (closed from the
 * next turn). `leftover` is the port a Chrome from an earlier run may still listen on: closed too.
 */
export function debugPorts(closed: number[], leftover?: number, reserve = 3): () => number {
  if (leftover) closed.push(leftover);
  const ports: number[] = [];
  for (let i = 0; i < reserve; i++) {
    let port = freeLoopbackPort();
    while (ports.includes(port) || port === leftover) port = freeLoopbackPort();
    ports.push(port);
    closed.push(port);
  }
  return () => {
    const free = ports.find(loopbackPortFree);
    if (free !== undefined) return free;
    const port = freeLoopbackPort();
    ports.push(port);
    closed.push(port);
    return port;
  };
}

/** The port in a profile's DevToolsActivePort, if a Chrome left one. */
export function leftoverDebugPort(profileDir: string): number | undefined {
  try {
    const port = Number(readFileSync(join(profileDir, "DevToolsActivePort"), "utf8").split("\n")[0]);
    return Number.isInteger(port) && port > 0 ? port : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Never headless: headless Chrome says "HeadlessChrome" in its user agent and has a 0x0 window, and bot
 * checks catch it. A Mac or Windows always has a screen; Linux needs one (a desktop, or on a server the
 * container's virtual screen, Xvfb), and without it the browser refuses to start rather than go headless.
 */
export function noScreen(env: Record<string, string | undefined> = process.env, platform = process.platform): string | undefined {
  if (platform === "darwin" || platform === "win32" || env.DISPLAY || env.WAYLAND_DISPLAY) return undefined;
  return "The browser needs a screen and this machine has none (DISPLAY isn't set). Run KrewBot in its container, which starts a virtual screen, or start one yourself (e.g. `Xvfb :99 &` and DISPLAY=:99).";
}

/** Only the dedicated Mac app launched through Launch Services. */
function macApp(exe: string, pipe: boolean, platform: NodeJS.Platform) {
  return !pipe && platform === "darwin" ? exe.match(/^(.*?\.app)\/Contents\/MacOS\//)?.[1] : undefined;
}

/** Chrome's command line (launchChrome). */
export function chromeArgs(profileDir: string, o: ChromeOptions, pipe: boolean, platform: NodeJS.Platform = process.platform): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    ...(pipe ? ["--remote-debugging-pipe"] : [`--remote-debugging-port=${o.port ?? 0}`, "--remote-debugging-address=127.0.0.1"]),
    // Keep cached responses on the encrypted volume, with a smaller budget on hosted assistants.
    ...(o.hosted ? ["--disk-cache-size=33554432"] : []),
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-features=Translate",
    // A hidden or covered window keeps rendering and running timers at full speed.
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    `--window-size=${o.viewport.width},${o.viewport.height}`,
    // Remote debugging sets navigator.webdriver, the first thing bot checks read (PerimeterX and
    // DataDome showed their captchas for it, measured on a Mac with Chrome 158): on every platform.
    // Hosted pages should offer their non-passkey sign-in. Direct requests still need the guard in Tab.setUpFrame.
    "--disable-blink-features=AutomationControlled" + (o.hosted ? ",WebAuth" : ""),
    // On Linux (a server's virtual screen, no GPU), without SwiftShader there's no WebGL at all, which
    // gives the browser away too. A Mac has a real GPU.
    ...(platform === "linux" ? ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"] : []),
    // On Linux SwiftShader is the CPU, and compositing every frame through it cost more than the page itself: on a
    // performance-2x Machine (2026-12-05) pch.com idle took 30 CPU-seconds a minute, 24 of them the GPU process;
    // with compositing in software, 8 (WebGL still on SwiftShader). A Mac composites on its real GPU.
    ...(platform === "linux" ? ["--disable-gpu-compositing"] : []),
    // Cookie values under Chromium's fixed "basic" key, never a keyring's (a container has none, and a desktop's
    // would differ): the logins pack moves between the assistant and its browser machine, which must both read them.
    ...(platform === "linux" ? ["--password-store=basic"] : []),
    // Where the sandbox can't work (chromeSandboxWorks), the server turns it off.
    ...(platform === "linux" && o.sandbox === false ? ["--no-sandbox"] : []),
    // A startup URL creates a foreground window before we can control it, even with open -g -j.
    macApp(o.exe, pipe, platform) ? "--no-startup-window" : "about:blank",
  ];
}

/**
 * Starts a real Chrome on the dedicated KrewBot profile and connects to it over CDP (design §14).
 *
 * The profile is never the user's default one, so Chrome allows remote debugging without the
 * chrome://inspect switch and its Allow prompt. On Linux it's driven over a pipe (no port at all); elsewhere the
 * port is bound to 127.0.0.1 only, and it's the server's pick (freeLoopbackPort) when given, so the agent's
 * sandbox can close it.
 *
 * On a Mac it runs with a real window, started hidden so it never takes focus: headless Chrome says
 * "HeadlessChrome" in its user agent and has a 0x0 window, and bot checks (Skyscanner's, Cloudflare's)
 * catch it. reveal() brings the window up when the user is needed.
 */
export async function launchChrome(profileDir: string, o: ChromeOptions): Promise<Engine> {
  // A stale file from an earlier run would point at a dead port.
  rmSync(join(profileDir, "DevToolsActivePort"), { force: true });
  // Always a real window: a Mac, or a server with a virtual screen (Xvfb sets DISPLAY).
  const why = noScreen();
  if (why) throw new Error(why);
  const pipe = o.pipe ?? process.platform === "linux";
  const args = chromeArgs(profileDir, o, pipe);
  const app = macApp(o.exe, pipe, process.platform);
  // Work below the server, with every process Chrome starts (renderers, GPU, zygote).
  // In the browser's memory cgroup where there is one (BROWSER_CGROUP), joined before Chrome starts anything.
  const [exe, ...argv] = lowPriority([o.exe, ...args], process.platform, undefined, o.cgroup ?? browserCgroup());
  // The pipe: Chrome reads commands on its fd 3 and writes on its fd 4.
  const child = pipe ? spawn(exe!, argv, { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] }) : undefined;
  const proc = child
    ? undefined
    : app
      ? Bun.spawn([systemBin("open"), "-n", "-g", "-j", "-a", app, "--args", ...args], { stdout: "ignore", stderr: "ignore" })
      : Bun.spawn([exe!, ...argv], { stdout: "ignore", stderr: "ignore" });
  let exited = false;
  // Through `open`, Chrome isn't our child: its pid comes from Chrome once connected.
  if (child) child.on("exit", () => (exited = true));
  else if (!app) void proc!.exited.then(() => (exited = true));
  let pid = app ? undefined : (child?.pid ?? proc!.pid);
  // A frozen Chrome ignores SIGTERM, and on a 2 GB hosted machine its processes kept 1.3 GB (2026-12-04): 3 s
  // later it's SIGKILLed with every process it started (renderers, GPU, zygote), read before they lose their parent.
  let killing: Promise<void> | undefined;
  const kill = () =>
    (killing ??= (async () => {
      if (exited || !pid) return;
      const tree = treeOf([pid]);
      try {
        process.kill(pid);
      } catch {
        exited = true;
      }
      await Promise.race([gone(pid), Bun.sleep(3000)]);
      for (const p of tree) {
        try {
          process.kill(p, "SIGKILL");
        } catch {
          // already gone
        }
      }
    })());
  try {
    // Chrome writes DevToolsActivePort only for a port it picked (--remote-debugging-port=0; checked on Chromium
    // 156, 2026-11-26): on the server's pick it's asked on that port, and the file is written here, so the next
    // run's leftoverDebugPort still finds a Chrome left behind.
    let cdp: Cdp;
    if (child) {
      cdp = Cdp.overPipe(child.stdio[3] as Writable, child.stdio[4] as Readable);
      // Answered once Chrome is up; the pipe closes if it exits first.
      await cdp.send("Browser.getVersion").catch((err: Error) => {
        throw exited ? new Error("Chrome exited before it was ready") : err;
      });
    } else {
      const endpoint = o.port
        ? await waitForPort(o.port, () => exited)
        : await waitForEndpoint(join(profileDir, "DevToolsActivePort"), () => exited);
      if (o.port) writeFileSync(join(profileDir, "DevToolsActivePort"), `${o.port}\n${new URL(endpoint).pathname}\n`);
      cdp = await Cdp.connect(endpoint, 15_000);
    }
    pid ??= await browserPid(cdp);
    // Chrome puts its browser process and zygotes back at the server's oom_score_adj (and its renderers at 300): up
    // again, so out of memory the kernel still kills the browser before the server.
    if (!app && pid) raiseToWork(treeOf([pid]));
    // A page's popup or target=_blank tab unhides and activates Chrome (macOS 27, Chrome 158): hidden again,
    // unless the window is up for the user.
    if (app)
      cdp.on("Target.attachedToTarget", (p: { targetInfo: { type: string; openerId?: string } }) => {
        if (p.targetInfo.type === "page" && p.targetInfo.openerId && !shown.has(pid!)) void conceal(pid);
      });
    log.info("chrome started", { exe: o.exe });
    const closeHandlers = new Set<() => void>();
    cdp.onClose(() => {
      void kill();
      for (const fn of closeHandlers) fn();
    });
    return {
      cdp,
      pid,
      async newTab(guard) {
        const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
          ...(app ? { newWindow: true, background: true, width: o.viewport.width, height: o.viewport.height + 90 } : {}),
        });
        const tab = await Tab.attach(cdp, targetId, guard, { hosted: o.hosted });
        if (app) {
          // Resizing a native window can activate Chrome. Size the page instead, as in user-chrome.ts.
          await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
          await tab.send("Emulation.setDeviceMetricsOverride", { ...o.viewport, deviceScaleFactor: 0, mobile: false });
          if (!shown.has(pid!)) await conceal(pid);
        } else {
          await tab.fitWindow(o.viewport).catch((err) => log.debug("couldn't size the window", { error: String(err) }));
        }
        return tab;
      },
      setCookies: (cookies) => setCookies(cdp, cookies),
      async close() {
        await cdp.send("Browser.close").catch(() => {});
        // Started here on its pipe (Linux): it gets a few seconds to write its cookies and local storage and quit by
        // itself (killed at once, the last ones were lost: the logins that move to a browser machine, 2026-12-06).
        if (child) for (let i = 0; i < 50 && !exited; i++) await Bun.sleep(100);
        cdp.close();
        await kill();
      },
      onClose: (fn) => void closeHandlers.add(fn),
    };
  } catch (err) {
    void kill();
    throw err;
  }
}

/** Cookies in Playwright's shape (what the Mac app sends) into the browser's default profile. */
export async function setCookies(cdp: Cdp, cookies: Cookie[], browserContextId?: string): Promise<void> {
  const params = cookies.map((c) => ({
    name: c.name,
    value: c.value,
    domain: c.domain,
    path: c.path,
    secure: c.secure,
    httpOnly: c.httpOnly,
    sameSite: c.sameSite,
    ...(c.expires > 0 ? { expires: c.expires } : {}),
  }));
  await cdp.send("Storage.setCookies", { cookies: params, ...(browserContextId ? { browserContextId } : {}) });
}

async function browserPid(cdp: Cdp): Promise<number | undefined> {
  try {
    const r = await cdp.send<{ processInfo: { type: string; id: number }[] }>("SystemInfo.getProcessInfo");
    return r.processInfo.find((p) => p.type === "browser")?.id;
  } catch {
    return undefined;
  }
}

/** Resolves once the process has exited. */
async function gone(pid: number | undefined): Promise<void> {
  if (!pid) return;
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    await Bun.sleep(100);
  }
}

/**
 * How long Chrome may take to listen. A first start with nothing cached took 14 s on a cloud Machine (shared CPU,
 * read cold from disk): 15 s failed a move's browser check there.
 */
export const CHROME_START_MS = 60_000;

/** Chrome writes its port to DevToolsActivePort in the profile once it listens. */
export async function waitForEndpoint(file: string, exited: () => boolean, timeoutMs = CHROME_START_MS): Promise<string> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await Bun.sleep(100)) {
    if (exited()) throw new Error("Chrome exited before it was ready");
    const endpoint = existsSync(file) ? endpointFrom(file) : undefined;
    if (endpoint) return endpoint;
  }
  throw new Error(`Chrome didn't start within ${Math.round(timeoutMs / 1000)} seconds`);
}

/** A Chrome on a known port: its browser endpoint, once it answers on 127.0.0.1. */
export async function waitForPort(port: number, exited: () => boolean, timeoutMs = CHROME_START_MS): Promise<string> {
  for (const end = Date.now() + timeoutMs; Date.now() < end; await Bun.sleep(100)) {
    if (exited()) throw new Error("Chrome exited before it was ready");
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2000) })
      .then((r) => (r.ok ? (r.json() as Promise<{ webSocketDebuggerUrl?: string }>) : undefined))
      .catch(() => undefined);
    const url = r?.webSocketDebuggerUrl;
    // Only this port's own browser endpoint (not a page's, nor another host's).
    if (url && new URL(url).port === String(port) && new URL(url).pathname.startsWith("/devtools/browser/"))
      return `ws://127.0.0.1:${port}${new URL(url).pathname}`;
  }
  throw new Error(`Chrome didn't start within ${Math.round(timeoutMs / 1000)} seconds`);
}

/**
 * Brings this tab's Chrome window to the front for the user: the tab first, then the app (unhidden
 * and activated by pid, which needs no Accessibility permission).
 */
/** Chrome windows brought up for the user (reveal), which a new tab doesn't hide again. */
const shown = new Set<number>();

export async function reveal(tab: Tab, pid: number | undefined): Promise<void> {
  if (pid) shown.add(pid);
  await tab.bringToFront();
  await tab.restoreWindow();
  await appKit(pid, "a.unhide; a.activateWithOptions(1);");
}

/** Hides the Chrome window again once the user is done with it. */
export async function conceal(pid: number | undefined): Promise<void> {
  if (pid) shown.delete(pid);
  await appKit(pid, "a.hide;");
}

async function appKit(pid: number | undefined, js: string): Promise<void> {
  if (!pid || process.platform !== "darwin") return;
  const script = `ObjC.import("AppKit"); const a = $.NSRunningApplication.runningApplicationWithProcessIdentifier(${pid}); if (a.processIdentifier > 0) { ${js} }`;
  const p = Bun.spawn([systemBin("osascript"), "-l", "JavaScript", "-e", script], { stdout: "ignore", stderr: "pipe" });
  if ((await p.exited) !== 0)
    log.warn("couldn't move the Chrome window", { error: (await new Response(p.stderr).text()).trim().slice(0, 200) });
}
