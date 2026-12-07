// A turn's browsers close when its reply is sent (owner, 2026-12-07): an open results page kept a hosted assistant's
// browser machine running and billed until the 15-minute sweep. Pages stay only when the agent keeps one open
// (browser_keep_open, until its next reply), or while they wait on the person: held for a card, taken over, watched.
// With none left the engine stops. The real server and Claude engine, a scripted model, a stand-in browser.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import type { Engine } from "../../src/browser/chrome.ts";
import type { Tab } from "../../src/browser/tab.ts";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

/** Engines started and stopped, and blank pages that can be watched (a screencast that sends nothing). */
const engines = { started: 0, stopped: 0 };
function standIn(): Engine {
  engines.started++;
  const cdp = { close() {}, on: () => () => {}, send: async () => ({}) };
  const tab = (): Tab => {
    const closed = new Set<() => void>();
    return {
      cdp,
      on: (ev: string, fn: () => void) => void (ev === "close" && closed.add(fn)),
      goto: async () => {},
      title: async () => "Results",
      url: () => "about:blank",
      send: async () => ({}),
      viewport: async () => ({ width: 1280, height: 832 }),
      screenshot: async () => undefined,
      close: async () => {
        for (const fn of closed) fn();
      },
    } as unknown as Tab;
  };
  return {
    cdp: cdp as unknown as Engine["cdp"],
    newTab: async () => tab(),
    setCookies: async () => {},
    close: async () => void engines.stopped++,
    onClose() {},
  };
}

const tool = (name: string, input: Record<string, unknown>) => ({ name: `mcp__krewbot__${name}`, input });
let t: TestServer;

beforeAll(async () => {
  t = await startTestServer({ browserLaunch: async () => standIn() });
}, 60_000);
afterAll(() => t?.stop());
beforeEach(async () => {
  for (const b of t.app.services.browsers.list()) await t.app.services.browsers.close(b.id);
});

const open = async () => (await t.app.services.browsers.openPage(t.mainChatId, "about:blank")).id;
const openIds = () => t.app.services.browsers.list(t.mainChatId).map((b) => b.id);
/** A turn that just answers (after `during`, run while it works); resolves once its turn-end work is done. */
async function reply(during = () => {}) {
  t.fake.enqueue(() => (during(), { text: "Done." }));
  await t.ask(t.mainChatId, "go on");
  await t.app.services.turns.idle(t.mainChatId);
  // The turn-end hook runs right after the reply: give it a moment.
  await Bun.sleep(200);
}

test("a page closes when the agent's reply is sent, and the engine stops with none left", async () => {
  const stopped = engines.stopped;
  const id = await open();
  await reply();
  await until("the page to close", () => !openIds().includes(id));
  await until("the engine to stop", () => engines.stopped > stopped);
});

test("a page the agent keeps stays past its reply, and closes at the next unless kept again", async () => {
  const id = await open();
  t.fake.enqueue(
    () => ({ tools: [tool("browser_keep_open", { browser: id, reason: "the user will look at the results" })] }),
    (req) => ({ text: req.toolResults.at(-1)!.text }),
  );
  const kept = await t.ask(t.mainChatId, "play the game");
  expect(textOf(kept)).toContain(`${id} stays open after this reply.`);
  await t.app.services.turns.idle(t.mainChatId);
  await Bun.sleep(300);
  expect(openIds()).toEqual([id]);
  // The next reply decides again: not kept, it closes.
  await reply();
  await until("the page to close", () => !openIds().includes(id));
});

// Each beside a plain page, which closes at the same reply: the turn's end did come.
test("a page held for the person (an approval, a login card, a bot check) stays when the reply is sent", async () => {
  const held = await open();
  t.app.services.browsers.hold(held);
  const plain = await open();
  await reply();
  await until("the plain page to close", () => !openIds().includes(plain));
  expect(openIds()).toEqual([held]);
});

test("a page the person took over stays when the reply is sent", async () => {
  const browsers = t.app.services.browsers;
  const taken = await open();
  const plain = await open();
  // Taken over while the agent works (a message from the person would hand it back).
  await reply(() => browsers.setTakenOver(taken, true));
  await until("the plain page to close", () => !openIds().includes(plain));
  expect(openIds()).toEqual([taken]);
  browsers.setTakenOver(taken, false);
});

test("a page the person is watching stays when the reply is sent, and closes once they stop", async () => {
  const browsers = t.app.services.browsers;
  const watched = await open();
  const stop = await browsers.watch(watched, "device-1", () => true);
  const plain = await open();
  const stopped = engines.stopped;
  await reply();
  await until("the plain page to close", () => !openIds().includes(plain));
  expect(openIds()).toEqual([watched]);
  expect(engines.stopped).toBe(stopped);
  stop();
  await until("the watched page to close", () => !openIds().includes(watched));
  await until("the engine to stop", () => engines.stopped > stopped);
});
