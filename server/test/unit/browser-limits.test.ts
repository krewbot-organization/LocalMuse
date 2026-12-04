// The hosted memory incident (2026-12-04): a 2 GB machine, Chrome frozen, the idle sweep logging "closing idle
// browser" again and again for the same ids while 1.3 GB stayed held. Now: one sweep at a time, a page whose close
// times out ends its Chrome, and a hosted assistant opens at most 2 browsers; an open finding all of them taken by
// other chats waits for one (up to 3 minutes), in order.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROWSER_WAIT_MS, Browsers } from "../../src/browser/browsers.ts";
import { CdpError } from "../../src/browser/cdp.ts";
import { type Engine, freeLoopbackPort, launchChrome } from "../../src/browser/chrome.ts";
import type { Tab } from "../../src/browser/tab.ts";
import type { EventHub } from "../../src/core/events.ts";
import { workerMayOpen } from "../../src/mcp/tools/browser.ts";
import { treeOf } from "../../src/turns/process-tree.ts";
import { alive, fakeChrome } from "../support/fake-chrome.ts";
import { until } from "../support/wait.ts";

const dir = mkdtempSync(join(tmpdir(), "browser-limits-"));
const events = { publish() {} } as unknown as EventHub;
const started: number[] = [];
const display = process.env.DISPLAY;
afterAll(() => {
  for (const p of started) if (alive(p)) process.kill(p, "SIGKILL");
  if (display === undefined) delete process.env.DISPLAY;
  rmSync(dir, { recursive: true, force: true });
});

function fakeTab(cdp: Engine["cdp"], close: () => Promise<void> = async () => {}): Tab {
  return { cdp, close, on() {}, goto: async () => {}, title: async () => "", url: () => "about:blank" } as unknown as Tab;
}

/** Pages with nothing behind them; `failNext` makes the next one fail to open. */
function fakeEngine(): Engine & { failNext: boolean } {
  const cdp = { close() {} } as unknown as Engine["cdp"];
  const engine = {
    cdp,
    failNext: false,
    newTab: async () => {
      if (engine.failNext) {
        engine.failNext = false;
        throw new Error("Chrome said no");
      }
      return fakeTab(cdp);
    },
    setCookies: async () => {},
    close: async () => {},
    onClose() {},
  };
  return engine;
}

const engine = fakeEngine();
const hosted = new Browsers({ profileDir: join(dir, "hosted"), events, hosted: () => true, waitMs: 300, launch: async () => engine });
const open = (chatId: string) => hosted.openPage(chatId, "about:blank").then((b) => b.id);
const chatsWithBrowsers = () => hosted.list().map((b) => b.chatId);

test("hosted: at most 2 browsers across chats; the Mac keeps 5; the wait is 3 minutes", () => {
  expect(hosted.max).toBe(2);
  expect(new Browsers({ profileDir: dir, events, hosted: () => false }).max).toBe(5);
  expect(new Browsers({ profileDir: dir, events }).max).toBe(5);
  expect(BROWSER_WAIT_MS).toBe(3 * 60_000);
  // Workers D29 on 2: one for a worker, one kept for the chats' own agents.
  expect(workerMayOpen([], 2)).toBe(true);
  expect(workerMayOpen([false], 2)).toBe(true);
  expect(workerMayOpen([true], 2)).toBe(false);
});

test("all taken: a chat with one of its own is told to close one; others wait, and get the freed ones in order", async () => {
  const a = await open("a");
  const b = await open("b");
  await expect(open("a")).rejects.toThrow("2 browsers are open already; close one first (browser_close)");
  const got: string[] = [];
  const c = open("c").then((id) => (got.push("c"), id));
  const d = open("d").then((id) => (got.push("d"), id));
  await Bun.sleep(50);
  expect(got).toEqual([]);
  // An open meanwhile from a chat with none queues behind them, it doesn't take the next free one.
  const e = open("e").catch((err: Error) => err.message);
  await hosted.close(b);
  await c;
  expect(got).toEqual(["c"]);
  await hosted.close(a);
  await d;
  expect(got).toEqual(["c", "d"]);
  expect(await e).toBe("The assistant's browsers are busy with other tasks right now. Tell the user to try again later.");
  expect(chatsWithBrowsers().sort()).toEqual(["c", "d"]);
});

test("nothing frees within the wait: the agent is told, and no other chat's browser is closed or reachable", async () => {
  const before = hosted.list().map((b) => b.id);
  await expect(open("f")).rejects.toThrow("The assistant's browsers are busy with other tasks right now");
  expect(hosted.list().map((b) => b.id)).toEqual(before);
  expect(() => hosted.forAgent(before[0]!, "f")).toThrow(`There's no browser ${before[0]} in this chat`);
});

test("a waiting open whose turn ended leaves the queue; one that fails to open passes its slot on", async () => {
  const g = open("g").catch((err: Error) => err.message);
  const h = open("h").then(() => "opened");
  hosted.stopWaiting("g");
  expect(await g).toBe("Stopped");
  await hosted.close(hosted.list("c")[0]!.id); // to h, the first still waiting
  expect(await h).toBe("opened");
  engine.failNext = true;
  const i = open("i").catch((err: Error) => err.message);
  await hosted.close(hosted.list("d")[0]!.id); // to i, whose open fails: the slot is free again
  expect(await i).toBe("Chrome said no");
  expect(await open("j")).toBeDefined();
  expect(chatsWithBrowsers().sort()).toEqual(["h", "j"]);
});

test("a page whose close hangs: overlapping sweeps close it once, and its frozen Chrome ends with all its processes", async () => {
  // launchChrome wants a screen on Linux; the fake draws nothing.
  process.env.DISPLAY ??= ":99";
  let now = 1_000_000;
  let closes = 0;
  let chrome: Engine | undefined;
  const browsers = new Browsers({
    profileDir: join(dir, "sweep"),
    events,
    now: () => now,
    idleMs: 1000,
    launch: async (profile) => {
      const e = await launchChrome(profile, { exe: fakeChrome(dir), viewport: { width: 1280, height: 832 }, port: freeLoopbackPort() });
      chrome = e;
      // Target.closeTarget never answered: the call times out (a minute in real life).
      return {
        ...e,
        newTab: async () =>
          fakeTab(e.cdp, async () => {
            closes++;
            await Bun.sleep(500);
            throw new CdpError("Target.closeTarget", -2, "the browser didn't answer within 60 s");
          }),
      };
    },
  });
  await browsers.openPage("chat", "about:blank");
  const tree = await until("Chrome's processes", () => {
    const t = treeOf([chrome!.pid!]);
    return t.length === 4 && t;
  });
  started.push(...tree);
  now += 60_000;
  const sweep = () => (browsers as unknown as { sweep(): Promise<void> }).sweep();
  const first = sweep();
  await Bun.sleep(100);
  await sweep(); // the next tick, while the first still waits on the page
  await first;
  expect(closes).toBe(1);
  expect(browsers.list()).toEqual([]);
  await until("all of Chrome's processes gone", () => tree.every((p) => !alive(p)), 5_000);
}, 20_000);
