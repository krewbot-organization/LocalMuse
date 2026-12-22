// A hosted assistant's own Chrome, throttled for a while: its pages reopen on the browser machine (the same ids and
// addresses), once quiet, at most once per session, and the agent is told at its next browser call so it carries on.
// Stand-in engines here; the browser machine's own side (its start, the logins) is in browser-machine.test.ts.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ReadyMachine } from "../../src/browser/browser-machine.ts";
import { Browsers, INPUT_QUIET_MS, MOVE_FAILED } from "../../src/browser/browsers.ts";
import type { Engine } from "../../src/browser/chrome.ts";
import type { Tab } from "../../src/browser/tab.ts";
import type { EventHub } from "../../src/core/events.ts";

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
    asked: 0,
    cancelled: 0,
    failed: 0,
    open: async () => undefined,
    local: (e: Engine) => e,
    wantsMove: () => m.want,
    ready:
      o.ready ??
      (async (): Promise<ReadyMachine> => {
        m.asked++;
        return { open: async () => remote as unknown as Engine, cancel: () => void m.cancelled++ };
      }),
    moveFailed: () => void m.failed++,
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
