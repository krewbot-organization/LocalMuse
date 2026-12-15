// The user's own Chrome as the assistant's browser (design §14, decisions of 2026-11-09): connect to
// the Chrome they already use, through Chrome's own "remote debugging" switch, and work in windows of
// our own inside their profile. Their logins, history and bot-check clearance are always current, which
// is why browser-harness "just works" on sites that block a fresh browser.
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { connect } from "node:net";
import { join } from "node:path";
import { logger } from "../core/log.ts";
import { Cdp } from "./cdp.ts";
import type { Engine } from "./chrome.ts";
import { CHROME_DATA } from "./profile-import.ts";
import { Tab } from "./tab.ts";
import { systemBin } from "../core/system-bin.ts";

const log = logger("browser");

/** Why the user's Chrome can't be used right now; each becomes a card that says what to do. */
export type ChromeAccessProblem = "not-installed" | "blocked-by-macos" | "debugging-off" | "not-allowed" | "profile-closed";

export class ChromeAccessError extends Error {
  constructor(
    readonly problem: ChromeAccessProblem,
    message: string,
  ) {
    super(message);
  }
}

export const CHROME_APP = "/Applications/Google Chrome.app";

export interface UserChromeOptions {
  /** Chrome's data folder (~/Library/Application Support/Google/Chrome). */
  chromeData: string;
  /**
   * The profile folder to work in (e.g. "Profile 10"), chosen again for each new tab from the page it's
   * for (the one signed in to that site); absent: the one Chrome opened with.
   */
  profile?: string | ((url?: string) => string | undefined);
  /** Opens a window for a profile that isn't open in Chrome (default: only for the user's real Chrome). */
  openProfile?: (dir: string) => Promise<void>;
  /** Chrome is showing its "Allow remote debugging?" prompt and we couldn't click it: the user should look. */
  onAwaitingAllow?: () => void;
  /** Clicks Allow on the real Chrome's prompt (default: System Events); never used for another data folder. */
  approveAllow?: () => Promise<AllowResult>;
  /** How long to wait for the user to click Allow. */
  allowTimeoutMs?: number;
  appPath?: string;
  /** When macOS blocks the server from Chrome's folder: read DevToolsActivePort through the Mac app. */
  readPortFile?: PortFileReader;
  /** The page size (absent: the window's own, which Chrome copies from the user's last window). */
  viewport?: { width: number; height: number };
}

/** Whether something listens on this local port. */
function listening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = connect({ host: "127.0.0.1", port });
    s.setTimeout(1000);
    s.once("connect", () => {
      s.destroy();
      resolve(true);
    });
    s.once("error", () => resolve(false));
    s.once("timeout", () => {
      s.destroy();
      resolve(false);
    });
  });
}

/**
 * The endpoint Chrome advertises, when it is actually listening there (the file outlives Chrome).
 * "blocked": the file is there but can't be read. macOS guards other apps' data folders until
 * KrewBot has Full Disk Access, and with chrome://inspect's switch Chrome serves no /json/version,
 * so this file is the only way to find the connection.
 */
async function liveEndpoint(chromeData: string, viaApp?: PortFileReader): Promise<string | "blocked" | undefined> {
  const file = join(chromeData, "DevToolsActivePort");
  let text: string;
  try {
    // A real read: macOS privacy checks happen when the file is opened, which access() doesn't do.
    text = readFileSync(file, "utf8");
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code !== "EPERM" && code !== "EACCES") return undefined;
    // macOS lets the Mac app read it even when the server it starts can't: ask the app.
    const fromApp = viaApp ? await viaApp().catch(() => "blocked" as const) : "blocked";
    if (fromApp === undefined) return undefined;
    // Still unreadable: the switch's own port, without the browser's id (no Full Disk Access needed).
    if (fromApp === "blocked") return (await idlessEndpoint(chromeData)) ?? "blocked";
    text = fromApp;
  }
  const endpoint = parsePortFile(text);
  if (!endpoint) return undefined;
  return (await listening(Number(new URL(endpoint).port))) ? endpoint : undefined;
}

