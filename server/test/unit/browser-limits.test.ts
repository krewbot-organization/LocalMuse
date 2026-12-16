// The hosted memory incident (2026-12-04): a 2 GB machine, Chrome frozen, the idle sweep logging "closing idle
// browser" again and again for the same ids while 1.3 GB stayed held. Now: one sweep at a time, a page whose close
// times out ends its Chrome, and a hosted assistant opens at most 2 browsers; an open finding all of them taken by
// other chats is told at once that they're busy (no wait: an engine cuts a tool call off after a minute).
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Browsers, HOLD_MS } from "../../src/browser/browsers.ts";
import { CdpError } from "../../src/browser/cdp.ts";
import { type Engine, freeLoopbackPort, launchChrome } from "../../src/browser/chrome.ts";
import type { Tab } from "../../src/browser/tab.ts";
import type { EventHub } from "../../src/core/events.ts";
import type { BrowserInfo } from "../../src/protocol/models.ts";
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

/** Pages with nothing behind them. */
function fakeEngine(): Engine {
  const cdp = { close() {} } as unknown as Engine["cdp"];
  return { cdp, newTab: async () => fakeTab(cdp), setCookies: async () => {}, close: async () => {}, onClose() {} };
}

const BUSY =
  "The assistant's browsers are all busy with other tasks right now. Tell the user, and ask what they'd like: try again later, carry on without a browser, or, if they agree, schedule a retry (create_schedule).";

function browsersFor(hosted: boolean) {
  const b = new Browsers({ profileDir: join(dir, String(hosted)), events, hosted: () => hosted, launch: async () => fakeEngine() });
  return { b, open: (chatId: string) => b.openPage(chatId, "about:blank").then((x) => x.id) };
}

test("hosted: at most 2 browsers across chats; the Mac keeps 5", async () => {
  const hosted = browsersFor(true);
  expect(hosted.b.max).toBe(2);
  await hosted.open("a");
  await hosted.open("b");
  await expect(hosted.open("c")).rejects.toThrow(BUSY);
  const mac = browsersFor(false);
  expect(mac.b.max).toBe(5);
  expect(new Browsers({ profileDir: dir, events }).max).toBe(5);
  for (const chat of ["a", "b", "c", "d", "e"]) await mac.open(chat);
  await expect(mac.open("f")).rejects.toThrow(BUSY);
  // Workers on 2: one for a worker, one kept for the chats' own agents.
  expect(workerMayOpen([], 2)).toBe(true);
  expect(workerMayOpen([false], 2)).toBe(true);
  expect(workerMayOpen([true], 2)).toBe(false);
});

test("all held by other chats: busy at once, nothing closed; a chat with one of its own is told to close one", async () => {
  const { b, open } = browsersFor(true);
  const a = await open("a");
  await open("b");
  const before = b.list();
  const started = Date.now();
  await expect(open("c")).rejects.toThrow(BUSY);
  expect(Date.now() - started).toBeLessThan(100); // no waiting
  expect(b.list()).toEqual(before);
  // The chat can't reach another chat's browser (browser_close goes through forAgent).
  expect(() => b.forAgent(a, "c")).toThrow(`There's no browser ${a} in this chat`);
  await expect(open("a")).rejects.toThrow("2 browsers are open already; close one first (browser_close), or ask the user to.");
  await b.close(a);
  expect(await open("c")).toBeDefined();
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
      const e = await launchChrome(profile, {
        exe: fakeChrome(dir),
        viewport: { width: 1280, height: 832 },
        port: freeLoopbackPort(),
        pipe: false,
      });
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

test("a bot check nobody solved closes with its hold, and the agent is told so", async () => {
  let now = 1_000_000;
  const expired: BrowserInfo[] = [];
  const b = new Browsers({
    profileDir: join(dir, "challenge"),
    events,
    now: () => now,
    idleMs: 1000,
    launch: async () => fakeEngine(),
    reveal: async () => {},
    challengePollMs: 60 * 60_000, // never looked at again here
    onChallengeExpired: (x) => void expired.push(x),
  });
  const { id } = await b.openPage("chat", "about:blank");
  await b.pauseForChallenge(id, "recaptcha");
  const sweep = () => (b as unknown as { sweep(): Promise<void> }).sweep();
  now += 10 * 60_000;
  await sweep();
  expect(b.list().map((x) => x.id)).toEqual([id]); // still held for the user
  expect(expired).toEqual([]);
  now += HOLD_MS;
  await sweep();
  expect(b.list()).toEqual([]);
  expect(expired.map((x) => [x.id, x.chatId])).toEqual([[id, "chat"]]);
  await b.stop();
});

test("a note about a closed bot check that can't be sent doesn't stop the sweep", async () => {
  let now = 1_000_000;
  const b = new Browsers({
    profileDir: join(dir, "challenge-throws"),
    events,
    now: () => now,
    idleMs: 1000,
    launch: async () => fakeEngine(),
    reveal: async () => {},
    challengePollMs: 60 * 60_000,
    onChallengeExpired: () => {
      throw new Error("Chat not found");
    },
  });
  const one = (await b.openPage("gone", "about:blank")).id;
  await b.pauseForChallenge(one, "recaptcha");
  await b.openPage("other", "about:blank");
  now += HOLD_MS + 60_000;
  await (b as unknown as { sweep(): Promise<void> }).sweep();
  expect(b.list()).toEqual([]);
  await b.stop();
});

test("a reply only resumes the shown tab for that requester, until turn end or expiry", async () => {
  let now = 100;
  let asker = "owner";
  const b = new Browsers({ profileDir: dir, events, now: () => now, asker: () => asker, launch: async () => fakeEngine() });
  const { id } = await b.openPage("chat", "about:blank");
  const other = await b.openPage("chat", "about:blank");
  b.hold(id, "card");
  expect(b.canContinueShown(id, "chat")).toBe(false);
  expect(b.shownForMessage("chat", "guest")).toEqual([]);
  expect(b.shownForMessage("other", "owner")).toEqual([]);
  expect(b.shownForMessage("chat", "owner")).toHaveLength(1);
  expect(b.canContinueShown(id, "chat")).toBe(true);
  expect(b.canContinueShown(other.id, "chat")).toBe(false);
  asker = "guest";
  expect(b.canContinueShown(id, "chat")).toBe(false);
  asker = "owner";
  await b.closeFinished("chat");
  expect(b.canContinueShown(id, "chat")).toBe(false);
  now += HOLD_MS;
  expect(b.shownForMessage("chat", "owner")).toEqual([]);
  b.hold(id, "again");
  b.setTakenOver(id, true);
  expect(b.shownForMessage("chat", "owner")).toEqual([]);
  await b.close(id);
  expect(b.shownForMessage("chat", "owner")).toEqual([]);
});
