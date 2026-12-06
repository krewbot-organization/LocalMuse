// The user's own Chrome as the assistant's browser (design §14): connecting to a Chrome that's already
// running, working only in windows of our own, and the cards when it can't be used. A second Chrome on
// a throwaway data folder stands in for the user's (its own profile, so no Allow prompt).
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot } from "../../src/browser/actions.ts";
import { Browsers } from "../../src/browser/browsers.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { findChrome, launchChrome, type Engine } from "../../src/browser/chrome.ts";
import { ChromeAccessError, connectUserChrome, contextOf } from "../../src/browser/user-chrome.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

const exe = findChrome();
// Using the user's own Chrome is a Mac feature (design §14): it minimizes windows (Xvfb has no window
// manager to do that) and finds Chrome where macOS installs it.
const mac = process.platform === "darwin";
const dir = mkdtempSync(join(tmpdir(), "user-chrome-"));
const site = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: () =>
    new Response("<title>Flights</title><h1>Cheap flights</h1><button>Search</button>", { headers: { "content-type": "text/html" } }),
});
afterAll(() => {
  site.stop(true);
  rmSync(dir, { recursive: true, force: true });
});

const problem = (p: Promise<unknown>) =>
  p.then(
    () => "connected",
    (e) => (e instanceof ChromeAccessError ? e.problem : String(e)),
  );

describe("connecting", () => {
  test("no Chrome app: not-installed; Chrome without remote debugging: debugging-off", async () => {
    expect(await problem(connectUserChrome({ chromeData: dir, appPath: join(dir, "nope.app") }))).toBe("not-installed");
    // A stale DevToolsActivePort (Chrome quit) is the same as none.
    writeFileSync(join(dir, "DevToolsActivePort"), "1\n/devtools/browser/x\n");
    expect(await problem(connectUserChrome({ chromeData: dir, appPath: process.execPath }))).toBe("debugging-off");
  });

  test("a DevToolsActivePort that can't be read (macOS guards Chrome's folder): blocked-by-macos", async () => {
    const guarded = join(dir, "guarded");
    mkdirSync(guarded, { recursive: true });
    const file = join(guarded, "DevToolsActivePort");
    writeFileSync(file, "9222\n/devtools/browser/x\n");
    chmodSync(file, 0o000);
    try {
      expect(await problem(connectUserChrome({ chromeData: guarded, appPath: process.execPath }))).toBe("blocked-by-macos");
      // The Mac app can't read it either: still blocked. It says it's missing: remote debugging is off.
      const viaApp = (r: string | undefined) =>
        connectUserChrome({ chromeData: guarded, appPath: process.execPath, readPortFile: async () => r });
      expect(await problem(viaApp("blocked"))).toBe("blocked-by-macos");
      expect(await problem(viaApp(undefined))).toBe("debugging-off");
    } finally {
      chmodSync(file, 0o600);
    }
  });
});

// It starts a real Chrome: on a developer's Mac that's a window on their screen, so only when the run opts in
// (KREWBOT_TEST_ALLOW_OPEN=1, as for `open`, test/support/no-open.ts).
const realChrome = !!exe && (!mac || process.env.KREWBOT_TEST_ALLOW_OPEN === "1");