/** The port Chrome's remote debugging switch (chrome://inspect) listens on. */
export const SWITCH_PORT = 9222;

/**
 * The user's real Chrome with its switch on also answers on its browser endpoint without the id that
 * DevToolsActivePort holds (decisions of 2026-11-14, verified on Chrome 157), so reading Chrome's folder,
 * and the Full Disk Access it takes, isn't needed. Only for the real Chrome folder: anything else on
 * that port isn't the user's Chrome.
 */
async function idlessEndpoint(chromeData: string): Promise<string | undefined> {
  if (real(chromeData) !== real(CHROME_DATA) || !chromeRunning()) return undefined;
  return (await listening(SWITCH_PORT)) ? `ws://127.0.0.1:${SWITCH_PORT}/devtools/browser` : undefined;
}

/** Whether the user's Chrome can be connected to now: running with its remote debugging switch on. */
export async function debuggingOn(chromeData: string, viaApp?: PortFileReader): Promise<boolean> {
  const endpoint = await liveEndpoint(chromeData, viaApp);
  return endpoint !== undefined && endpoint !== "blocked";
}

/** DevToolsActivePort's contents ("9222\n/devtools/browser/<id>") as a WebSocket URL. */
export function parsePortFile(text: string): string | undefined {
  const [port, path] = text.trim().split("\n");
  if (!Number(port) || !path?.startsWith("/devtools/")) return undefined;
  return `ws://127.0.0.1:${Number(port)}${path.trim()}`;
}

/** Reads DevToolsActivePort some other way (the Mac app): its text, undefined when missing, or "blocked". */
export type PortFileReader = () => Promise<string | "blocked" | undefined>;

export type AllowResult = "clicked" | "not-found" | "accessibility-required" | "error";

// Both run in a fresh osascript (JavaScript for Automation) each time. A long-running app's own answer to
// "may I use Accessibility?" (AXIsProcessTrusted) goes stale: it can say no for the rest of its life after
// the user turns it on. A new process asks macOS afresh, and as KrewBot's child it carries KrewBot's
// permission. They use the Accessibility API directly, not System Events, so macOS asks nothing else.

/** Whether KrewBot may use Accessibility (to click Chrome's Allow), asked afresh. */
const AX_TRUSTED = `ObjC.import("ApplicationServices"); $.AXIsProcessTrusted() ? "yes" : "no"`;

/** Presses Allow on Chrome's "Allow remote debugging?" prompt, without bringing Chrome forward. */
const CLICK_ALLOW = String.raw`ObjC.import("AppKit");
ObjC.import("ApplicationServices");
function run() {
  if (!$.AXIsProcessTrusted()) return "accessibility-required";
  const attr = (el, name) => {
    const r = Ref();
    return $.AXUIElementCopyAttributeValue(el, $(name), r) === 0 ? ObjC.castRefToObject(r[0]) : undefined;
  };
  const str = (el, name) => {
    const v = attr(el, name);
    try { return v === undefined ? "" : String(ObjC.unwrap(v) ?? ""); } catch (e) { return ""; }
  };
  const kids = (el, name) => {
    const v = attr(el, name);
    const out = [];
    if (v !== undefined && v.count !== undefined) for (let i = 0; i < v.count; i++) out.push(v.objectAtIndex(i));
    return out;
  };
  // The prompt's text and its Allow button, anywhere under el.
  const scan = (el, depth, found) => {
    const role = str(el, "AXRole");
    const text = [str(el, "AXTitle"), str(el, "AXValue"), str(el, "AXDescription")].join(" ");
    if (text.includes("remote debugging")) found.prompt = true;
    if (role === "AXButton" && /^Allow$/.test(str(el, "AXTitle") || str(el, "AXDescription"))) found.allow = el;
    if (depth < 10) for (const c of kids(el, "AXChildren")) scan(c, depth + 1, found);
    return found;
  };
  const apps = $.NSRunningApplication.runningApplicationsWithBundleIdentifier("com.google.Chrome");
  for (let i = 0; i < apps.count; i++) {
    const root = $.AXUIElementCreateApplication(apps.objectAtIndex(i).processIdentifier);
    for (const w of kids(root, "AXWindows")) {
      const found = scan(w, 0, {});
      if (found.prompt && found.allow) return $.AXUIElementPerformAction(found.allow, $("AXPress")) === 0 ? "clicked" : "error";
    }
  }
  return "not-found";
}`;

