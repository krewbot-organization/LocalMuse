// A hosted assistant's own Chrome, throttled for a while: its pages reopen on the browser machine (the same ids and
// addresses), once quiet, at most once per session, and the agent is told at its next browser call so it carries on.
// Stand-in engines here; the browser machine's own side (its start, the logins) is in browser-machine.test.ts.
import { afterAll, expect, spyOn, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadyMachine } from "../../src/browser/browser-machine.ts";
import {
  Browsers,
  CRASHED,
  CRASHED_AGAIN,
  INPUT_QUIET_MS,
  LOW_MEMORY,
  LOW_MEMORY_AGAIN,
  MOVE_FAILED,
  MOVED_UNDER_STEP,
} from "../../src/browser/browsers.ts";
import type { Engine } from "../../src/browser/chrome.ts";
import type { Tab } from "../../src/browser/tab.ts";
import type { EventHub } from "../../src/core/events.ts";
import { MACHINE_SHORT_KB, MemoryWatchdog, SUSTAINED_MS } from "../../src/core/memory-watchdog.ts";

const dir = mkdtempSync(join(tmpdir(), "browser-move-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const events = { publish() {} } as unknown as EventHub;

/** A stand-in Chrome: its tabs remember their address, and close with it (as a real Chrome's do); `closed` once stopped. */
function engine(name: string, o: { screencastFails?: boolean } = {}) {
  const tabs: { url: string; sent: string[]; crash: () => void }[] = [];
  const closers = new Set<() => void>();
  const e = {
    name,
    closed: false,
    tabs,
    cdp: { close() {}, on: () => () => {} } as unknown as Engine["cdp"],
    newTab: async () => {
      const onClose = new Set<() => void>();
      const state = {
        url: "about:blank",
        sent: [] as string[],
        // Its renderer killed (Chrome's own out-of-memory, or the cap's): the page closes as crashed.
        crash: () => {
          tab.crashed = true;
          onClose.forEach((h) => h());
        },
      };
      tabs.push(state);
      closers.add(() => onClose.forEach((h) => h()));
      const tab = {
        cdp: e.cdp,
        crashed: false,
        close: async () => {},
        on: (ev: string, h: () => void) => {
          if (ev !== "close") return () => {};
          onClose.add(h);
          return () => void onClose.delete(h);
        },
        goto: async (url: string) => void (state.url = url),
        title: async () => `${name} ${state.url}`,
        url: () => state.url,
        send: async (method: string) => {
          state.sent.push(method);
          if (o.screencastFails && method === "Page.startScreencast") throw new Error("Session closed");
          return {};
        },
        viewport: async () => ({ width: 1280, height: 832 }),
        screenshot: async () => undefined,
      };
      return tab as unknown as Tab;
    },
    setCookies: async () => {},
    close: async () => {
      e.closed = true;
      closers.forEach((c) => c());
    },
    onClose: () => {},
  };
  return e;
}

/** The browser machine's side as Browsers sees it: whether to move, and a start that can work or not. */
function machine(o: { ready?: () => Promise<ReadyMachine | undefined>; remote?: ReturnType<typeof engine> } = {}) {
  const remote = o.remote ?? engine("remote");
  const m = {
    remote,
    want: true,
    /** Credit left and no failed start lately (canMove). */
    credit: true,
    asked: 0,
    cancelled: 0,
    failed: 0,
    open: async () => undefined,
    local: (e: Engine) => e,
    wantsMove: () => m.want,
    canMove: () => m.credit,
    moveBlock: () => (m.credit ? undefined : "no browser credit left"),
    ready:
      o.ready ??
      (async (): Promise<ReadyMachine> => {
        m.asked++;
        return { open: async () => remote as unknown as Engine, cancel: () => void m.cancelled++ };
      }),
    // As BrowserMachines: no other try for MOVE_RETRY_MS (canMove is false meanwhile).
    moveFailed: () => {
      m.failed++;
      m.credit = false;
    },
  };
  return m;
}

function setup(
  o: {
    machine?: ReturnType<typeof machine>;
    waiting?: Set<string>;
    now?: { t: number };
    max?: number;
    noChromeHere?: () => boolean;
    capped?: boolean;
    prepareHoldMs?: number;
    stepsWaitMs?: number;
    stepStuckMs?: number;
  } = {},
) {
  const m = o.machine ?? machine();
  const locals: ReturnType<typeof engine>[] = [];
  const clock = o.now ?? { t: 1_800_000_000_000 };
  const b = new Browsers({
    profileDir: join(dir, crypto.randomUUID()),
    events,
    hosted: () => !o.max,
    launch: async () => {
      if (o.noChromeHere?.()) throw new Error("Chrome didn't start");
      const e = engine(`local${locals.length + 1}`);
      locals.push(e);
      return e as unknown as Engine;
    },
    machine: m,
    waitingOnUser: (id) => !!o.waiting?.has(id),
    now: () => clock.t,
    moveCheckMs: 3_600_000,
    capped: () => o.capped ?? true,
    prepareHoldMs: o.prepareHoldMs,
    stepsWaitMs: o.stepsWaitMs,
    stepStuckMs: o.stepStuckMs,
  });
  return { b, m, locals, clock };
}

test("several pages at once, two chats' (a worker's too): Chrome closes, each page reopens at its address with its id, once", async () => {
  const { b, m, locals } = setup({ max: 5 });
  const one = (await b.openPage("chat", "https://shop.test/search?q=lamp")).id;
  const two = (await b.openPage("chat", "https://shop.test/cart")).id;
  const worker = (await b.openPage("worker", "https://news.test/")).id;
  expect(await b.maybeMove()).toBe(true);
  expect(locals[0]!.closed).toBe(true);
  expect(m.remote.tabs.map((t) => t.url)).toEqual(["https://shop.test/search?q=lamp", "https://shop.test/cart", "https://news.test/"]);
  expect(b.list().map((x) => x.id)).toEqual([one, two, worker]);
  expect(b.forAgent(one, "chat").url()).toBe("https://shop.test/search?q=lamp");
  // Told once per chat, with its own pages only, so it carries on by itself.
  const note = b.reopenedNote("chat")!;
  expect(note).toContain(`- ${one}: "remote https://shop.test/search?q=lamp" at https://shop.test/search?q=lamp`);
  expect(note).toContain(`- ${two}:`);
  expect(note).not.toContain(worker);
  expect(note).toContain("Carry on with your task from here by yourself");
  expect(note).toContain("first check whether that step already went through");
  expect(b.reopenedNote("chat")).toBeUndefined();
  expect(b.reopenedNote("worker")).toContain(`- ${worker}:`);
  // Once per session: still throttled, nothing more happens.
  expect(await b.maybeMove()).toBe(false);
  expect(m.asked).toBe(1);
  // A new page of the same session opens over there.
  await b.openPage("chat", "https://shop.test/help");
  expect(m.remote.tabs).toHaveLength(4);
  await b.stop();
});

test("a page with a waiting card (an approval, a login, a bot check) doesn't move until it's answered", async () => {
  const waiting = new Set<string>();
  const { b, m, locals } = setup({ waiting });
  const id = (await b.openPage("chat", "https://shop.test/checkout")).id;
  waiting.add(id);
  expect(await b.maybeMove()).toBe(false);
  expect(m.asked).toBe(0);
  b.hold(id);
  waiting.delete(id);
  expect(await b.maybeMove()).toBe(false);
  b.release(id);
  expect(await b.maybeMove()).toBe(true);
  expect(locals[0]!.closed).toBe(true);
  await b.stop();
});

test("someone typing or clicking: not within 30 s of their last input; it moves after that", async () => {
  const { b, m, clock } = setup();
  const id = (await b.openPage("chat", "https://mail.test/compose")).id;
  b.setTakenOver(id, true);
  await b.input(id, { kind: "text", text: "Hi" }).catch(() => {});
  b.setTakenOver(id, false);
  clock.t += INPUT_QUIET_MS - 1000;
  expect(await b.maybeMove()).toBe(false);
  clock.t += 2000;
  expect(await b.maybeMove()).toBe(true);
  expect(m.remote.tabs[0]!.url).toBe("https://mail.test/compose");
  await b.stop();
});

test("not during the agent's step: the move waits for it, and the next step waits for the move", async () => {
  const { b } = setup();
  const id = (await b.openPage("chat", "https://shop.test/")).id;
  // Not started under a step: none is asked for while one runs.
  let finish!: () => void;
  const step = b.step(() => new Promise<void>((r) => (finish = r)));
  expect(await b.maybeMove()).toBe(false);
  expect(b["o"].machine!.ready).toBeDefined();
  finish();
  await step;
  // A step asked for while it moves waits, and runs on the reopened page.
  let opened!: () => void;
  const gate = new Promise<void>((r) => (opened = r));
  const remote = engine("remote");
  b["o"].machine!.ready = async () => ({ open: async () => (await gate, remote as unknown as Engine), cancel: () => {} });
  const moving = b.maybeMove();
  while (!b["moving"]) await Bun.sleep(1);
  let ran = false;
  const after = b.step(async () => ((ran = true), b.forAgent(id, "chat").title()));
  await Bun.sleep(20);
  expect(ran).toBe(false);
  opened();
  expect(await moving).toBe(true);
  expect(await after).toBe("remote https://shop.test/");
  await b.stop();
});

test("no browser credit, or the browser machine doesn't start: Chrome is left alone, the pages as they were", async () => {
  const m = machine({ ready: async () => undefined });
  const { b, locals } = setup({ machine: m });
  const id = (await b.openPage("chat", "https://shop.test/")).id;
  expect(await b.maybeMove()).toBe(false);
  expect(locals[0]!.closed).toBe(false);
  expect(b.reopenedNote("chat")).toBeUndefined();
  expect(b.forAgent(id, "chat").url()).toBe("https://shop.test/");
  await b.stop();
});

test("the session fails to open after Chrome closed: the pages reopen here, the agent is told, and it can try again later", async () => {
  const m = machine();
  m.ready = async () => ({
    open: async () => {
      throw new Error("the agent didn't answer");
    },
    cancel: () => {},
  });
  const { b, locals } = setup({ machine: m });
  const id = (await b.openPage("chat", "https://shop.test/basket")).id;
  expect(await b.maybeMove()).toBe(true);
  expect(m.failed).toBe(1);
  expect(locals).toHaveLength(2);
  expect(locals[1]!.tabs[0]!.url).toBe("https://shop.test/basket");
  expect(b.forAgent(id, "chat").url()).toBe("https://shop.test/basket");
  expect(b.reopenedNote("chat")).toContain(id);
  // Still here: when the browser machine's wait is over (wantsMove), it may move after all.
  m.ready = machine().ready;
  expect(await b.maybeMove()).toBe(true);
  await b.stop();
});

test("not while it isn't asked for, or with no pages, or on the browser machine already", async () => {
  const { b, m } = setup();
  expect(await b.maybeMove()).toBe(false);
  await b.openPage("chat", "https://shop.test/");
  m.want = false;
  expect(await b.maybeMove()).toBe(false);
  m.want = true;
  expect(await b.maybeMove()).toBe(true);
  expect(await b.maybeMove()).toBe(false);
  expect(m.asked).toBe(1);
  await b.stop();
});

test("someone watching: the live view goes on from the reopened page, with no message", async () => {
  const { b, m } = setup();
  const id = (await b.openPage("chat", "https://shop.test/")).id;
  await b.watch(id, "phone", () => true);
  expect(await b.maybeMove()).toBe(true);
  expect(m.remote.tabs[0]!.sent).toContain("Page.startScreencast");
  await b.stop();
});

test("two looks while the browser machine starts: one start, not two", async () => {
  let release!: () => void;
  const m = machine();
  const plain = m.ready;
  m.ready = async () => (await new Promise<void>((r) => (release = r)), plain());
  const { b } = setup({ machine: m });
  await b.openPage("chat", "https://shop.test/");
  const first = b.maybeMove();
  expect(await b.maybeMove()).toBe(false);
  release();
  expect(await first).toBe(true);
  expect(m.asked).toBe(1);
  await b.stop();
});

test("no browser anywhere after Chrome closed: its pages are gone with why, and the next open starts afresh", async () => {
  let noChrome = false;
  const m = machine();
  m.ready = async () => ({
    open: async () => {
      noChrome = true;
      throw new Error("the agent didn't answer");
    },
    cancel: () => {},
  });
  const { b, locals } = setup({ machine: m, noChromeHere: () => noChrome });
  const id = (await b.openPage("chat", "https://shop.test/")).id;
  expect(await b.maybeMove()).toBe(true);
  expect(b.list()).toEqual([]);
  expect(() => b.forAgent(id, "chat")).toThrow(`Browser ${id} was closed: ${MOVE_FAILED}.`);
  expect(b.reopenedNote("chat")).toBeUndefined();
  noChrome = false;
  await b.openPage("chat", "https://shop.test/again");
  expect(locals).toHaveLength(2);
  await b.stop();
});

test("the live view can't restart over there: no crash, it pauses for the app to resume", async () => {
  const published: { type: string }[] = [];
  const m = machine({ remote: engine("remote", { screencastFails: true }) });
  const b = new Browsers({
    profileDir: join(dir, crypto.randomUUID()),
    events: { publish: (e: { type: string }) => void published.push(e) } as unknown as EventHub,
    launch: async () => engine("local") as unknown as Engine,
    machine: m,
    moveCheckMs: 3_600_000,
  });
  const id = (await b.openPage("chat", "https://shop.test/")).id;
  await b.watch(id, "phone", () => true);
  expect(await b.maybeMove()).toBe(true);
  await Bun.sleep(20);
  expect(published.some((e) => e.type === "browser.paused")).toBe(true);
  expect(b.list().map((x) => x.id)).toEqual([id]);
  await b.stop();
});

test("a step under way when the browser machine comes up: it finishes first, then the move (no second start)", async () => {
  let up!: () => void;
  const m = machine();
  const plain = m.ready;
  m.ready = async () => (await new Promise<void>((r) => (up = r)), plain());
  const { b } = setup({ machine: m });
  const id = (await b.openPage("chat", "https://shop.test/")).id;
  const moving = b.maybeMove();
  // The agent's next step starts while the machine starts.
  let finish!: () => void;
  const step = b.step(() => new Promise<void>((r) => (finish = r)));
  up();
  await Bun.sleep(50);
  expect(m.remote.tabs).toHaveLength(0);
  finish();
  await step;
  expect(await moving).toBe(true);
  expect(m.asked).toBe(1);
  expect(b.forAgent(id, "chat").url()).toBe("https://shop.test/");
  await b.stop();
});

test("a card that comes up while the browser machine starts: the machine is kept, and used once the card is answered", async () => {
  const waiting = new Set<string>();
  let up!: () => void;
  const m = machine();
  const plain = m.ready;
  m.ready = async () => (await new Promise<void>((r) => (up = r)), plain());
  const { b } = setup({ machine: m, waiting });
  const id = (await b.openPage("chat", "https://shop.test/checkout")).id;
  const first = b.maybeMove();
  waiting.add(id);
  up();
  expect(await first).toBe(false);
  expect(m.cancelled).toBe(0);
  expect(await b.maybeMove()).toBe(false);
  // Kept while a step runs: nothing waits for it (no move gate), the step isn't held up.
  waiting.delete(id);
  let finish!: () => void;
  const step = b.step(() => new Promise<void>((r) => (finish = r)));
  expect(await b.maybeMove()).toBe(false);
  expect(b["moving"]).toBeUndefined();
  expect(m.cancelled).toBe(0);
  finish();
  await step;
  expect(await b.maybeMove()).toBe(true);
  expect(m.asked).toBe(1);
  await b.stop();
});

test("a kept browser machine with nothing left to move (its pages closed) is let go", async () => {
  const waiting = new Set<string>();
  let up!: () => void;
  const m = machine();
  const plain = m.ready;
  m.ready = async () => (await new Promise<void>((r) => (up = r)), plain());
  const { b } = setup({ machine: m, waiting });
  const id = (await b.openPage("chat", "https://shop.test/checkout")).id;
  const first = b.maybeMove();
  waiting.add(id);
  up();
  expect(await first).toBe(false);
  await b.close(id);
  expect(await b.maybeMove()).toBe(false);
  expect(m.cancelled).toBe(1);
  await b.stop();
});

// The memory watchdog on a hosted assistant (owner, 2026-12-27, "Move it, else keep it open"): Chrome squeezed inside
// its cap moves to the browser machine; if it can't, it stays open while the machine itself has memory to spare; a
// browser closes only when the machine is really short. Dough, 2026-12-27: six closes in eleven minutes, no stall.

/** The watchdog over these browsers, thrashing from the start; `availMb` is the machine's MemAvailable. */
function watchdog(b: Browsers, o: { availMb: number; capped?: boolean }) {
  let now = 0;
  const w = new MemoryWatchdog({
    read: () => "full avg10=60.00 avg60=0 avg300=0 total=0\n",
    meminfo: () => `MemAvailable: ${o.availMb * 1024} kB\n`,
    capped: () => o.capped ?? true,
    move: () => b.maybeMove("memory"),
    moving: () => b.moveUnderWay(),
    relieve: async () => !!(await b.closeForMemory()),
    now: () => now,
  });
  /** One stretch of 30 s of thrashing: the watchdog acts once. */
  const fire = async () => {
    await w.check();
    now += SUSTAINED_MS;
    await w.check();
  };
  return { w, fire, o };
}

test("memory, with browser credit: the pages move to the browser machine, nothing closes, and the agent carries on", async () => {
  const { b, m, locals } = setup();
  m.want = false; // not throttled
  const id = (await b.openPage("run", "https://heavy.test/results")).id;
  const { w, fire } = watchdog(b, { availMb: 300 });
  await fire();
  expect(locals[0]!.closed).toBe(true);
  expect(m.remote.tabs.map((t) => t.url)).toEqual(["https://heavy.test/results"]);
  const note = b.reopenedNote("run")!;
  expect(note).toContain("bigger machine (this one was short of memory)");
  expect(note).toContain("Before a payment, booking, send or form submit, first check whether that step already went through");
  expect(b.forAgent(id, "run").url()).toBe("https://heavy.test/results");
  // A move isn't a close: no memory-pressure alert.
  expect(w.heartbeatClaims()).toEqual({});
  // Moved once: no move back, no second move, nothing closes over there.
  await fire();
  expect(m.asked).toBe(1);
  expect(b.forAgent(id, "run").url()).toBe("https://heavy.test/results");
  await b.stop();
});

test("memory, no browser credit: the cap is containing it and the machine has memory to spare, so it stays open", async () => {
  const { b, m, locals } = setup();
  m.credit = false;
  const id = (await b.openPage("run", "https://heavy.test/")).id;
  const { w, fire } = watchdog(b, { availMb: 300 });
  await fire();
  await fire();
  expect(m.asked).toBe(0);
  expect(locals[0]!.closed).toBe(false);
  expect(b.forAgent(id, "run").url()).toBe("https://heavy.test/");
  expect(w.heartbeatClaims()).toEqual({});
  await b.stop();
});

test("memory, the browser machine doesn't start, or its session fails to open: kept open here, not closed", async () => {
  const m = machine({ ready: async () => undefined });
  const { b, locals } = setup({ machine: m });
  const id = (await b.openPage("run", "https://heavy.test/")).id;
  const { fire } = watchdog(b, { availMb: 250 });
  await fire();
  expect(locals[0]!.closed).toBe(false);
  expect(b.forAgent(id, "run").url()).toBe("https://heavy.test/");
  // The session fails after Chrome closed: the pages reopen here, the agent is told, and they stay open.
  m.ready = async () => ({
    open: async () => {
      throw new Error("the agent didn't answer");
    },
    cancel: () => {},
  });
  await fire();
  expect(locals).toHaveLength(2);
  expect(b.reopenedNote("run")).toContain("this machine was short of memory");
  await fire();
  expect(locals[1]!.closed).toBe(false);
  expect(b.forAgent(id, "run").url()).toBe("https://heavy.test/");
  await b.stop();
});

test("memory, the machine itself really short (below 200 MB available): the least recently used browser closes", async () => {
  expect(MACHINE_SHORT_KB).toBe(200 * 1024);
  const { b, m, clock } = setup();
  m.credit = false;
  const old = (await b.openPage("run", "https://heavy.test/")).id;
  clock.t += 1000;
  const recent = (await b.openPage("run", "https://light.test/")).id;
  const wd = watchdog(b, { availMb: 199 });
  await wd.fire();
  expect(() => b.forAgent(old, "run")).toThrow(`Browser ${old} was closed: ${LOW_MEMORY}. If the task still needs it, open the page again`);
  expect(wd.w.heartbeatClaims()).toEqual({ memoryPressure: true });
  expect(b.forAgent(recent, "run").url()).toBe("https://light.test/");
  // The second close in the same run: that page stays closed, the rest of the task goes on, and the person hears what's
  // missing. Only the page: "finish the task without it" could be read as ending the whole task, with the rest
  // of its list not done.
  await wd.fire();
  expect(() => b.forAgent(recent, "run")).toThrow(`Browser ${recent} was closed: ${LOW_MEMORY_AGAIN}.`);
  expect(LOW_MEMORY_AGAIN).toContain("Don't open this page again in this task. Only this page: go on with the rest of the task");
  expect(LOW_MEMORY_AGAIN).toContain("tell the user what you couldn't do");
  expect(CRASHED_AGAIN).toContain("Only this page: go on with the rest of the task");
  // Another chat's first close is a first close.
  const other = (await b.openPage("other", "https://heavy.test/")).id;
  await wd.fire();
  expect(() => b.forAgent(other, "other")).toThrow(`Browser ${other} was closed: ${LOW_MEMORY}.`);
  await b.stop();
});

test("memory, no cap here (self-hosted): a browser closes as before, whatever is available", async () => {
  const { b, m } = setup();
  m.credit = false;
  const id = (await b.openPage("run", "https://heavy.test/")).id;
  await watchdog(b, { availMb: 900, capped: false }).fire();
  expect(() => b.forAgent(id, "run")).toThrow(LOW_MEMORY);
  await b.stop();
});

test("memory, a browser the person has taken over: nothing moves, it isn't closed, and the other one closes only when really short", async () => {
  const { b, m, locals, clock } = setup();
  const mine = (await b.openPage("run", "https://bank.test/")).id;
  clock.t += 1000;
  const agents = (await b.openPage("run", "https://heavy.test/")).id;
  b.setTakenOver(mine, true);
  const wd = watchdog(b, { availMb: 300 });
  await wd.fire();
  expect(m.asked).toBe(0);
  expect(locals[0]!.closed).toBe(false);
  expect(b.forAgent(agents, "run").url()).toBe("https://heavy.test/");
  wd.o.availMb = 150;
  await wd.fire();
  expect(m.asked).toBe(0);
  expect(() => b.forAgent(agents, "run")).toThrow(LOW_MEMORY);
  expect(b.forUser(mine).url()).toBe("https://bank.test/");
  await b.stop();
});

test("memory, two browsers and one of them heavy: both move together, at their addresses, still open", async () => {
  const { b, m } = setup();
  const light = (await b.openPage("run", "https://light.test/")).id;
  const heavy = (await b.openPage("worker", "https://heavy.test/")).id;
  await watchdog(b, { availMb: 300 }).fire();
  expect(m.remote.tabs.map((t) => t.url).sort()).toEqual(["https://heavy.test/", "https://light.test/"]);
  expect(b.forAgent(light, "run").url()).toBe("https://light.test/");
  expect(b.forAgent(heavy, "worker").url()).toBe("https://heavy.test/");
  await b.stop();
});

test("memory, a card waiting on the person (a payment, a login): no move under it, the page stays open, it moves once answered", async () => {
  const waiting = new Set<string>();
  const { b, m, locals } = setup({ waiting });
  const id = (await b.openPage("run", "https://shop.test/pay")).id;
  waiting.add(id);
  const { fire } = watchdog(b, { availMb: 300 });
  await fire();
  expect(locals[0]!.closed).toBe(false);
  expect(m.remote.tabs).toHaveLength(0);
  waiting.delete(id);
  await fire();
  expect(m.remote.tabs.map((t) => t.url)).toEqual(["https://shop.test/pay"]);
  await b.stop();
});

test("memory, the person takes a browser over while the browser machine starts: nothing moves under them; once handed back it moves, for memory", async () => {
  let started!: () => void;
  const m = machine();
  const ready = m.ready;
  const { b, locals } = setup({ machine: m });
  m.ready = () => new Promise((r) => (started = () => r(ready())));
  const id = (await b.openPage("run", "https://heavy.test/")).id;
  const moving = b.maybeMove("memory");
  b.setTakenOver(id, true);
  started();
  expect(await moving).toBe(false);
  expect(locals[0]!.closed).toBe(false);
  expect(b.moveUnderWay()).toBe(true); // the started machine is kept
  // The throttle timer's look takes the kept machine only under the memory rules: still taken over, no move.
  expect(await b.maybeMove()).toBe(false);
  b.setTakenOver(id, false);
  expect(await b.maybeMove()).toBe(true);
  expect(m.asked).toBe(1);
  expect(b.reopenedNote("run")).toContain("short of memory");
  await b.stop();
});

test("memory, a move held up by a card while the machine is below 200 MB: no close under the waiting move", async () => {
  const waiting = new Set<string>();
  const m = machine();
  const ready = m.ready;
  let release!: () => void;
  const { b, locals } = setup({ machine: m, waiting });
  const id = (await b.openPage("run", "https://shop.test/pay")).id;
  // The card comes up while the browser machine starts: the move is held up and the started machine kept.
  m.ready = () => new Promise((r) => (release = () => (waiting.add(id), r(ready()))));
  const wd = watchdog(b, { availMb: 150 });
  const first = wd.fire();
  await Bun.sleep(0);
  release();
  await first;
  expect(b.moveUnderWay()).toBe(true);
  await wd.fire();
  expect(locals[0]!.closed).toBe(false);
  expect(b.forAgent(id, "run").url()).toBe("https://shop.test/pay");
  waiting.delete(id);
  await wd.fire();
  expect(m.remote.tabs.map((t) => t.url)).toEqual(["https://shop.test/pay"]);
  await b.stop();
});

test("memory, the second-close message is per task: after the chat's reply, a close is a first close again", async () => {
  const { b, m } = setup();
  m.credit = false;
  const wd = watchdog(b, { availMb: 100 });
  const one = (await b.openPage("run", "https://heavy.test/")).id;
  await wd.fire();
  expect(() => b.forAgent(one, "run")).toThrow(LOW_MEMORY);
  await b.closeFinished("run");
  const two = (await b.openPage("run", "https://heavy.test/")).id;
  await wd.fire();
  expect(() => b.forAgent(two, "run")).toThrow(`Browser ${two} was closed: ${LOW_MEMORY}. If the task still needs it`);
  await b.stop();
});

test("memory, no MemAvailable to read: a capped browser closes, as before", async () => {
  const { b, m } = setup();
  m.credit = false;
  const id = (await b.openPage("run", "https://heavy.test/")).id;
  let now = 0;
  const w = new MemoryWatchdog({
    read: () => "full avg10=60.00 avg60=0 avg300=0 total=0\n",
    meminfo: () => "MemTotal: 2018272 kB\n",
    capped: () => true,
    move: () => b.maybeMove("memory"),
    moving: () => b.moveUnderWay(),
    relieve: async () => !!(await b.closeForMemory()),
    now: () => now,
  });
  await w.check();
  now = SUSTAINED_MS;
  await w.check();
  expect(() => b.forAgent(id, "run")).toThrow(LOW_MEMORY);
  await b.stop();
});

// Dough, 2026-12-28 on the first build with the move: the agent's steps ran back to back, so the move (waiting for a
// quiet look) was tried only once, 16 minutes in; the agent closed its page while the browser machine started, and the
// started machine was let go without a word. Meanwhile the page crashed twice inside the cap and was opened again each
// time. Owner, 2026-12-28: a memory move doesn't wait for quiet, it holds new steps and opens while the machine starts;
// why no move happened is logged; a crash inside the cap counts like a close for memory.

/** The info lines saying why a memory move didn't happen, while `fn` runs. */
async function noMoveLines(fn: () => Promise<void>): Promise<string[]> {
  // The test log prints errors only; these info lines are what the server logs hosted.
  const level = process.env.KREWBOT_LOG;
  process.env.KREWBOT_LOG = "info";
  const spy = spyOn(console, "log").mockImplementation(() => {});
  try {
    await fn();
    return spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("no move to the browser machine for memory"));
  } finally {
    spy.mockRestore();
    if (level === undefined) delete process.env.KREWBOT_LOG;
    else process.env.KREWBOT_LOG = level;
  }
}

test("memory, the agent's steps run back to back: the move doesn't wait for a quiet look, and the steps carry on over there", async () => {
  const { b, m, locals } = setup();
  m.want = false;
  const id = (await b.openPage("run", "https://heavy.test/results")).id;
  let run = true;
  const urls: string[] = [];
  // Never a moment without a step: the next starts as the last ends.
  const agent = (async () => {
    while (run) await b.step(async () => (urls.push(b.forAgent(id, "run").url()), await Bun.sleep(40)));
  })();
  await Bun.sleep(10);
  const { fire } = watchdog(b, { availMb: 300 });
  await fire();
  expect(m.asked).toBe(1);
  expect(locals[0]!.closed).toBe(true);
  expect(m.remote.tabs.map((t) => t.url)).toEqual(["https://heavy.test/results"]);
  const before = urls.length;
  await Bun.sleep(150);
  run = false;
  await agent;
  // Not one step lost or failed: they went on, on the reopened page.
  expect(urls.length).toBeGreaterThan(before);
  expect(urls.every((u) => u === "https://heavy.test/results")).toBe(true);
  await b.stop();
});

test("memory, the agent closes its page while the browser machine starts and opens the next one: it opens over there", async () => {
  let up!: () => void;
  const m = machine();
  const plain = m.ready;
  m.ready = async () => (await new Promise<void>((r) => (up = r)), plain());
  m.want = false;
  const { b, locals } = setup({ machine: m });
  const first = (await b.openPage("run", "https://heavy.test/one")).id;
  const moving = b.maybeMove("memory");
  while (!b["preparing"]) await Bun.sleep(1);
  await b.close(first);
  let opened = false;
  const next = b.openPage("run", "https://heavy.test/two").then((x) => ((opened = true), x));
  await Bun.sleep(20);
  // Held while the machine starts: not opened in the Chrome that's short of memory.
  expect(opened).toBe(false);
  up();
  expect(await moving).toBe(true);
  const two = (await next).id;
  expect(m.cancelled).toBe(0);
  expect(m.remote.tabs.map((t) => t.url)).toEqual(["https://heavy.test/two"]);
  expect(locals.flatMap((e) => e.tabs.map((t) => t.url))).toEqual(["https://heavy.test/one"]);
  expect(b.forAgent(two, "run").url()).toBe("https://heavy.test/two");
  await b.stop();
});

test("memory, the agent closes its page while the browser machine starts and opens none: it's let go, and the log says why", async () => {
  let up!: () => void;
  const m = machine();
  const plain = m.ready;
  m.ready = async () => (await new Promise<void>((r) => (up = r)), plain());
  m.want = false;
  const { b } = setup({ machine: m });
  const id = (await b.openPage("run", "https://heavy.test/")).id;
  const lines = await noMoveLines(async () => {
    const moving = b.maybeMove("memory");
    while (!b["preparing"]) await Bun.sleep(1);
    await b.close(id);
    up();
    expect(await moving).toBe(false);
  });
  expect(m.cancelled).toBe(1);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("no pages open once the browser machine was up: it was let go");
  await b.stop();
});

test("memory, no browser credit: kept open, the steps aren't held, and why there's no move is logged once, not at every look", async () => {
  const { b, m } = setup();
  m.credit = false;
  m.want = false;
  const id = (await b.openPage("run", "https://heavy.test/")).id;
  const { fire } = watchdog(b, { availMb: 300 });
  const lines = await noMoveLines(async () => {
    for (let i = 0; i < 4; i++) {
      await fire();
      expect(b["startHold"]).toBeUndefined();
      expect(await b.step(async () => b.forAgent(id, "run").url())).toBe("https://heavy.test/");
    }
  });
  expect(m.asked).toBe(0);
  expect(lines).toHaveLength(1);
  expect(lines[0]).toContain("no browser credit left");
  // A new reason is a new line.
  const taken = await noMoveLines(async () => {
    m.credit = true;
    b["open"].get(id)!.takenOver = true;
    await fire();
  });
  expect(taken).toHaveLength(1);
  expect(taken[0]).toContain("the person has taken a browser over");
  await b.stop();
});

test("memory, the browser machine slow to come up: the held step goes on here after the hold, not lost; the move waits for it", async () => {
  let up!: () => void;
  const m = machine();
  const plain = m.ready;
  m.ready = async () => (await new Promise<void>((r) => (up = r)), plain());
  m.want = false;
  const { b } = setup({ machine: m, prepareHoldMs: 100 });
  const id = (await b.openPage("run", "https://heavy.test/")).id;
  const moving = b.maybeMove("memory");
  while (!b["preparing"]) await Bun.sleep(1);
  let ran = false;
  let finish!: () => void;
  const step = b.step(async () => {
    ran = true;
    const url = b.forAgent(id, "run").url();
    await new Promise<void>((r) => (finish = r));
    return url;
  });
  await Bun.sleep(30);
  expect(ran).toBe(false);
  await Bun.sleep(150);
  expect(ran).toBe(true);
  // The machine comes up under that step: the move waits for it to finish, then goes.
  up();
  await Bun.sleep(30);
  expect(m.remote.tabs).toHaveLength(0);
  finish();
  expect(await step).toBe("https://heavy.test/");
  expect(await moving).toBe(true);
  expect(b.forAgent(id, "run").url()).toBe("https://heavy.test/");
  expect(m.remote.tabs).toHaveLength(1);
  await b.stop();
});

test("memory, a step under way longer than the move waits: the machine is kept, and the held step goes on here, never failed", async () => {
  const m = machine();
  m.want = false;
  const { b } = setup({ machine: m, prepareHoldMs: 60, stepsWaitMs: 120 });
  const id = (await b.openPage("run", "https://heavy.test/")).id;
  let finishLong!: () => void;
  const long = b.step(() => new Promise<void>((r) => (finishLong = r)));
  const lines = await noMoveLines(async () => {
    const moving = b.maybeMove("memory");
    // Another chat's step arrives while the move waits for the long one.
    const held = b.step(async () => b.forAgent(id, "run").url());
    expect(await held).toBe("https://heavy.test/");
    expect(await moving).toBe(false);
  });
  expect(lines).toEqual([expect.stringContaining("a step still under way after 30 s: the browser machine is kept")]);
  expect(b.moveUnderWay()).toBe(true);
  // Once the long step is over, the kept machine is used at the next look.
  finishLong();
  await long;
  expect(await b.maybeMove("memory")).toBe(true);
  expect(m.asked).toBe(1);
  await b.stop();
});

test("memory, a hung step the page's queue gave up on doesn't hold the move; its late answer can't reach the moved page", async () => {
  const m = machine();
  m.want = false;
  const { b } = setup({ machine: m, prepareHoldMs: 60, stepsWaitMs: 120, stepStuckMs: 50 });
  const id = (await b.openPage("run", "https://heavy.test/")).id;
  let answer!: () => void;
  // A step that hangs (Dough, 2027-01-01: 4 minutes at 287 MB, a new machine started at each look): when it answers,
  // it would go on with the page.
  const hung = b.step(async () => {
    await new Promise<void>((r) => (answer = r));
    await b.forAgent(id, "run").goto("https://heavy.test/late");
  });
  await Bun.sleep(80);
  expect(await b.maybeMove("memory")).toBe(true);
  expect(m.asked).toBe(1);
  expect(m.remote.tabs.map((t) => t.url)).toEqual(["https://heavy.test/"]);
  // Its answer comes after the move: it's told it isn't known what it did, and nothing reaches the moved page.
  answer();
  await expect(hung).rejects.toThrow(MOVED_UNDER_STEP);
  expect(m.remote.tabs.map((t) => t.url)).toEqual(["https://heavy.test/"]);
  // A step begun after the move works as before.
  expect(await b.step(async () => b.forAgent(id, "run").url())).toBe("https://heavy.test/");
  await b.stop();
});

test("memory, a step still waiting for its page's turn doesn't hold the move, and after it works on the moved page", async () => {
  const m = machine();
  m.want = false;
  const { b } = setup({ machine: m, prepareHoldMs: 60, stepsWaitMs: 120, stepStuckMs: 10_000 });
  const id = (await b.openPage("run", "https://heavy.test/")).id;
  let turn!: () => void;
  const queued = b.step(async () => {
    b.stepWaits();
    await new Promise<void>((r) => (turn = r));
    b.stepBegins();
    return b.forAgent(id, "run").url();
  });
  await Bun.sleep(20);
  expect(await b.maybeMove("memory")).toBe(true);
  turn();
  expect(await queued).toBe("https://heavy.test/");
  expect(m.remote.tabs.map((t) => t.url)).toEqual(["https://heavy.test/"]);
  await b.stop();
});

test("a browser's close says why in the log, without its address", async () => {
  const { b } = setup();
  const id = (await b.openPage("run", "https://private.test/account")).id;
  const level = process.env.KREWBOT_LOG;
  process.env.KREWBOT_LOG = "info";
  const spy = spyOn(console, "log").mockImplementation(() => {});
  try {
    await b.close(id, "the agent closed it");
    const lines = spy.mock.calls.map((c) => String(c[0])).filter((l) => l.includes("browser closed"));
    expect(lines).toEqual([expect.stringContaining("the agent closed it")]);
    expect(lines[0]).not.toContain("private.test");
  } finally {
    spy.mockRestore();
    if (level === undefined) delete process.env.KREWBOT_LOG;
    else process.env.KREWBOT_LOG = level;
  }
  await b.stop();
});

test("memory, the browser machine doesn't start: the held step goes on here at once, and the log says why", async () => {
  let up!: () => void;
  const m = machine({ ready: async () => (await new Promise<void>((r) => (up = r)), undefined) });
  m.want = false;
  const { b, locals } = setup({ machine: m });
  const id = (await b.openPage("run", "https://heavy.test/")).id;
  const lines = await noMoveLines(async () => {
    const moving = b.maybeMove("memory");
    while (!b["preparing"]) await Bun.sleep(1);
    const step = b.step(async () => b.forAgent(id, "run").url());
    up();
    expect(await moving).toBe(false);
    expect(await step).toBe("https://heavy.test/");
  });
  expect(locals[0]!.closed).toBe(false);
  expect(lines).toEqual([expect.stringContaining("the browser machine didn't start")]);
  await b.stop();
});

test("a page crash inside the cap counts like a close for memory: it may be opened again once, the second says go on without that page", async () => {
  const { b, m, locals, clock } = setup();
  m.credit = false;
  const one = (await b.openPage("run", "https://heavy.test/1")).id;
  locals[0]!.tabs[0]!.crash();
  clock.t += 60_000;
  expect(() => b.forAgent(one, "run")).toThrow(`Browser ${one} was closed: ${CRASHED}. If the task still needs it, open the page again`);
  const two = (await b.openPage("run", "https://heavy.test/2")).id;
  locals.at(-1)!.tabs.at(-1)!.crash();
  let said = "";
  try {
    b.forAgent(two, "run");
  } catch (err) {
    said = String(err);
  }
  expect(said).toContain(`Browser ${two} was closed: ${CRASHED_AGAIN}.`);
  expect(said).toContain("go on with the rest of the task without it");
  expect(said).toContain("tell the user what you couldn't do or check");
  expect(said).not.toContain("open the page again, with as few tabs");
  // Per task: after the chat's reply a crash is a first one again; a close for memory and a crash count together.
  await b.closeFinished("run");
  const three = (await b.openPage("run", "https://heavy.test/3")).id;
  expect(await b.closeForMemory()).toBeDefined();
  expect(() => b.forAgent(three, "run")).toThrow(LOW_MEMORY);
  const four = (await b.openPage("run", "https://heavy.test/4")).id;
  clock.t += 60_000;
  locals.at(-1)!.tabs.at(-1)!.crash();
  expect(() => b.forAgent(four, "run")).toThrow(CRASHED_AGAIN);
  // Another chat's task has its own count.
  const other = (await b.openPage("other", "https://news.test/")).id;
  locals.at(-1)!.tabs.at(-1)!.crash();
  expect(() => b.forAgent(other, "other")).toThrow(`${CRASHED}. If the task still needs it`);
  await b.stop();
});

test("pages of a task that crash together are one loss: it keeps its second chance; a later crash says go on without that page", async () => {
  const { b, m, locals, clock } = setup({ max: 5 });
  m.credit = false;
  const one = (await b.openPage("run", "https://heavy.test/1")).id;
  const two = (await b.openPage("run", "https://heavy.test/2")).id;
  const other = (await b.openPage("other", "https://news.test/")).id;
  // One squeeze: three renderers killed within a second.
  const tabs = locals[0]!.tabs;
  tabs[0]!.crash();
  clock.t += 800;
  tabs[1]!.crash();
  tabs[2]!.crash();
  for (const id of [one, two]) expect(() => b.forAgent(id, "run")).toThrow(`${CRASHED}. If the task still needs it, open the page again`);
  expect(() => b.forAgent(other, "other")).toThrow(`${CRASHED}. If the task still needs it`);
  // Opened again; it crashes a minute later: the second loss.
  const three = (await b.openPage("run", "https://heavy.test/1")).id;
  clock.t += 60_000;
  locals.at(-1)!.tabs.at(-1)!.crash();
  expect(() => b.forAgent(three, "run")).toThrow(CRASHED_AGAIN);
  await b.stop();
});

test("a page crash with no cap here (self-hosted): it's only a crash, never the finish-without-it message", async () => {
  const { b, m, locals } = setup({ capped: false });
  m.credit = false;
  for (const n of [1, 2, 3]) {
    const id = (await b.openPage("run", `https://heavy.test/${n}`)).id;
    locals.at(-1)!.tabs.at(-1)!.crash();
    expect(() => b.forAgent(id, "run")).toThrow(`${CRASHED}. If the task still needs it`);
  }
  await b.stop();
});