describe.if(realChrome)("a running Chrome", () => {
  const data = join(dir, "chrome");
  let owner: Engine;
  beforeAll(async () => {
    mkdirSync(data, { recursive: true });
    // The user's own Chrome: a debugging port and its DevToolsActivePort, never the server's pipe (Linux's default).
    owner = await launchChrome(data, { exe: exe!, viewport: { width: 1000, height: 700 }, pipe: false });
  }, 30_000);
  afterAll(async () => {
    await owner?.close();
  }, 30_000);

  test.if(mac)(
    "the assistant works in a minimized window of its own that still renders, and leaves the user's tabs alone",
    async () => {
      const pages = async () =>
        (await owner.cdp.send<{ targetInfos: { type: string; targetId: string }[] }>("Target.getTargets")).targetInfos.filter(
          (t) => t.type === "page",
        );
      const before = await pages();
      const user = await connectUserChrome({
        chromeData: data,
        appPath: process.execPath,
        viewport: { width: 1280, height: 832 },
      });
      expect(user.shared).toBe(true);
      expect(user.keepAlive).toBe(true);
      // chrome://version, used to find the profile, leaves nothing open.
      expect((await pages()).length).toBe(before.length);

      const tab = await user.newTab(() => []);
      await tab.goto(`http://127.0.0.1:${site.port}/`);
      expect(await snapshot(tab)).toContain('heading "Cheap flights"');
      const windowOf = async (targetId: string) =>
        (await owner.cdp.send<{ windowId: number }>("Browser.getWindowForTarget", { targetId })).windowId;
      // A MacBook-shaped page, whatever the size of the user's other windows.
      expect(await tab.viewport()).toEqual({ width: 1280, height: 832 });
      const windowId = await windowOf(tab.targetId);
      expect(windowId).not.toBe(await windowOf(before[0]!.targetId));
      const state = async () =>
        (await owner.cdp.send<{ bounds: { windowState: string } }>("Browser.getWindowBounds", { windowId })).bounds.windowState;
      expect(await state()).toBe("minimized");
      // Out of sight, yet the page renders and takes input like a visible one (the live view streams it).
      const rendering = async () =>
        (
          await tab.send<{ result: { value: [string, boolean, number] } }>("Runtime.evaluate", {
            expression:
              "new Promise(r => { let n = 0; const t = performance.now(); (function f() { n++; performance.now() - t < 500 ? requestAnimationFrame(f) : r([document.visibilityState, document.hasFocus(), n]); })(); })",
            awaitPromise: true,
            returnByValue: true,
          })
        ).result.value;
      const [visibility, focused, frames] = await rendering();
      expect(visibility).toBe("visible");
      expect(focused).toBe(true);
      expect(frames).toBeGreaterThan(5);
      // A bot check brings it up for the user; once solved it goes back out of sight.
      await tab.restoreWindow();
      expect(await state()).toBe("normal");
      await tab.minimizeWindow();
      expect(await state()).toBe("minimized");

      await tab.close();
      // Chrome lists a closed tab for a moment after closing it.
      const ids = async () => (await pages()).map((p) => p.targetId).join();
      const userTabs = before.map((p) => p.targetId).join();
      await until("its window to be gone", async () => (await ids()) === userTabs);
      // Letting go of the user's Chrome doesn't quit it.
      await user.close();
      expect((await owner.cdp.send<{ product: string }>("Browser.getVersion")).product).toContain("Chrome");
    },
    60_000,
  );

  test("macOS blocks the server from Chrome's folder: the Mac app's copy of DevToolsActivePort connects", async () => {
    const guarded = join(dir, "guarded-live");
    mkdirSync(guarded, { recursive: true });
    const file = join(guarded, "DevToolsActivePort");
    writeFileSync(file, "1\n/devtools/browser/x\n");
    chmodSync(file, 0o000);
    try {
      const real = readFileSync(join(data, "DevToolsActivePort"), "utf8");
      const user = await connectUserChrome({ chromeData: guarded, appPath: process.execPath, readPortFile: async () => real });
      const tab = await user.newTab(() => []);
      await tab.goto(`http://127.0.0.1:${site.port}/`);
      expect(await snapshot(tab)).toContain('heading "Cheap flights"');
      await tab.close();
      await user.close();
    } finally {
      chmodSync(file, 0o600);
    }
  }, 60_000);

  test.if(mac)(
    "when KrewBot stops, its windows in the user's Chrome are closed (they'd be left behind)",
    async () => {
      const pages = async () =>
        (await owner.cdp.send<{ targetInfos: { type: string; targetId: string }[] }>("Target.getTargets")).targetInfos
          .filter((t) => t.type === "page")
          .map((t) => t.targetId);
      const before = await pages();
      const browsers = new Browsers({
        profileDir: join(dir, "stop-profile"),
        events: new EventHub(openDatabase(join(dir, "stop.sqlite"))),
        launch: () => connectUserChrome({ chromeData: data, appPath: process.execPath }),
      });
      await browsers.openPage("chat", `http://127.0.0.1:${site.port}/`);
      expect((await pages()).length).toBe(before.length + 1);
      await browsers.stop();
      expect(await pages()).toEqual(before);
    },
    60_000,
  );

  test.if(mac)(
    "each page opens in the profile chosen for its site; one that isn't open is opened, without leaving its window",
    async () => {
      const work = "Profile 2";
      const opened: string[] = [];
      const user = await connectUserChrome({
        chromeData: data,
        appPath: process.execPath,
        profile: (url) => (url?.includes("/work") ? work : undefined),
        // Handed to the running Chrome, as the user's real one is.
        openProfile: async (dir) => {
          opened.push(dir);
          await Bun.spawn([exe!, `--user-data-dir=${data}`, `--profile-directory=${dir}`], { stdout: "ignore", stderr: "ignore" }).exited;
        },
      });
      // Each tab's own chrome://version names the profile it's in.
      const profileOf = async (tab: Awaited<ReturnType<typeof user.newTab>>) => {
        await tab.goto("chrome://version");
        for (let i = 0; i < 30; i++) {
          const text = (
            await tab.send<{ result: { value: string } }>("Runtime.evaluate", {
              expression: "document.body.innerText",
              returnByValue: true,
            })
          ).result.value;
          const path = /Profile Path[ \t]+(\/[^\n]+)/.exec(text)?.[1];
          if (path) return path.trim().split("/").at(-1);
          await Bun.sleep(100);
        }
      };
      const pages = async () =>
        (await owner.cdp.send<{ targetInfos: { type: string; targetId: string }[] }>("Target.getTargets")).targetInfos.filter(
          (t) => t.type === "page",
        ).length;
      const before = await pages();
      const home = await user.newTab(() => [], `http://127.0.0.1:${site.port}/home`);
      const job = await user.newTab(() => [], `http://127.0.0.1:${site.port}/work`);
      expect(opened).toEqual([work]);
      expect(await profileOf(job)).toBe(work);
      expect(await profileOf(home)).toBe("Default");
      // A tab with no profile chosen stays in the one Chrome was in, though Profile 2 was used last.
      const home2 = await user.newTab(() => [], `http://127.0.0.1:${site.port}/home/2`);
      expect(await profileOf(home2)).toBe("Default");
      // The work tab is out of sight and renders like the others.
      const windowState = async (targetId: string) => {
        const { windowId } = await owner.cdp.send<{ windowId: number }>("Browser.getWindowForTarget", { targetId });
        return (await owner.cdp.send<{ bounds: { windowState: string } }>("Browser.getWindowBounds", { windowId })).bounds.windowState;
      };
      expect(await windowState(job.targetId)).toBe("minimized");
      // A second page there comes from the anchor: the profile isn't opened again.
      const again = await user.newTab(() => [], `http://127.0.0.1:${site.port}/work/2`);
      expect(opened).toEqual([work]);
      expect(await profileOf(again)).toBe(work);
      expect(await windowState(again.targetId)).toBe("minimized");
      // Ours, plus the anchor window.
      expect(await pages()).toBe(before + 5);
      for (const t of [home, home2, job, again]) await t.close();
      await user.close();
      // Letting go closes the anchor too.
      await until("our windows to be gone", async () => (await pages()) === before);
    },
    90_000,
  );

  test("a profile that isn't open in Chrome: profile-closed", async () => {
    expect(await problem(contextOf(owner.cdp, data, "Profile 9"))).toBe("profile-closed");
    expect(await contextOf(owner.cdp, data, "Default")).toBeString();
  }, 60_000);
});

