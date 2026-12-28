// A hosted assistant's own Chrome, throttled for a while: its pages reopen on the browser machine (the same ids and
// addresses), once quiet, at most once per session, and the agent is told at its next browser call so it carries on.
// Stand-in engines here; the browser machine's own side (its start, the logins) is in browser-machine.test.ts.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadyMachine } from "../../src/browser/browser-machine.ts";
import { Browsers, INPUT_QUIET_MS, LOW_MEMORY, LOW_MEMORY_AGAIN, MOVE_FAILED } from "../../src/browser/browsers.ts";
import type { Engine } from "../../src/browser/chrome.ts";
import type { Tab } from "../../src/browser/tab.ts";
import type { EventHub } from "../../src/core/events.ts";
import { MACHINE_SHORT_KB, MemoryWatchdog, SUSTAINED_MS } from "../../src/core/memory-watchdog.ts";

const dir = mkdtempSync(join(tmpdir(), "browser-move-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const events = { publish() {} } as unknown as EventHub;

/** A stand-in Chrome: its tabs remember their address, and close with it (as a real Chrome's do); `closed` once stopped. */
function engine(name: string, o: { screencastFails?: boolean } = {}) {
  const tabs: { url: string; sent: string[] }[] = [];
  const closers = new Set<() => void>();
  const e = {
    name,
    closed: false,
    tabs,
    cdp: { close() {}, on: () => () => {} } as unknown as Engine["cdp"],
    newTab: async () => {
      const state = { url: "about:blank", sent: [] as string[] };
      tabs.push(state);
      const onClose = new Set<() => void>();
      closers.add(() => onClose.forEach((h) => h()));
      return {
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
      } as unknown as Tab;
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
  o: { machine?: ReturnType<typeof machine>; waiting?: Set<string>; now?: { t: number }; max?: number; noChromeHere?: () => boolean } = {},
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
  // The second close in the same run: finish without it, and tell the person what's missing.
  await wd.fire();
  expect(() => b.forAgent(recent, "run")).toThrow(`Browser ${recent} was closed: ${LOW_MEMORY_AGAIN}.`);
  expect(LOW_MEMORY_AGAIN).toContain("Don't open this page again: finish the task without it, and tell the user what you couldn't do");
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
