// The live view's cost on a server whose browser window paints (Linux, Xvfb). Production 2026-12-04 (Machine
// 810722b9507248): while the user had a browser, Chrome and the live view used ~1.85 of the 2 shared CPUs, the
// burst balance ran out in about a minute, the machine was throttled to its baseline (steal ~180%), the server's
// 1 s timers fired 10 s late, and the phone's channel dropped every ~40 s ("channel closed"). Part of that was
// the quiet-page fallback, meant for the Mac's hidden window (which paints nothing): on a still page it took and
// sent a full screenshot five times a second, the same picture each time.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Browsers } from "../../src/browser/browsers.ts";
import type { Engine } from "../../src/browser/chrome.ts";
import { Adapter, TIERS, type Region, type ScreenVideo } from "../../src/browser/screen-video.ts";
import type { Tab } from "../../src/browser/tab.ts";
import type { EventHub } from "../../src/core/events.ts";

const dir = mkdtempSync(join(tmpdir(), "browser-live-view-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const events = { publish() {} } as unknown as EventHub;

/** A page whose screencast sends one frame and then nothing (a still page); counts the screenshots taken. */
function stillPage() {
  const shots = { n: 0 };
  const cdp = {
    close() {},
    on(event: string, cb: (f: unknown) => void) {
      if (event === "Page.screencastFrame")
        setTimeout(() => cb({ data: "AAAA", sessionId: 1, metadata: { deviceWidth: 1280, deviceHeight: 832 } }), 10);
      return () => {};
    },
  };
  const tab = {
    cdp,
    close: async () => {},
    on() {},
    goto: async () => {},
    title: async () => "",
    url: () => "about:blank",
    send: async () => ({}),
    viewport: async () => ({ width: 1280, height: 832 }),
    screenshot: async () => {
      shots.n++;
      return Buffer.from("jpeg");
    },
  } as unknown as Tab;
  const engine: Engine = {
    cdp: cdp as unknown as Engine["cdp"],
    newTab: async () => tab,
    setCookies: async () => {},
    close: async () => {},
    onClose() {},
  };
  return { engine, shots };
}

async function watchStill(hiddenWindows: boolean) {
  const { engine, shots } = stillPage();
  const b = new Browsers({ profileDir: join(dir, String(hiddenWindows)), events, launch: async () => engine, hiddenWindows });
  const { id } = await b.openPage("chat", "about:blank");
  const frames: number[] = [];
  await b.watch(id, "conn", () => frames.push(Date.now()) > 0);
  await Bun.sleep(1500);
  await b.stop();
  return { shots: shots.n, frames: frames.length };
}

test("a window that paints: a still page costs nothing after its first picture", async () => {
  const { shots, frames } = await watchStill(false);
  // The first picture on watch, and the screencast's one frame: nothing more while nothing changes.
  expect(shots).toBe(1);
  expect(frames).toBe(2);
});

test("the Mac's hidden window (no screencast frames) still gets its screenshots", async () => {
  const { shots } = await watchStill(true);
  expect(shots).toBeGreaterThan(3);
});

// The cloud live browser as video (design §14, 2026-12-04): a connection whose app plays video and whose track the
// device took gets the page's part of the screen; anything else (no video on this server, an older app that
// rejected the track) gets JPEG frames, as does a second page while the screen streams one.
describe("watching as video", () => {
  /** `window`: where the page's window is; `moves`: whether moving it to the corner works. */
  function videoBrowsers(screen: boolean, window = { x: 0, y: 0 }, moves = true) {
    const { engine } = stillPage();
    const at = { ...window };
    const started: { region: Region; maxWidth: number }[] = [];
    const keyframes = { n: 0 };
    const stopped = { n: 0 };
    const screenVideo: ScreenVideo = {
      stream: (region, maxWidth) => {
        started.push({ region, maxWidth });
        return { width: maxWidth, height: 728, keyframe: () => void keyframes.n++, stop: () => void stopped.n++ };
      },
    };
    const page = (engine as unknown as { newTab: () => Promise<Record<string, unknown>> }).newTab;
    engine.newTab = async () => {
      const tab = await page();
      return Object.assign(tab, {
        bringToFront: async () => {},
        moveWindowToCorner: async () => {
          if (moves) Object.assign(at, { x: 0, y: 0 });
        },
        evaluate: async () => ({ x: at.x, y: at.y + 87, width: 1280, height: 832, screenWidth: 1280, screenHeight: 1024 }),
      }) as never;
    };
    const b = new Browsers({
      profileDir: join(dir, `video-${screen}`),
      events,
      launch: async () => engine,
      ...(screen ? { screenVideo } : {}),
    });
    return { b, started, keyframes, stopped };
  }
  const track = (open: boolean) => ({ open, packets: 0, sendFrame() {} });

  test("cloud server, new app: the page's part of the screen streams; opening the view again asks for a key frame", async () => {
    const { b, started, keyframes, stopped } = videoBrowsers(true);
    const { id } = await b.openPage("chat", "about:blank");
    expect(await b.watchVideo(id, "conn", track(true), 1170)).toEqual({ width: 1280, height: 832 });
    expect(started).toEqual([{ region: { x: 0, y: 87, width: 1280, height: 832 }, maxWidth: 1170 }]);
    await b.watchVideo(id, "conn", track(true), 1170);
    expect(keyframes.n).toBe(1);
    expect(started.length).toBe(1);
    // A second page while the screen streams the first: JPEG for it.
    const second = await b.openPage("chat", "about:blank");
    expect(await b.watchVideo(second.id, "other", track(true), 1170)).toBeUndefined();
    await b.unwatchConnection(id, "conn");
    expect(stopped.n).toBe(1);
    await b.stop();
  });

  // Production 2026-12-05 (Machine 810722b9507248, after a restart): Chrome's window opened at 10,10, the page ran
  // 10 pixels past the 1280-wide screen, ffmpeg refused the area every second and the live view never loaded.
  test("a window that opened away from the corner is moved there before streaming", async () => {
    const { b, started } = videoBrowsers(true, { x: 10, y: 10 });
    const { id } = await b.openPage("chat", "about:blank");
    await b.watchVideo(id, "conn", track(true), 1170);
    expect(started[0]!.region).toEqual({ x: 0, y: 87, width: 1280, height: 832 });
    await b.stop();
  });

  test("a window that can't be moved streams the part of the page that's on the screen", async () => {
    const { b, started } = videoBrowsers(true, { x: 10, y: 10 }, false);
    const { id } = await b.openPage("chat", "about:blank");
    await b.watchVideo(id, "conn", track(true), 1170);
    expect(started[0]!.region).toEqual({ x: 10, y: 97, width: 1270, height: 832 });
    await b.stop();
  });

  test("an old app (it rejected the track) and a server without video: JPEG", async () => {
    for (const [screen, open] of [
      [true, false],
      [false, true],
    ] as const) {
      const { b, started } = videoBrowsers(screen);
      const { id } = await b.openPage("chat", "about:blank");
      expect(await b.watchVideo(id, "conn", track(open), 1170)).toBeUndefined();
      expect(started).toEqual([]);
      await b.stop();
    }
  });
});

function pausing() {
  let clock = 1_000_000;
  let emit: ((f: unknown) => void) | undefined;
  const sent: string[] = [];
  /** While set, Chrome's answer to Page.stopScreencast waits for it. */
  const hold: { stop?: Promise<void> } = {};
  const cdp = {
    close() {},
    on(event: string, cb: (f: unknown) => void) {
      if (event === "Page.screencastFrame") emit = cb;
      return () => {};
    },
  };
  const tab = {
    cdp,
    close: async () => {},
    on() {},
    goto: async () => {},
    title: async () => "",
    url: () => "about:blank",
    send: async (m: string) => {
      sent.push(m);
      if (m === "Page.stopScreencast") await hold.stop;
      return {};
    },
    viewport: async () => ({ width: 1280, height: 832 }),
    screenshot: async () => Buffer.from("jpeg"),
    wheel: async () => {},
    selected: async () => false,
    typing: async () => false,
  } as unknown as Tab;
  const engine: Engine = {
    cdp: cdp as unknown as Engine["cdp"],
    newTab: async () => tab,
    setCookies: async () => {},
    close: async () => {},
    onClose() {},
  };
  const published: { type: string; browserId?: string }[] = [];
  const b = new Browsers({
    profileDir: join(dir, `pause-${Math.random()}`),
    events: { publish: (e: { type: string }) => void published.push(e) } as unknown as EventHub,
    launch: async () => engine,
    hiddenWindows: false,
    now: () => clock,
  });
  const frame = (data: string) => emit?.({ data, sessionId: 1, metadata: { deviceWidth: 1280, deviceHeight: 832 } });
  const sweep = () => (b as unknown as { sweep(): Promise<void> }).sweep();
  const paused = () => published.filter((e) => e.type === "browser.paused").map((e) => e.browserId);
  return { b, sent, frame, sweep, paused, published, hold, later: (ms: number) => (clock += ms) };
}

// A viewer that's gone quiet (a slow phone, one that left without closing): the frames it drops cost the link from
// Chrome nothing, since the next is asked for only once one is taken (asked for again every 250 ms, Chrome kept sending
// its frames at the page's pace, ~10 a second for a busy page, the same as to a viewer taking them).
test("frames nobody takes: Chrome isn't asked for more until one is taken, then the newest goes", async () => {
  const { b, sent, frame } = pausing();
  const { id } = await b.openPage("chat", "about:blank");
  let taking = false;
  const got: string[] = [];
  await b.watch(id, "conn", (f) => taking && got.push(f.data) > 0);
  const acks = () => sent.filter((m) => m === "Page.screencastFrameAck").length;
  frame("picture 1");
  frame("picture 2");
  await Bun.sleep(1000);
  expect(acks()).toBe(0);
  taking = true;
  await Bun.sleep(400);
  expect(got).toEqual(["picture 2"]);
  expect(acks()).toBe(2);
  // Taken again: as before, one ack per frame.
  frame("picture 3");
  await Bun.sleep(200);
  expect(got).toEqual(["picture 2", "picture 3"]);
  expect(acks()).toBe(3);
  await b.stop();
});

// At most 15 frames a second everywhere (owner, 2026-12-05; was 30): the cloud's video and Chrome's screencast.
test("the live view runs at 15 fps at most", async () => {
  expect(TIERS[0]).toEqual({ fps: 15, kbps: 1500 });
  for (const t of TIERS) expect(t.fps).toBeLessThanOrEqual(15);
  // Chrome's screencast sends its next frame on each ack: the acks are paced, so a busy page gets 15 a second, not 7.5.
  const { b, sent, frame } = pausing();
  const { id } = await b.openPage("chat", "about:blank");
  await b.watch(id, "conn", () => true);
  for (let i = 0; i < 30; i++) frame(`picture ${i}`);
  await Bun.sleep(1000);
  const acks = sent.filter((m) => m === "Page.screencastFrameAck").length;
  expect(acks).toBeGreaterThanOrEqual(13);
  expect(acks).toBeLessThanOrEqual(16);
  await b.stop();
});

describe("the stream's rate adapts", () => {
  test("loss steps it down, a clean link back up; a starved CPU steps it down", () => {
    const a = new Adapter();
    let t = 10_000;
    let sent = 0;
    const second = (nacked: number, lag = 0, packets = 200) => {
      for (const half of [0, 1]) {
        t += 500;
        sent += packets / 2;
        if (half && nacked) a.nacked(nacked, t);
        if (a.step(t, sent, lag)) return true;
      }
      return false;
    };
    // 10% of the packets NACKed: one step down at once, then the next only after the window.
    expect(second(20)).toBe(true);
    expect(TIERS[a.tier]).toEqual({ fps: 12, kbps: 900 });
    expect(second(20)).toBe(false);
    while (a.tier < 2) second(20);
    // Clean: back up one step after a while.
    let up = 0;
    for (let i = 0; i < 10 && !up; i++) if (second(0)) up = i + 1;
    expect(a.tier).toBe(1);
    expect(up).toBeGreaterThan(7);
    // The server's own timers late twice in a row: down, whatever the link.
    for (let i = 0; i < 5; i++) second(0, 400);
    expect(a.tier).toBeGreaterThan(1);
  });
});

// A live view nobody uses on a page that doesn't change pauses after 10 minutes (owner, 2026-12-05): the stream
// stops so the machine can rest, and the apps are told (browser.paused) to offer "Paused, tap to resume". A page
// that keeps changing (an agent at work) or a user at work never pauses; watching again resumes.
describe("a quiet live view pauses", () => {
  test("no input and no change for 10 minutes: the stream stops and the apps are told; watching again resumes", async () => {
    const { b, sent, frame, sweep, paused, later } = pausing();
    const { id } = await b.openPage("chat", "about:blank");
    let frames = 0;
    await b.watch(id, "conn", () => ++frames > 0, { pausable: true });
    frame("still");
    later(9 * 60_000);
    frame("still"); // the same picture: not a change
    await sweep();
    expect(paused()).toEqual([]);
    later(60_000);
    await sweep();
    expect(paused()).toEqual([id]);
    expect(sent).toContain("Page.stopScreencast");
    const before = frames;
    frame("still");
    expect(frames).toBe(before);
    // The user taps to resume: watched again, streaming, and a fresh 10 minutes.
    await b.watch(id, "conn", () => ++frames > 0, { pausable: true });
    frame("still");
    expect(frames).toBeGreaterThan(before);
    later(9 * 60_000);
    await sweep();
    expect(paused()).toEqual([id]);
    await b.stop();
  });

  test("a page that keeps changing (an agent at work) never pauses", async () => {
    const { b, frame, sweep, paused, later } = pausing();
    const { id } = await b.openPage("chat", "about:blank");
    await b.watch(id, "conn", () => true, { pausable: true });
    for (let i = 0; i < 30; i++) {
      frame(`picture ${i}`);
      later(60_000);
      await sweep();
    }
    expect(paused()).toEqual([]);
    await b.stop();
  });

  test("the user's input keeps it going", async () => {
    const { b, frame, sweep, paused, later } = pausing();
    const { id } = await b.openPage("chat", "about:blank");
    await b.watch(id, "conn", () => true, { pausable: true });
    frame("still");
    b.setTakenOver(id, true);
    for (let i = 0; i < 30; i++) {
      await b.input(id, { kind: "scroll", deltaY: 100 });
      later(60_000);
      await sweep();
    }
    expect(paused()).toEqual([]);
    await b.stop();
  });

  test("as video: the encoder stops after 10 still minutes; a changing picture keeps it", async () => {
    const { b, sweep, paused, later } = pausing();
    let changed: (() => void) | undefined;
    const stopped = { n: 0 };
    const screenVideo: ScreenVideo = {
      stream: (_r, maxWidth, _t, onChange) => {
        changed = onChange;
        return { width: maxWidth, height: 728, keyframe() {}, stop: () => void stopped.n++ };
      },
    };
    (b as unknown as { o: { screenVideo: ScreenVideo } }).o.screenVideo = screenVideo;
    const { id, page } = await b.openPage("chat", "about:blank");
    Object.assign(page, {
      bringToFront: async () => {},
      moveWindowToCorner: async () => {},
      evaluate: async () => ({ x: 0, y: 87, width: 1280, height: 832, screenWidth: 1280, screenHeight: 1024 }),
    });
    await b.watchVideo(id, "conn", { open: true, packets: 0, sendFrame() {} }, 1170, { pausable: true });
    for (let i = 0; i < 15; i++) {
      changed!();
      later(60_000);
      await sweep();
    }
    expect(paused()).toEqual([]);
    later(10 * 60_000);
    await sweep();
    expect(paused()).toEqual([id]);
    expect(stopped.n).toBe(1);
    await b.stop();
  });

  test("the browser list says it's paused, so an app that reconnects (or a restarted server's b1) isn't stale", async () => {
    const { b, frame, sweep, later, published } = pausing();
    const { id } = await b.openPage("chat", "about:blank");
    await b.watch(id, "conn", () => true, { pausable: true });
    expect(b.list()[0]!.paused).toBe(false);
    frame("still");
    later(10 * 60_000);
    await sweep();
    expect(b.list()[0]!.paused).toBe(true);
    const upserts = () => published.filter((e) => e.type === "browser.upserted") as unknown as { browser: { paused?: boolean } }[];
    expect(upserts().at(-1)!.browser.paused).toBe(true);
    // Watched again (a tap, on any device): no longer paused, and the apps are told.
    await b.watch(id, "conn", () => true, { pausable: true });
    expect(b.list()[0]!.paused).toBe(false);
    expect(upserts().at(-1)!.browser.paused).toBe(false);
    await b.stop();
  });

  test("an older app that can't show a pause keeps its stream, alone or with a newer app", async () => {
    const { b, frame, sweep, paused, later } = pausing();
    const { id } = await b.openPage("chat", "about:blank");
    let frames = 0;
    await b.watch(id, "old", () => ++frames > 0);
    frame("still");
    later(10 * 60_000);
    await sweep();
    expect(paused()).toEqual([]);
    await b.watch(id, "new", () => true, { pausable: true });
    later(10 * 60_000);
    await sweep();
    expect(paused()).toEqual([]);
    const before = frames;
    frame("still");
    expect(frames).toBeGreaterThan(before);
    // The old app leaves: the new one alone pauses.
    await b.unwatchConnection(id, "old");
    later(10 * 60_000);
    await sweep();
    expect(paused()).toEqual([id]);
    await b.stop();
  });

  test("a watch that comes while the stream stops isn't told it paused: it streams", async () => {
    const { b, frame, sweep, paused, later, hold } = pausing();
    const { id } = await b.openPage("chat", "about:blank");
    await b.watch(id, "conn", () => true, { pausable: true });
    frame("still");
    later(10 * 60_000);
    let release!: () => void;
    hold.stop = new Promise<void>((r) => (release = r));
    const pausing_ = sweep();
    await Bun.sleep(10);
    // The user opens the view on another device while Chrome stops the screencast.
    let frames = 0;
    const watching = b.watch(id, "phone", () => ++frames > 0, { pausable: true });
    release();
    hold.stop = undefined;
    await pausing_;
    await watching;
    expect(paused()).toEqual([]);
    expect(b.list()[0]!.paused).toBe(false);
    const before = frames;
    frame("moving");
    expect(frames).toBeGreaterThan(before);
    await b.stop();
  });
});