describe.if(mac)("the agent", () => {
  let t: TestServer;
  beforeAll(async () => {
    t = await startTestServer();
    // A Mac with Chrome whose remote debugging is off.
    const chrome = join(t.home, "Library", "Application Support", "Google", "Chrome");
    mkdirSync(chrome, { recursive: true });
    writeFileSync(join(chrome, "Local State"), JSON.stringify({ profile: { info_cache: {} } }));
    // The user's own Chrome is chosen in settings.json (KrewBot's own is the default since 2026-11-20).
    t.app.services.settings.file.update((s) => void (s.browser = { ...s.browser, engine: "your-chrome" }));
  }, 30_000);
  afterAll(async () => {
    await t?.stop();
  }, 30_000);

  const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });
  const lastResult = (req: { toolResults: Array<{ text: string }> }) => req.toolResults.at(-1)!.text;

  const setupCard = async () =>
    (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.findLast((m) =>
      m.parts.some((p) => p.type === "card" && p.card === "browser_access"),
    )!;

  test("the user's Chrome not set up: one card asks for it, the agent waits; a new message closes the card", async () => {
    expect((await t.host.call("server.info", {})).browser?.engine).toBe("your-chrome");
    t.fake.enqueue({ tools: [tool("browser_open", { url: `http://127.0.0.1:${site.port}/` })] }, (req) => ({ text: lastResult(req) }));
    const said = textOf(await t.ask(t.mainChatId, "find flights"));
    expect(said).toContain("isn't set up");
    expect(said).toContain("Don't use web search");
    const card = await setupCard();
    // A test's home has no real Chrome to click Allow in, so only the switch is missing.
    expect(card.parts[0]).toEqual({ type: "card", card: "browser_access", chrome: { problem: "setup", missing: ["debugging"] } });

    t.fake.enqueue({ text: "Sure." });
    await t.ask(t.mainChatId, "never mind, what's the weather");
    const closed = (await t.host.call("messages.list", { chatId: t.mainChatId })).messages.find((m) => m.id === card.id)!;
    expect(closed.parts[0]).toMatchObject({ done: true, chrome: { outcome: "dismissed" } });
  }, 60_000);

  // KrewBot's own browser is a real Chrome window too.
  test.if(process.env.KREWBOT_TEST_ALLOW_OPEN === "1")(
    "Don't approve: KrewBot's own browser, fresh, and the task carries on there",
    async () => {
      t.fake.enqueue({ tools: [tool("browser_open", { url: `http://127.0.0.1:${site.port}/` })] }, (req) => ({ text: lastResult(req) }));
      await t.ask(t.mainChatId, "find flights");
      const card = await setupCard();

      t.fake.enqueue(
        (req) => {
          expect(req.lastUser).toContain("not to let you use their Chrome");
          return { tools: [tool("browser_open", { url: `http://127.0.0.1:${site.port}/` })] };
        },
        (req) => ({ text: lastResult(req) }),
      );
      const resumed = t.host.waitFor(
        (e) => e.type === "message.upserted" && e.message.status === "complete" && textOf(e.message).includes("Cheap flights"),
        60_000,
      );
      const { message } = await t.host.call("browser.access", { messageId: card.id, action: "use-own" });
      expect(message.parts[0]).toMatchObject({ done: true, chrome: { outcome: "use-own" } });
      expect((await t.host.call("server.info", {})).browser?.engine).toBe("chrome");
      await resumed;
    },
    120_000,
  );
});