async function jxa(script: string, timeoutMs: number): Promise<{ out: string; err: string; code: number }> {
  const p = Bun.spawn([systemBin("osascript"), "-l", "JavaScript", "-"], { stdin: new Blob([script]), stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  clearTimeout(timer);
  return { out: out.trim(), err: err.trim(), code };
}

/** Whether KrewBot may click Chrome's Allow (macOS Accessibility), asked in a fresh process. */
export async function accessibilityTrusted(): Promise<boolean> {
  if (process.platform !== "darwin") return false;
  const r = await jxa(AX_TRUSTED, 5000);
  if (r.code !== 0) log.warn("couldn't ask macOS about Accessibility", { error: r.err.slice(0, 200) });
  return r.code === 0 && r.out === "yes";
}

export async function clickAllow(): Promise<AllowResult> {
  const r = await jxa(CLICK_ALLOW, 10_000);
  if (r.code !== 0) {
    log.warn("clicking Chrome's Allow failed", { error: r.err.slice(0, 200) });
    return "error";
  }
  return r.out === "clicked" || r.out === "not-found" || r.out === "accessibility-required" ? r.out : "error";
}

function chromeRunning(): boolean {
  return Bun.spawnSync([systemBin("pgrep"), "-x", "Google Chrome"]).exitCode === 0;
}

/**
 * Connects to the user's running Chrome (starting it the normal way if it isn't running). Chrome asks
 * the user to Allow each new connection, so the returned engine is kept for the whole session.
 */
export async function connectUserChrome(o: UserChromeOptions): Promise<Engine> {
  const app = o.appPath ?? CHROME_APP;
  if (!existsSync(app)) throw new ChromeAccessError("not-installed", "Google Chrome isn't installed on this Mac.");
  let endpoint = await liveEndpoint(o.chromeData, o.readPortFile);
  // Only the real Chrome data folder belongs to the Chrome app that `open` starts.
  if (!endpoint && o.chromeData === CHROME_DATA && !chromeRunning()) {
    // Started like the user would: their windows and startup pages, nothing special.
    log.info("starting the user's Chrome");
    Bun.spawnSync([systemBin("open"), "-g", "-a", app]);
    for (let i = 0; i < 60 && !endpoint; i++) {
      await Bun.sleep(250);
      endpoint = await liveEndpoint(o.chromeData, o.readPortFile);
    }
  }
  if (endpoint === "blocked") {
    log.warn("can't read Chrome's DevToolsActivePort: macOS blocks it without Full Disk Access", { chromeData: o.chromeData });
    throw new ChromeAccessError(
      "blocked-by-macos",
      "macOS won't let KrewBot read Chrome's folder, where Chrome says how to connect to it. Turn on Full Disk Access for KrewBot in System Settings.",
    );
  }
  if (!endpoint) {
    log.info("Chrome's remote debugging is off", { chromeData: o.chromeData });
    throw new ChromeAccessError(
      "debugging-off",
      "Chrome's remote debugging is off, so KrewBot can't use your Chrome. Turn it on at chrome://inspect/#remote-debugging.",
    );
  }
  // Chrome asks "Allow remote debugging?" for each new connection. Like browser-harness's mac-approve,
  // click Allow ourselves; only when macOS won't let us (no Accessibility) does the user get asked.
  // Only on the user's real Chrome: a test's Chrome has no prompt, and must never press one on the real one.
  const approve = o.chromeData === CHROME_DATA && process.platform === "darwin" ? (o.approveAllow ?? clickAllow) : undefined;
  let connecting = true;
  const approving = (async () => {
    if (!approve) {
      await Bun.sleep(1500);
      if (connecting) o.onAwaitingAllow?.();
      return;
    }
    while (connecting) {
      await Bun.sleep(300);
      if (!connecting) return;
      const r = await approve().catch(() => "error" as const);
      if (r === "clicked") return log.info("clicked Allow in Chrome's remote-debugging prompt");
      if (r === "accessibility-required" || r === "error") {
        log.warn("can't click Chrome's Allow; asking the user", { reason: r });
        if (connecting) o.onAwaitingAllow?.();
        return;
      }
    }
  })();
  let cdp: Cdp;
  try {
    cdp = await Cdp.connect(endpoint, o.allowTimeoutMs ?? 120_000);
  } catch (err) {
    throw new ChromeAccessError(
      "not-allowed",
      (err as Error).message === "timeout"
        ? "Chrome's \"Allow remote debugging?\" prompt wasn't answered."
        : "Chrome didn't allow KrewBot to connect.",
    );
  } finally {
    connecting = false;
    void approving;
  }
  const profileFor = (url?: string) => (typeof o.profile === "function" ? o.profile(url) : o.profile);
  const openProfile =
    o.openProfile ??
    (real(o.chromeData) === real(CHROME_DATA)
      ? async (dir: string) => {
          // Handed to the running Chrome, which opens a window in that profile (and exits at once).
          const p = Bun.spawn([join(app, "Contents", "MacOS", "Google Chrome"), `--profile-directory=${dir}`], {
            stdout: "ignore",
            stderr: "ignore",
          });
          await p.exited;
        }
      : undefined);
  // Where a profile's tabs are made. Chrome lets CDP name only the profile it started in (and contexts made
  // over CDP): a tab for another profile is opened from a page of ours already in it (the "anchor": a
  // blank, minimized window), with window.open. The anchor is the window Chrome opens when told to open
  // the profile, the one moment a window shows; kept for the session, closed when KrewBot lets go.
  type Place = { context: string | undefined } | { anchor: string; session: string };
  const places = new Map<string, Promise<Place>>();
  const pageIds = async () =>
    (await cdp.send<{ targetInfos: { type: string; targetId: string }[] }>("Target.getTargets")).targetInfos
      .filter((t) => t.type === "page")
      .map((t) => t.targetId);
  const profilePathOf = async (session: string) => {
    for (let i = 0; i < 30; i++) {
      const r = await cdp
        .send<{ result: { value?: string } }>(
          "Runtime.evaluate",
          { expression: "location.href === 'chrome://version/' ? document.body?.innerText ?? '' : ''", returnByValue: true },
          session,
        )
        .catch(() => undefined);
      const path = /Profile Path[ \t]+(\/[^\n]+)/.exec(String(r?.result.value ?? ""))?.[1]?.trim();
      if (path) return path;
      await Bun.sleep(100);
    }
    return undefined;
  };
  const makeAnchor = async (profile: string, notAddressable: Error): Promise<Place> => {
    if (!openProfile) throw notAddressable;
    log.info("opening a window in another Chrome profile", { profile });
    const before = new Set(await pageIds());
    await openProfile(profile);
    const checked = new Set<string>();
    for (let i = 0; i < 40; i++) {
      await Bun.sleep(250);
      for (const targetId of (await pageIds()).filter((t) => !before.has(t) && !checked.has(t))) {
        checked.add(targetId);
        const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
        await cdp.send("Page.navigate", { url: "chrome://version" }, sessionId).catch(() => {});
        const path = await profilePathOf(sessionId);
        if (!path || real(path) !== real(join(o.chromeData, profile))) {
          // Not the window we asked for (the user opened a tab meanwhile): leave it as it was.
          await cdp.send("Page.navigate", { url: "chrome://newtab" }, sessionId).catch(() => {});
          await cdp.send("Target.detachFromTarget", { sessionId }).catch(() => {});
          continue;
        }
        await cdp.send("Page.navigate", { url: "about:blank" }, sessionId).catch(() => {});
        const { windowId } = await cdp.send<{ windowId: number }>("Browser.getWindowForTarget", { targetId });
        await cdp.send("Browser.setWindowBounds", { windowId, bounds: { windowState: "minimized" } }).catch(() => {});
        return { anchor: targetId, session: sessionId };
      }
    }
    throw notAddressable;
  };
  // No profile chosen: the one Chrome was in when KrewBot connected, kept even after another is opened
  // (Chrome would otherwise put the tab in whichever profile was used last).
  const defaultContext = currentDefaultContext(cdp).catch(() => undefined);
  const placeFor = (profile: string | undefined): Promise<Place> => {
    if (!profile) return defaultContext.then((context) => ({ context }));
    let found = places.get(profile);
    if (!found) {
      found = contextOf(cdp, o.chromeData, profile).then(
        (context): Place => ({ context }),
        (err: Error) => (err instanceof ChromeAccessError ? makeAnchor(profile, err) : Promise.reject(err)),
      );
      places.set(profile, found);
      found.catch(() => places.delete(profile));
    }
    return found;
  };
  /** A new page of ours in the anchor's profile, in a window of its own. */
  const openFromAnchor = async (place: { anchor: string; session: string }) => {
    const known = new Set(await pageIds());
    const size = o.viewport ? `,width=${o.viewport.width},height=${o.viewport.height + 90}` : "";
    await cdp.send(
      "Runtime.evaluate",
      { expression: `void window.open("about:blank", "_blank", "popup${size}")`, userGesture: true },
      place.session,
    );
    for (let i = 0; i < 40; i++) {
      const { targetInfos } = await cdp.send<{ targetInfos: { type: string; targetId: string; openerId?: string }[] }>("Target.getTargets");
      const made = targetInfos.find((t) => t.type === "page" && t.openerId === place.anchor && !known.has(t.targetId));
      if (made) return made.targetId;
      await Bun.sleep(100);
    }
    throw new Error("Chrome didn't open a window in that profile.");
  };
  await placeFor(profileFor()).catch((err) => {
    cdp.close();
    throw err;
  });
  const pid = await cdp
    .send<{ processInfo: { type: string; id: number }[] }>("SystemInfo.getProcessInfo")
    .then((r) => r.processInfo.find((p) => p.type === "browser")?.id)
    .catch(() => undefined);
  log.info("connected to the user's Chrome", { profile: profileFor() ?? "(default)" });
  const closeHandlers = new Set<() => void>();
  cdp.onClose(() => closeHandlers.forEach((fn) => fn()));
  return {
    cdp,
    pid,
    shared: true,
    keepAlive: true,
    async newTab(guard, url) {
      // Out of sight: a window of its own, created minimized (it never flashes on screen), so the user
      // sees the page only in KrewBot's live view and their own windows and tabs are never touched.
      // Focus emulation keeps it rendering like a visible tab: Chrome stops painting minimized
      // windows, which would freeze the live view and make sites see a hidden page. A bot check
      // brings the window up (reveal) and it's minimized again once solved.
      const profile = profileFor(url);
      let place = await placeFor(profile);
      let fromAnchor: string | undefined;
      if ("anchor" in place) {
        fromAnchor = await openFromAnchor(place).catch(async () => {
          // Its window was closed: open the profile again.
          places.delete(profile!);
          place = await placeFor(profile);
          return "anchor" in place ? openFromAnchor(place) : undefined;
        });
      }
      const create = (minimized: boolean) =>
        cdp.send<{ targetId: string }>("Target.createTarget", {
          url: "about:blank",
          newWindow: true,
          background: true,
          // Roughly the page size plus Chrome's tab strip and toolbar; the page area is then set exactly.
          ...(o.viewport ? { width: o.viewport.width, height: o.viewport.height + 90 } : {}),
          ...(minimized ? { windowState: "minimized" } : {}),
          ...("context" in place && place.context ? { browserContextId: place.context } : {}),
        });
      // Chrome before windowState: create it, then minimize it.
      const minimizedAtCreate = fromAnchor
        ? undefined
        : await create(true).then(
            (r) => r,
            () => undefined,
          );
      const targetId = fromAnchor ?? (minimizedAtCreate ?? (await create(false))).targetId;
      // The user's own Chrome: its pages keep their motion (REDUCE_MOTION is for KrewBot's Chrome on a server).
      const tab = await Tab.attach(cdp, targetId, guard, { reduceMotion: false });
      if (!minimizedAtCreate) await tab.minimizeWindow();
      // Opened from the anchor: sites shouldn't see a page that opened them.
      if (fromAnchor) await tab.send("Runtime.evaluate", { expression: "window.opener = null" }).catch(() => {});
      await tab.send("Emulation.setFocusEmulationEnabled", { enabled: true }).catch(() => {});
      // A minimized window can't be resized, and Chrome copies the size of the user's last window
      // (a wide external display): pin the page area to the MacBook shape the live view expects.
      if (o.viewport)
        await tab
          .send("Emulation.setDeviceMetricsOverride", {
            width: o.viewport.width,
            height: o.viewport.height,
            deviceScaleFactor: 0,
            mobile: false,
          })
          .catch(() => {});
      return tab;
    },
    async setCookies() {
      throw new Error("The assistant uses your own Chrome, which already has your logins: there's nothing to import.");
    },
    async close() {
      // Our anchor windows, then the connection: Chrome is the user's.
      for (const found of places.values()) {
        const place = await found.catch(() => undefined);
        if (place && "anchor" in place) await cdp.send("Target.closeTarget", { targetId: place.anchor }).catch(() => {});
      }
      cdp.close();
    },
    onClose: (fn) => void closeHandlers.add(fn),
  };
}

/**
 * The CDP browser context of an open Chrome profile. Each profile open in Chrome is a context, but
 * Target.getBrowserContexts lists only the ones made over CDP: the profiles' are found from their pages.
 * chrome://version in a background tab of each names its folder.
 */
export async function contextOf(cdp: Cdp, chromeData: string, profile: string): Promise<string> {
  const [{ browserContextIds }, { targetInfos }] = await Promise.all([
    cdp.send<{ browserContextIds: string[] }>("Target.getBrowserContexts"),
    cdp.send<{ targetInfos: { browserContextId?: string }[] }>("Target.getTargets"),
  ]);
  const ids = new Set([...targetInfos.map((t) => t.browserContextId).filter((id): id is string => !!id), ...browserContextIds]);
  for (const ctx of ids) {
    const dir = await profileOfContext(cdp, ctx).catch(() => undefined);
    if (dir && real(dir) === real(join(chromeData, profile))) return ctx;
  }
  throw new ChromeAccessError("profile-closed", `Your Chrome profile isn't open in Chrome. Open it, or choose another one.`);
}

/** The context a tab opens in when none is given (Chrome's last active profile at the time). */
async function currentDefaultContext(cdp: Cdp): Promise<string | undefined> {
  const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", { url: "about:blank", background: true });
  try {
    return (await cdp.send<{ targetInfo: { browserContextId?: string } }>("Target.getTargetInfo", { targetId })).targetInfo
      .browserContextId;
  } finally {
    await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
  }
}

/** A path with symlinks resolved (/var is /private/var on a Mac), or as given when it doesn't exist. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

async function profileOfContext(cdp: Cdp, browserContextId: string): Promise<string | undefined> {
  const { targetId } = await cdp.send<{ targetId: string }>("Target.createTarget", {
    url: "chrome://version",
    background: true,
    browserContextId,
  });
  try {
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    for (let i = 0; i < 20; i++) {
      const r = await cdp
        .send<{ result: { value?: string } }>(
          "Runtime.evaluate",
          { expression: "document.body?.innerText ?? ''", returnByValue: true },
          sessionId,
        )
        .catch(() => undefined);
      // The path is filled in after the page loads: only a real path on the same line counts (a plain \s+ would
      // run on to the next row's text while the cell is still empty).
      const path = /Profile Path[ \t]+(\/[^\n]+)/.exec(String(r?.result.value ?? ""))?.[1]?.trim();
      if (path) return path;
      await Bun.sleep(100);
    }
    return undefined;
  } finally {
    await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
  }
}
