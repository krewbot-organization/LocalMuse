import { dirname, join } from "node:path";
import { existsSync, mkdirSync } from "node:fs";
import type { EventHub } from "../core/events.ts";
import { logger } from "../core/log.ts";
import { lowPriority } from "../core/low-priority.ts";
import type { BrowserInfo, Cookie } from "../protocol/models.ts";
import type { VideoTrack } from "../relay/video-track.ts";
import { type Challenge, challengeOn, checkboxOf, detectChallenge, widgetLoading } from "./challenge.ts";
import { conceal, findChrome, launchChrome, reveal, type Engine } from "./chrome.ts";
import type { ScreenVideo } from "./screen-video.ts";
import { HIDDEN_WINDOWS, type Tab } from "./tab.ts";
import { connectUserChrome, type AllowResult, type PortFileReader } from "./user-chrome.ts";
import { CHROME_DATA } from "./profile-import.ts";

/** What runs the pages: KrewBot's own Chrome, a downloaded Chromium, or the user's own Chrome. */
export type BrowserEngine = "chrome" | "chromium" | "your-chrome";

const log = logger("browser");
export const MAX_BROWSERS = 5;
/** A hosted assistant's machine has 2 GB: Chrome with 5 pages filled it (2026-12-04). */
export const HOSTED_MAX_BROWSERS = 2;
export const IDLE_MS = 15 * 60_000;
/**
 * How long a page waiting on the user (an approval, a login card, a bot check) is kept: no browser is
 * left hanging. After that it closes, and the approvals still waiting on it expire with it.
 */
export const HOLD_MS = 30 * 60_000;
/**
 * A live view with no input from the user and no change on the page for this long pauses (owner, 2026-12-05): its
 * stream stops, so the machine can rest, and the apps offer to resume it. An agent at work changes the page, so
 * watching it never pauses.
 */
export const PAUSE_MS = 10 * 60_000;
/** Between two screencast frames' acks: Chrome sends the next frame on each ack, so at most 15 a second, as the cloud's video. */
const FRAME_GAP_MS = 1000 / 15;
/** The page size: a MacBook Pro screen's shape (1512×982), at a lower resolution. */
export const VIEWPORT = { width: 1280, height: 832 };

export interface Frame {
  data: string;
  width: number;
  height: number;
}

/** Sends a frame to one watcher; false when its connection is backed up (the frame is dropped). */
export type FrameSink = (f: Frame) => boolean;

interface Open {
  id: string;
  chatId: string;
  inherited?: { asker: string; unused: boolean };
  retained?: boolean;
  page: Tab;
  lastUsedAt: number;
  takenOver: boolean;
  /** When the user last handed it back: the chat's agent may go on with it in its own reply. */
  handedBackAt?: number;
  title: string;
  watchers: Map<string, FrameSink>;
  /** The last time the user did something in it, the agent used it, or its picture changed (PAUSE_MS). */
  activeAt: number;
  /** The last screencast picture sent: the next one differs when the page changed. */
  lastPicture?: string;
  /** Watchers whose app shows a paused live view (browser.watch `pausable`): only those can be paused. */
  pausable: Set<string>;
  /** Its live view paused (browser.paused), until someone watches it again: the apps read it from BrowserInfo. */
  paused: boolean;
  /** The connection watching it as video (the screen streams one page at a time), and how to stop that. */
  video?: { watcherId: string; keyframe(): void; stop(): void };
  /** The screencast running, or its start in progress (stops listening when resolved). */
  cdp?: Promise<() => void>;
  /** A stop of the screencast in progress: a new start waits for it (Chromium refuses a second start). */
  stopping?: Promise<void>;
  /** Kept open until then: it waits on the user (a login or "show me" card, a queued approval). */
  returnedUntil?: number;
  /** A login, a handoff and several approvals can be pending together. */
  holds?: Map<string, { until: number; pending?: () => boolean }>;

  /** A bot check the user is solving: the browser hands itself back once it's gone. */
  challenge?: string;
  /** The task is done, but the user was watching it: it closes when they stop. */
  finished?: boolean;
  /** The agent kept it open past its turn's end (browser_keep_open), and why: decided again at the next turn's end. */
  keep?: string;
  /** Its "I need you in the browser" cards still open (message ids): done once the user hands it back. */
  cards?: string[];
  /** A browser card can get a chat reply before the user ever takes control. */
  shown?: { asker: string; until: number; replied: boolean };
  /** While the user has it: what they did (counts only, never what they typed), for the log and the agent. */
  use?: { since: number; clicks: number; keys: number; chars: number };
  /** The user's input still landing: the next waits for it (the apps send without waiting for replies). */
  inputs?: Promise<unknown>;
}

export interface BrowsersOptions {
  asker?: (chatId: string) => string;
  endedWorker?: (chatId: string) => boolean;
  /** The persistent Chromium profile (cookies shared by every browser and kept). */
  profileDir: string;
  events: EventHub;
  /** Which engine runs the pages (settings.json browser.engine); read at each launch. Default: chrome. */
  engine?: () => BrowserEngine;
  /** For the your-chrome engine: Chrome's data folder, and the profile to work in (absent: Chrome's default). */
  chromeData?: string;
  /** your-chrome: the profile a page opens in (from its URL); absent: the one Chrome opened with. */
  chromeProfile?: (url?: string) => string | undefined;
  /** Chrome is asking the user to Allow KrewBot (your-chrome engine), for a browser this chat opens. */
  onAwaitingAllow?: (chatId: string) => void;
  /** Chrome's DevToolsActivePort, read by the Mac app when macOS blocks the server from Chrome's folder. */
  readPortFile?: PortFileReader;
  /** Clicks Allow on Chrome's "Allow remote debugging?" (your-chrome engine; default: System Events). */
  approveAllow?: () => Promise<AllowResult>;
  /** Chrome's own sandbox (default on). Off where it can't work (chromeSandboxWorks). */
  chromeSandbox?: boolean;
  /** KrewBot's Chrome's DevTools port for the next launch, which the agent's sandbox closes (default: Chrome picks one). */
  debugPort?: () => number;
  /** Starts the browser; tests may pass their own. */
  launch?: (profileDir: string) => Promise<Engine>;
  /** A browser closed (by anyone, for any reason): what waited on it can't happen any more. */
  onClosed?: (id: string, chatId: string) => void;
  /** The server's own ports on this machine: pages can never reach them. */
  blockedPorts?: () => number[];
  now?: () => number;
  idleMs?: number;
  /** A live view this quiet pauses (default PAUSE_MS). */
  pauseMs?: number;
  /** A hosted assistant: at most HOSTED_MAX_BROWSERS at once. */
  hosted?: () => boolean;
  /** A bot check the user solved is gone: the agent is told and carries on. */
  /** `card`: the bot check's "I need you in the browser" card (its person's: security #15). */
  onChallengeCleared?: (b: BrowserInfo, card?: string) => void;
  /** A bot check nobody solved closed with its hold: the agent is told, to tell the user. */
  onChallengeExpired?: (b: BrowserInfo, card?: string) => void;
  /** The user gave the browser back: its "I need you in the browser" cards (message ids) are done. */
  onCardsDone?: (messageIds: string[]) => void;
  /** How often a bot check is looked at while the user solves it. */
  challengePollMs?: number;
  /**
   * The clipboard of the computer Chrome runs on (the Mac): its change count, and its text when the count
   * isn't `since`. A site's copy button that uses navigator.clipboard writes there without an event the
   * page's isolated world could see; this brings it to the iPhone.
   */
  pasteboard?: (since?: number) => Promise<{ count: number; text?: string }>;
  /** How long a bot check that may pass by itself ("Just a moment…") is waited out before the user is asked. */
  challengeSettleMs?: number;
  /**
   * Before KrewBot clicks a captcha's "I'm human" checkbox, how long the widget gets to pass by itself
   * (most do in 1–2 s; a click before that can look like a bot), and how long it gets after the click
   * (reCAPTCHA in the person's own Chrome took 13–15 s to pass, seen live).
   */
  checkboxWaitMs?: { before: number; after: number };
  /** Brings a page's window up for the user; tests pass their own. */
  reveal?: (page: Tab) => Promise<void>;
  /** KrewBot's windows are hidden and paint nothing (a Mac); tests pass their own. */
  hiddenWindows?: boolean;
  /** The screen the browser is on, as video (a hosted server): watchers whose connection has a video track get it. */
  screenVideo?: ScreenVideo;
  severeThrottle?: () => boolean;
  /**
   * A hosted assistant's browser machine (browser-machine.ts): asked once per session, when the engine starts, whether
   * this session runs there (an engine) or here (undefined); a session never moves. `local` wraps the engine
   * started here. It throws when the session may run neither there nor here (the action fails; the next one asks again).
   */
  machine?: { open(): Promise<Engine | undefined>; local(engine: Engine): Engine; shouldSwitch?(): boolean };
}

/**
 * The browsers (design §14, decisions of 2026-11-07): one Chromium, with a real window, with a persistent profile;
 * each "browser" is a page in it, tied to the chat that opened it. At most 5 (hosted: 2); idle ones close after
 * 15 minutes unless they wait on the user. The user can watch one live (a CDP screencast) and take it
 * over, which pauses the agent. Chromium itself shuts down when no page is open.
 */
export class Browsers {
  private context: Promise<Engine> | undefined;
  private open = new Map<string, Open>();
  /** Pages where KrewBot already clicked a captcha's checkbox, by address: never twice. */
  private checkboxClicked = new WeakMap<Tab, Set<string>>();
  /** Notes for the agent's next turn in a chat (browsers handed back with a message). */
  private notes = new Map<string, string[]>();
  /** Opens in progress (they count against the limit). */
  private opening = 0;
  /** An idle sweep is running: the next one is skipped (a page's close can take a minute). */
  private sweeping = false;
  /** The engine shutting down after the last page closed; a new launch waits for it. */
  private stopping?: Promise<void>;
  private counter = 0;
  private restart?: { turnId: string; chatId: string; id?: string };
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly now: () => number;

  constructor(private readonly o: BrowsersOptions) {
    this.now = o.now ?? Date.now;
  }

  /** The engine that runs the pages now (settings.json browser.engine). */
  get engine(): BrowserEngine {
    return this.o.engine?.() ?? "chrome";
  }

  start(): void {
    // A throw here would be an unhandled rejection: the process would exit.
    this.timer = setInterval(() => void this.sweep().catch((err) => log.warn("browser sweep failed", { error: String(err) })), 60_000);
  }

  async stop(): Promise<void> {
    clearInterval(this.timer);
    const ctx = this.context;
    this.context = undefined;
    const pages = [...this.open.values()].map((b) => b.page);
    this.open.clear();
    if (!ctx) return;
    const engine = await ctx.catch(() => undefined);
    // In the user's own Chrome our windows would outlive us (and Chrome can bring a leftover one up,
    // e.g. to show its Allow prompt): close them. KrewBot's own Chrome quits with them.
    if (engine?.shared) await Promise.race([Promise.all(pages.map((p) => p.close().catch(() => {}))), Bun.sleep(2000)]);
    await engine?.close().catch(() => {});
  }

  /**
   * Runs `change` with Chromium stopped, e.g. to replace its profile. Refused while a browser is open; a
   * browser opened meanwhile waits for it.
   */
  async withEngineStopped<T>(change: () => T | Promise<T>): Promise<T> {
    if (this.open.size || this.opening) throw new Error("Close the open browsers first");
    const ctx = this.context;
    this.context = undefined;
    const before = this.stopping;
    const run = (async () => {
      await before;
      await (await ctx?.catch(() => undefined))?.close().catch(() => {});
      return change();
    })();
    const stopping = run.then(
      () => {},
      () => {},
    );
    this.stopping = stopping;
    try {
      return await run;
    } finally {
      if (this.stopping === stopping) this.stopping = undefined;
    }
  }

  /**
   * The engine setting changed: the open browsers close and the engine stops, even one that's kept
   * alive (the user's own Chrome), so nothing goes on in the browser the user just switched away from.
   * The next open starts the new one.
   */
  async switchEngine(): Promise<void> {
    for (const id of [...this.open.keys()]) await this.close(id);
    const ctx = this.context;
    this.context = undefined;
    if (!ctx) return;
    log.info("browser engine changed: stopping the old one");
    const before = this.stopping;
    const stopping = (async () => {
      await before;
      await (await ctx.catch(() => undefined))?.close().catch(() => {});
    })();
    this.stopping = stopping;
    await stopping;
    if (this.stopping === stopping) this.stopping = undefined;
  }

  /** Cookies from the user's own browser (imported by the Mac app), into the shared profile. */
  async addCookies(cookies: Cookie[]): Promise<number> {
    const now = Date.now() / 1000;
    const live = cookies.filter((c) => c.domain && c.path && (c.expires === -1 || c.expires > now));
    if (live.length) await (await this.ctx()).setCookies(live);
    return live.length;
  }

  /** The site's cookies in the browser, by name and lifetime only (is it signed in already?). */
  async cookieNames(site: string): Promise<{ name: string; expires: number; persistent: boolean; httpOnly: boolean }[]> {
    const { cookies } = await (
      await this.ctx()
    ).cdp.send<{
      cookies: { name: string; domain: string; expires: number; session: boolean; httpOnly: boolean }[];
    }>("Storage.getCookies");
    // CDP's times are seconds since 1970; the check takes Chrome's (microseconds since 1601).
    return cookies
      .filter((c) => {
        const d = c.domain.replace(/^\./, "");
        return d === site || d.endsWith(`.${site}`);
      })
      .map((c) => ({
        name: c.name,
        expires: (c.expires * 1000 + 11_644_473_600_000) * 1000,
        persistent: !c.session,
        httpOnly: c.httpOnly,
      }));
  }

  /** How many browsers may be open at once, across all chats and workers. */
  get max(): number {
    return this.o.hosted?.() ? HOSTED_MAX_BROWSERS : MAX_BROWSERS;
  }

  /** Only pages that survived turn cleanup can move. A late close must never republish a dead tab. */
  inherit(workerId: string, parent: string, asker: string): void {
    for (const b of this.open.values()) {
      if (b.chatId !== workerId || !b.retained) continue;
      b.chatId = parent;
      b.inherited = { asker, unused: true };
      this.publish(b);
    }
  }

  private accessible(b: Open, chatId: string): boolean {
    return b.chatId === chatId && (!b.inherited || b.inherited.asker === this.o.asker?.(chatId));
  }

  inheritedBy(id: string, chatId: string): boolean {
    const b = this.open.get(id);
    return !!b?.inherited && this.accessible(b, chatId);
  }

  /** A message is context, never a click, a credential transfer or an approval. */
  shownForMessage(chatId: string, asker: string): string[] {
    const notes: string[] = [];
    for (const b of this.open.values()) {
      if (
        b.chatId !== chatId ||
        !b.shown ||
        b.shown.asker !== asker ||
        b.shown.until <= this.now() ||
        b.takenOver ||
        b.challenge ||
        (b.inherited && b.inherited.asker !== asker)
      )
        continue;
      b.shown.replied = true;
      notes.push(
        `Browser ${b.id} is still open. If this reply concerns it, take a fresh snapshot and continue there. No Hand back tap is needed. The message alone proves no step was completed.`,
      );
    }
    return notes;
  }

  canContinueShown(id: string, chatId: string): boolean {
    const b = this.open.get(id);
    return (
      !!b?.shown?.replied &&
      b.shown.until > this.now() &&
      !b.challenge &&
      !b.takenOver &&
      this.accessible(b, chatId) &&
      b.shown.asker === (this.o.asker?.(chatId) ?? "")
    );
  }

  inheritedAsker(id: string): string | undefined {
    return this.open.get(id)?.inherited?.asker;
  }

  list(chatId?: string): BrowserInfo[] {
    return [...this.open.values()].filter((b) => !chatId || this.accessible(b, chatId)).map((b) => this.info(b));
  }

  async openPage(chatId: string, url: string): Promise<{ id: string; page: Tab }> {
    // A user closing the last page and opening another can beat the next idle sweep.
    // Reconsider placement now, but never interrupt another page or an open already in flight.
    if (this.context && !this.open.size && !this.opening && this.engine !== "your-chrome" && this.o.machine?.shouldSwitch?.())
      await this.stopIfUnused();
    if (this.open.size + this.opening >= this.max) {
      // All taken by other chats: no waiting (an engine cuts a tool call off after a minute), the person decides.
      throw new Error(
        this.list(chatId).length
          ? `${this.max} browsers are open already; close one first (browser_close), or ask the user to.`
          : "The assistant's browsers are all busy with other tasks right now. Tell the user, and ask what they'd like: try again later, carry on without a browser, or, if they agree, schedule a retry (create_schedule).",
      );
    }
    this.opening++;
    let page: Tab;
    try {
      page = await (await this.ctx(chatId)).newTab(() => this.o.blockedPorts?.() ?? [], url);
    } finally {
      this.opening--;
    }
    // The worker may have finished while Chrome started. Never register a late orphan.
    if (this.o.endedWorker?.(chatId)) {
      await page.close().catch(() => page.cdp.close());
      throw new Error("This worker has already finished.");
    }
    // A new tab comes up in front: the page streamed as video stays in front (the stream is that part of the screen).
    for (const o of this.open.values()) if (o.video) void o.page.bringToFront();
    const id = `b${++this.counter}`;
    const b: Open = {
      id,
      chatId,
      page,
      lastUsedAt: this.now(),
      activeAt: this.now(),
      takenOver: false,
      title: "",
      watchers: new Map(),
      pausable: new Set(),
      paused: false,
    };
    this.open.set(id, b);
    if (this.restart?.chatId === chatId) delete this.restart.id;
    page.on("close", () => this.forget(id));
    const refresh = () =>
      void page
        .title()
        .then((t) => {
          b.title = t;
          this.publish(b);
        })
        .catch(() => {});
    page.on("navigated", refresh);
    page.on("load", refresh);
    try {
      await page.goto(url, 30_000);
    } catch (err) {
      log.info("open: navigation failed", { id, error: String(err) });
    }
    b.title = await page.title().catch(() => "");
    this.publish(b);
    return { id, page };
  }

  /** Close at a completed tool call. Only the agent's next browser_open starts a new session. */
  async closeForMigration(id: string, chatId: string, turnId: string, page: Tab, alone: () => boolean): Promise<boolean> {
    const b = this.open.get(id);
    const eligible = () =>
      b &&
      b.page === page &&
      this.open.get(id) === b &&
      b.chatId === chatId &&
      this.restart?.turnId !== turnId &&
      this.o.severeThrottle?.() &&
      this.engine !== "your-chrome" &&
      this.o.machine?.shouldSwitch?.() &&
      this.open.size === 1 &&
      !this.opening &&
      alone() &&
      !b.takenOver &&
      !b.challenge &&
      !b.cards?.length &&
      !page.secretTyped &&
      !this.held(b);
    if (!eligible()) return false;
    const url = page.url();
    if (!/^https?:/.test(url)) return false;
    // Leave interactive pages alone when closing would discard an edit.
    const safe = await page
      .evaluate(() => {
        if (
          document.readyState !== "complete" ||
          document.querySelector(
            "input[type=password], iframe, dialog[open], [role=dialog], [contenteditable]:not([contenteditable=false])",
          )
        )
          return false;
        for (const el of document.querySelectorAll("*")) {
          if (el.shadowRoot) return false;
          if (el instanceof HTMLInputElement && (el.checked !== el.defaultChecked || el.value !== el.defaultValue)) return false;
          if (el instanceof HTMLTextAreaElement && el.value !== el.defaultValue) return false;
          if (el instanceof HTMLSelectElement) {
            const implicit = !el.multiple && el.size <= 1 && !Array.from(el.options).some((o) => o.defaultSelected);
            if (implicit ? el.selectedIndex !== 0 : Array.from(el.options).some((o) => o.selected !== o.defaultSelected)) return false;
          }
        }
        return true;
      })
      .catch(() => false);
    if (!safe || page.url() !== url || !eligible()) return false;
    this.restart = { turnId, chatId, id };
    await this.close(id);
    await this.stopIfUnused();
    return true;
  }

  needsReopen(chatId: string, turnId: string, id?: string): boolean {
    const r = this.restart;
    return !!r && r.chatId === chatId && r.turnId === turnId && !!r.id && (!id || r.id === id) && !this.list(chatId).length;
  }

  /** The page behind a browser id, for the agent in that chat. Throws with a message for the agent. */
  forAgent(id: string, chatId: string): Tab {
    const b = this.open.get(id);
    if (!b || !this.accessible(b, chatId))
      throw new Error(
        `There's no browser ${id} in this chat. Open browsers: ${
          this.list(chatId)
            .map((x) => x.id)
            .join(", ") || "none"
        }. A browser closes when you answer unless you kept it open (browser_keep_open), and one kept or waiting on the user closes after 15 minutes unused (waiting on the user: 30), even if the user still sees it on a screen: tell them it closed, and open the page again if the task still needs it.`,
      );
    if (b.takenOver) throw new Error(`The user is using browser ${id} right now. Wait until they hand it back; you'll be told.`);
    b.lastUsedAt = this.now();
    b.activeAt = this.now();
    b.returnedUntil = undefined;
    if (b.inherited) b.inherited.unused = false;
    b.retained = false;
    b.finished = false;
    return b.page;
  }

  /** The page for the user's own actions (live view, login cards). */
  forUser(id: string): Tab {
    const b = this.open.get(id);
    if (!b) throw new Error("That browser is closed");
    b.lastUsedAt = this.now();
    return b.page;
  }

  private held(b: Open, now = this.now()): boolean {
    if ((b.returnedUntil ?? 0) > now) return true;
    if (!b.holds) return false;
    for (const [key, h] of b.holds) {
      if (h.until <= now || (h.pending && !h.pending())) b.holds.delete(key);
    }
    return b.holds.size > 0;
  }

  /** Reading the page doesn't resolve a login, handoff or pending approval. */
  hold(id: string, cardMessageId?: string, key = cardMessageId ? "handoff" : "login", pending?: () => boolean): void {
    const b = this.open.get(id);
    if (!b) return;
    (b.holds ??= new Map()).set(key, { until: this.now() + HOLD_MS, pending });
    if (cardMessageId) {
      (b.cards ??= []).push(cardMessageId);
      b.shown = { asker: this.o.asker?.(b.chatId) ?? "", until: this.now() + HOLD_MS, replied: false };
    }
  }

  /** The agent keeps the page open past its turn's end, for a reason (the user will likely look at it, the task goes on there). */
  /** The user has one of the chat's browsers, or handed one back in the last half hour: its agent goes on with it. */
  userHadOne(chatId: string): boolean {
    const since = this.now() - 30 * 60_000;
    return [...this.open.values()].some((b) => this.accessible(b, chatId) && (b.takenOver || (b.handedBackAt ?? 0) > since));
  }

  keepOpen(id: string, chatId: string, reason: string): void {
    this.forAgent(id, chatId);
    this.open.get(id)!.keep = reason;
    log.info("the agent kept a browser open", { id, chatId });
  }

  completeHold(id: string, key: string): void {
    const b = this.open.get(id);
    const hold = b?.holds?.get(key);
    if (!b || !hold) return;
    b.returnedUntil = Math.max(b.returnedUntil ?? 0, hold.until);
    this.release(id, key);
  }

  release(id: string, key = "login"): void {
    this.open.get(id)?.holds?.delete(key);
  }

  get(id: string): BrowserInfo | undefined {
    const b = this.open.get(id);
    return b ? this.info(b) : undefined;
  }

  async close(id: string): Promise<void> {
    const b = this.open.get(id);
    if (!b) return;
    // A Chrome that can't close a page within a minute is frozen: its connection goes, which ends it and all its
    // processes (chrome.ts) and forgets its pages, rather than forgetting this one with its memory still held.
    await b.page.close().catch(() => b.page.cdp.close());
    this.forget(id);
  }

  /**
   * The chat's turn is over (its reply is sent): its browsers are done and close, except those the agent kept open
   * (browser_keep_open, decided again at the next turn's end) and those waiting on the user (a bot check, the user
   * using it, a login or approval card; `waitingOnUser` names those with a card still open in the chat). Those close
   * once the task is picked up and finished, or when they expire. With none left, the engine stops (on a hosted
   * assistant that ends the browser machine's session). Returns the ids closed.
   */
  async closeFinished(chatId: string, waitingOnUser: (id: string) => boolean = () => false): Promise<string[]> {
    const now = this.now();
    const done = [...this.open.values()].filter((b) => {
      if (!this.accessible(b, chatId)) return false;
      if (b.shown?.replied && b.shown.asker === (this.o.asker?.(chatId) ?? "")) b.shown.replied = false;
      if (b.inherited?.unused) return false;
      const kept = b.keep !== undefined;
      b.keep = undefined;
      const done = !kept && !b.takenOver && !b.challenge && !this.held(b, now) && !waitingOnUser(b.id);
      b.retained = !done || watched(b);
      return done;
    });
    // One the user is watching doesn't go blank under them: it closes when they stop watching.
    for (const b of done) if (watched(b)) b.finished = true;
    const closing = done.filter((b) => !watched(b));
    for (const b of closing) await this.close(b.id);
    if (closing.length) log.info("closed the finished task's browsers", { chatId, ids: closing.map((b) => b.id) });
    await this.stopIfUnused();
    return closing.map((b) => b.id);
  }

  private async closeIfFinished(b: Open): Promise<void> {
    if (!b.finished || watched(b) || b.takenOver || b.challenge || this.held(b)) return;
    await this.close(b.id);
    await this.stopIfUnused();
  }

  setTakenOver(id: string, takenOver: boolean): BrowserInfo {
    const b = this.open.get(id);
    if (!b) throw new Error("That browser is closed");
    if (takenOver) b.shown = undefined;
    if (takenOver && !b.takenOver) {
      b.use = { since: this.now(), clicks: 0, keys: 0, chars: 0 };
      log.info("the user took over a browser", { id, chatId: b.chatId });
    }
    const revealed = !takenOver && b.challenge !== undefined;
    if (!takenOver && b.takenOver && b.cards?.length) {
      this.o.onCardsDone?.(b.cards);
      b.cards = undefined;
    }
    if (!takenOver && b.takenOver) {
      b.use = undefined;
      this.completeHold(id, "handoff");
    }
    b.takenOver = takenOver;
    if (!takenOver) b.challenge = undefined;
    b.lastUsedAt = this.now();
    b.activeAt = this.now();
    this.publish(b);
    // The user is done with the window brought up for them: it goes back into hiding. In the user's own
    // Chrome only that window (minimized): hiding the app would hide their windows too.
    if (revealed)
      void this.context
        ?.then((e) => (e.shared ? b.page.minimizeWindow() : [...this.open.values()].some((x) => x.challenge) ? undefined : conceal(e.pid)))
        .catch(() => {});
    return this.info(b);
  }

  /**
   * The user gives the browser back to the agent, with the button (`button`) or by sending a chat message
   * (`message`). Returns what the agent is told: where the page is and what the user did there.
   */
  handBack(id: string, how: "button" | "message"): { browser: BrowserInfo; note: string } {
    const use = this.open.get(id)?.use;
    const handed = this.open.get(id);
    if (handed) handed.handedBackAt = this.now();
    const browser = this.setTakenOver(id, false);
    const u = use ?? { since: this.now(), clicks: 0, keys: 0, chars: 0 };
    log.info("the user handed a browser back", {
      id,
      how,
      seconds: Math.round((this.now() - u.since) / 1000),
      clicks: u.clicks,
      keys: u.keys,
      chars: u.chars,
    });
    const did = [
      u.clicks && `clicked ${u.clicks} time${u.clicks > 1 ? "s" : ""}`,
      u.chars && `typed ${u.chars} character${u.chars > 1 ? "s" : ""}`,
      u.keys && `pressed ${u.keys} key${u.keys > 1 ? "s" : ""}`,
    ].filter(Boolean);
    return {
      browser,
      note: `The user handed browser ${id} back (now at ${browser.url}; ${did.length ? `they ${did.join(", ")}` : "they didn't use it"}).`,
    };
  }

  /**
   * The user sent a chat message while using one of this chat's browsers: that hands it back (a bot check
   * hands itself back once solved). The notes for the agent come with the message's turn (`takeAgentNotes`).
   */
  handBackForMessage(chatId: string, asker?: string): void {
    const shown = this.shownForMessage(chatId, asker ?? this.o.asker?.(chatId) ?? "");
    if (shown.length) this.notes.set(chatId, [...(this.notes.get(chatId) ?? []), ...shown]);
    for (const b of this.open.values())
      if (b.chatId === chatId && (!b.inherited || b.inherited.asker === (asker ?? this.o.asker?.(chatId))) && b.takenOver && !b.challenge) {
        const notes = this.notes.get(chatId) ?? [];
        notes.push(
          `${this.handBack(b.id, "message").note} They did so by sending the message below; take a fresh snapshot before using it.`,
        );
        this.notes.set(chatId, notes);
      }
  }

  /** What the agent should know about this chat's browsers before its next turn (once). */
  takeAgentNotes(chatId: string): string[] {
    const notes = this.notes.get(chatId) ?? [];
    this.notes.delete(chatId);
    return notes;
  }

  /**
   * The bot check on a page, if any, after what KrewBot does by itself: one that usually passes on its
   * own ("Just a moment…") is looked at every second for up to 15 seconds; a captcha that only shows its
   * "I'm human" checkbox gets one click on it, once per page (decisions of 2026-11-16). Only what's still
   * there after that matters. Image puzzles are never touched: they're the user's.
   */
  async challengeLeft(page: Tab): Promise<Challenge | undefined> {
    const waitWhile = async (still: (c: Challenge) => boolean, ms: number) => {
      // Wall-clock time: a test's frozen clock mustn't make this wait forever.
      const until = Date.now() + ms;
      let found = await challengeOn(page);
      while (found && still(found) && Date.now() < until) {
        await Bun.sleep(Math.min(1_000, this.o.challengePollMs ?? 1_000));
        await page.waitForLoad("domcontentloaded", 5_000).catch(() => {});
        found = await challengeOn(page);
      }
      return found;
    };
    // A widget still drawing itself gets up to 4 s to show up before the page counts as having none.
    for (let i = 0; i < 8 && (await widgetLoading(page)); i++) await Bun.sleep(500);
    const first = await challengeOn(page);
    let found = await waitWhile((c) => c.kind === "passes", this.o.challengeSettleMs ?? 15_000);
    if (first?.kind === "passes" && !found) log.info("bot check: passed by itself", { vendor: first.vendor, url: page.url() });
    if (!found || found.kind === "block") return found;
    const wait = this.o.checkboxWaitMs ?? { before: 3_000, after: 15_000 };
    const clicked = this.checkboxClicked.get(page) ?? new Set<string>();
    // Checkbox widgets, and an interstitial that didn't pass by itself: Cloudflare's then shows its Turnstile
    // checkbox (seen live). Other captchas (press and hold, puzzles) go to the user at once.
    if (clicked.has(page.url()) || (found.kind === "user" && !/^(Cloudflare Turnstile|reCAPTCHA|hCaptcha)$/.test(found.vendor)))
      return found;
    // A checkbox widget gets its 3 s to pass by itself; meanwhile its frame finishes loading (reCAPTCHA's
    // shows up before its checkbox can be found).
    const until = Date.now() + wait.before;
    let box: { x: number; y: number } | undefined;
    while (Date.now() < until) {
      await Bun.sleep(Math.min(500, this.o.challengePollMs ?? 500));
      found = await challengeOn(page);
      if (!found || found.kind === "block") return found;
      box = await checkboxOf(page);
    }
    if (!box) return found;
    clicked.add(page.url());
    this.checkboxClicked.set(page, clicked);
    log.info('bot check: clicking its "I\'m human" checkbox once', { vendor: found!.vendor, url: page.url() });
    // Over from the side, as a hand would, then the click.
    await page.mouse("move", box.x - 60, box.y + 18).catch(() => {});
    await Bun.sleep(120);
    await page.mouse("move", box.x, box.y).catch(() => {});
    await page.mouse("click", box.x, box.y).catch(() => {});
    found = await waitWhile(() => true, wait.after);
    if (found) log.info("bot check: still there after the click; asking the user", { url: page.url() });
    return found;
  }

  /** Whether KrewBot already clicked this page's captcha checkbox itself: the agent then gets no try. */
  clickedCheckbox(page: Tab): boolean {
    return this.checkboxClicked.get(page)?.has(page.url()) ?? false;
  }

  /**
   * A bot check is showing: the agent is paused (as if the user took the browser over), the page is
   * kept, and Chrome's window comes up for the user to solve it. Once the check has been gone for two
   * looks in a row, the browser is handed back and the agent told (onChallengeCleared).
   */
  async pauseForChallenge(id: string, vendor: string): Promise<void> {
    const b = this.open.get(id);
    if (!b || b.challenge) return;
    b.challenge = vendor;
    b.takenOver = true;
    this.hold(id, undefined, "handoff");
    this.publish(b);
    log.info("bot check: waiting on the user", { id, vendor, url: b.page.url() });
    await (this.o.reveal ?? (async (t: Tab) => reveal(t, (await this.context)?.pid)))(b.page).catch((err) =>
      log.warn("couldn't bring the browser up", { id, error: String(err) }),
    );
    let clear = 0;
    let looking = false;
    const timer = setInterval(() => {
      if (looking) return;
      looking = true;
      void (async () => {
        // Closed, or handed back by the user meanwhile.
        if (this.open.get(id) !== b || b.challenge !== vendor) return clearInterval(timer);
        await b.page.waitForLoad("domcontentloaded", 5_000).catch(() => {});
        clear = (await detectChallenge(b.page)) ? 0 : clear + 1;
        if (clear < 2 || b.challenge !== vendor) return;
        clearInterval(timer);
        log.info("bot check: solved", { id, url: b.page.url() });
        const card = b.cards?.at(-1);
        this.o.onChallengeCleared?.(this.setTakenOver(id, false), card);
      })().finally(() => (looking = false));
    }, this.o.challengePollMs ?? 2_000);
  }

  /**
   * The user's own input while they've taken the browser over, one after another in the order it came: the apps
   * send each at once without waiting for the reply to the last (design §14, 2026-12-04).
   */
  input(id: string, p: Parameters<Browsers["inputNow"]>[1]): ReturnType<Browsers["inputNow"]> {
    const b = this.open.get(id);
    if (!b) return Promise.reject(new Error("That browser is closed"));
    const run = (b.inputs ?? Promise.resolve()).then(() => this.inputNow(id, p));
    b.inputs = run.catch(() => {});
    return run;
  }

  private async inputNow(
    id: string,
    p: {
      kind: "click" | "down" | "move" | "up" | "scroll" | "key" | "text" | "copy" | "cut" | "paste" | "selectAll" | "word";
      x?: number;
      y?: number;
      clicks?: number;
      deltaY?: number;
      key?: string;
      text?: string;
    },
  ): Promise<{ typing?: boolean; selected?: boolean; copied?: string }> {
    const b = this.open.get(id);
    if (!b) throw new Error("That browser is closed");
    if (!b.takenOver) throw new Error("Take over the browser first");
    b.lastUsedAt = this.now();
    b.activeAt = this.now();
    const page = b.page;
    const use = (b.use ??= { since: this.now(), clicks: 0, keys: 0, chars: 0 });
    if (p.kind === "key" || p.kind === "text" || p.kind === "paste") {
      if (!use.keys && !use.chars) log.info("the user is typing in a browser", { id });
      if (p.kind === "key") use.keys++;
      else use.chars += p.text?.length ?? 0;
    } else if (p.kind === "click" || p.kind === "down") use.clicks++;
    const at = p.x !== undefined && p.y !== undefined;
    // What the input may copy: the user's Copy or Cut, or a click or key on the site's own copy button.
    const copies = ["click", "up", "key", "copy", "cut"].includes(p.kind);
    const board = copies && this.o.pasteboard ? await this.o.pasteboard().catch(() => undefined) : undefined;
    if (copies) await page.watchCopies();
    let selected: boolean | undefined;
    // down…up: a press and hold (Press & Hold checks), with moves in between a drag (slider captchas).
    if (["click", "down", "move", "up"].includes(p.kind) && at)
      await page.mouse(p.kind as "click" | "down" | "move" | "up", p.x!, p.y!, p.clicks);
    else if (p.kind === "scroll") await page.wheel(p.deltaY ?? 0, p.x !== undefined && p.y !== undefined ? { x: p.x, y: p.y } : undefined);
    else if (p.kind === "key" && p.key) await page.press(p.key);
    else if (p.kind === "text" && p.text) await page.type(p.text);
    else if (p.kind === "paste" && p.text) await page.paste(p.text);
    else if (p.kind === "copy" || p.kind === "cut" || p.kind === "selectAll") await page.edit(p.kind);
    else if (p.kind === "word" && at) selected = await page.selectWordAt(p.x!, p.y!);
    else throw new Error("Missing input fields");
    let copied = copies ? await page.copied() : undefined;
    if (copies && !copied && board && this.o.pasteboard) copied = (await this.o.pasteboard(board.count).catch(() => undefined))?.text;
    // Only how much: what the user copies is theirs, never logged or seen by the assistant.
    if (copied) log.info("the user copied from a browser", { id, chars: copied.length });
    // What the user does can change the page's title without a load: the apps show the new one.
    void page
      .title()
      .then((t) => {
        if (t === b.title) return;
        b.title = t;
        this.publish(b);
      })
      .catch(() => {});
    // After a tap, whether the page now takes typing (the iPhone shows its keyboard only then), and whether
    // something is selected (its Copy menu).
    if (["click", "up", "selectAll"].includes(p.kind)) selected = await page.selected().catch(() => false);
    const typing = p.kind === "click" || p.kind === "up" ? await page.typing().catch(() => false) : undefined;
    return { ...(typing !== undefined ? { typing } : {}), ...(selected !== undefined ? { selected } : {}), ...(copied ? { copied } : {}) };
  }

  /**
   * Starts sending this watcher screencast frames; returns a function that stops. Frames are acked to
   * Chromium only once a watcher took one, so a slow connection slows the screencast down instead of
   * piling frames up.
   */
  async watch(id: string, watcherId: string, send: FrameSink, opts: { pausable?: boolean } = {}): Promise<() => void> {
    const b = this.open.get(id);
    if (!b) throw new Error("That browser is closed");
    this.resume(b, watcherId, opts.pausable);
    b.watchers.set(watcherId, send);
    // A viewer that left and came back at once: its stop may still be on its way to Chromium.
    if (!b.cdp) b.cdp = (b.stopping ?? Promise.resolve()).then(() => this.startScreencast(b));
    try {
      await b.cdp;
    } catch (err) {
      b.cdp = undefined;
      b.watchers.delete(watcherId);
      throw err;
    }
    // The last watcher may have left while it started.
    if (!b.watchers.size) await this.stopScreencast(b);
    // A first frame now, so the viewer isn't blank on a page that doesn't change.
    const shot = await b.page.screenshot(50).catch(() => undefined);
    const size = await b.page.viewport().catch(() => VIEWPORT);
    if (shot && b.watchers.has(watcherId)) send({ data: shot.toString("base64"), width: size.width, height: size.height });
    return () => void this.unwatch(id, watcherId);
  }

  /**
   * Streams the page to a connection's video track instead (design §14, 2026-12-04): a hosted server's screen,
   * one page at a time, brought to the front. The page's size, or undefined when it can't (no video here, the
   * device didn't take the track, the screen streams another page): the watcher then gets JPEG frames (`watch`).
   * Watched again on the same connection: a fresh key frame (the app opened the live view).
   */
  async watchVideo(
    id: string,
    watcherId: string,
    track: VideoTrack,
    maxWidth: number,
    opts: { pausable?: boolean } = {},
  ): Promise<{ width: number; height: number } | undefined> {
    const b = this.open.get(id);
    if (!b) throw new Error("That browser is closed");
    const screenVideo = (await this.context?.catch(() => undefined))?.screenVideo ?? this.o.screenVideo;
    if (!screenVideo || !track.open) return undefined;
    this.resume(b, watcherId, opts.pausable);
    if (b.video?.watcherId === watcherId) b.video.keyframe();
    else if ([...this.open.values()].some((o) => o.video)) return undefined;
    else {
      await b.page.bringToFront();
      await b.page.moveWindowToCorner();
      const r = await b.page.evaluate(() => ({
        x: screenX,
        y: screenY + outerHeight - innerHeight,
        width: innerWidth,
        height: innerHeight,
        screenWidth: screen.width,
        screenHeight: screen.height,
      }));
      const region = onScreen(r);
      const s = screenVideo.stream(region, Math.min(maxWidth, VIEWPORT.width), track, () => (b.activeAt = this.now()));
      b.video = { watcherId, keyframe: s.keyframe, stop: s.stop };
      log.info("streaming a browser as video", { id, page: region, picture: { width: s.width, height: s.height } });
    }
    return b.page.viewport().catch(() => VIEWPORT);
  }

  /**
   * Watching (or resuming a paused view) is the user's doing: a fresh PAUSE_MS, and no longer paused. Whether this
   * watcher's app can show a pause is noted: an older one can't, and its view would freeze silently.
   */
  private resume(b: Open, watcherId: string, pausable = false) {
    b.activeAt = this.now();
    if (pausable) b.pausable.add(watcherId);
    else b.pausable.delete(watcherId);
    if (b.paused) {
      b.paused = false;
      this.publish(b);
    }
  }

  /** A connection stops watching (it left the viewer). */
  unwatchConnection(id: string, watcherId: string): Promise<void> {
    return this.unwatch(id, watcherId);
  }

  private async startScreencast(b: Open): Promise<() => void> {
    const tab = b.page;
    const page = await tab.viewport().catch(() => VIEWPORT);
    const send = (frame: Frame) => {
      // A picture unlike the last: the page changed (a still page's are the same, screenshots included).
      if (frame.data !== b.lastPicture) {
        if (b.lastPicture !== undefined) b.activeAt = this.now();
        b.lastPicture = frame.data;
      }
      let delivered = false;
      for (const w of b.watchers.values()) delivered = w(frame) || delivered;
      return delivered;
    };
    // The user's Chrome: the page is laid out at the viewport, but its window (minimized, out of sight)
    // can be smaller, and the screencast only has the window's part (the bottom of the page is missing,
    // at half the Retina sharpness). Then each frame only says the page changed: a screenshot of the whole
    // page goes instead, one at a time (at most 5 a second, slower for a viewer that's behind), and one
    // more after the last change. Once seen, for good: Chrome sends the odd full frame, at half sharpness.
    let shooting = false;
    let again = false;
    let cut = false;
    const shoot = async () => {
      if (shooting) return void (again = true);
      shooting = true;
      do {
        again = false;
        const started = Date.now();
        const shot = await tab.screenshot(50).catch(() => undefined);
        const delivered = !!shot && !!b.watchers.size && send({ data: shot.toString("base64"), width: page.width, height: page.height });
        await Bun.sleep(Math.max(0, (delivered ? 200 : 500) - (Date.now() - started)));
      } while (again && b.watchers.size);
      shooting = false;
    };
    // KrewBot's hidden window paints nothing, so the screencast sends no frames at all (0 in 4 s, measured
    // 2026-11-22): when it's been quiet, screenshots go instead (taking one paints the page too). A window that
    // paints (Linux) sends a frame on each change: a quiet screencast there is a still page, and screenshots of it
    // only cost CPU (a hosted machine throttled by them dropped the phone, 2026-12-04).
    let lastFrame = 0;
    let ackAt = 0;
    const quiet = setInterval(() => {
      if ((this.o.hiddenWindows ?? HIDDEN_WINDOWS) && b.watchers.size && Date.now() - lastFrame > 400) void shoot();
    }, 200);
    const stop = tab.cdp.on(
      "Page.screencastFrame",
      (f: { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number } }) => {
        lastFrame = Date.now();
        const frame = { data: f.data, width: Math.round(f.metadata.deviceWidth), height: Math.round(f.metadata.deviceHeight) };
        const ack = () => void tab.send("Page.screencastFrameAck", { sessionId: f.sessionId }).catch(() => {});
        if (cut || frame.width < page.width - 1 || frame.height < page.height - 1) {
          if (!cut)
            log.info("the live view's stream is smaller than the page: sending screenshots", {
              id: b.id,
              stream: { width: frame.width, height: frame.height },
              page,
            });
          cut = true;
          void shoot().finally(ack);
          return;
        }
        // Backed up everywhere: wait before asking for the next frame. Otherwise the next is asked for no sooner than
        // FRAME_GAP_MS after the last: Chrome sends one new frame per ack, so at most 15 a second (owner, 2026-12-05),
        // and the next frame it sends is the page as it is then (none of the changes is skipped, as everyNthFrame does).
        if (!send(frame)) return void setTimeout(ack, 250);
        ackAt = Math.max(Date.now(), ackAt + FRAME_GAP_MS);
        setTimeout(ack, ackAt - Date.now());
      },
      tab.session,
    );
    try {
      await tab.send("Page.startScreencast", {
        format: "jpeg",
        quality: 50,
        maxWidth: VIEWPORT.width,
        maxHeight: VIEWPORT.height,
        everyNthFrame: 2,
      });
    } catch (err) {
      off();
      throw err;
    }
    return off;
    function off() {
      clearInterval(quiet);
      stop();
    }
  }

  private async stopScreencast(b: Open): Promise<void> {
    const pending = b.cdp;
    b.cdp = undefined;
    const stopping = (async () => {
      const off = await pending?.catch(() => undefined);
      if (!off) return;
      off();
      await b.page.send("Page.stopScreencast").catch(() => {});
    })();
    b.stopping = stopping;
    await stopping;
    if (b.stopping === stopping) b.stopping = undefined;
  }

  private async unwatch(id: string, watcherId: string): Promise<void> {
    const b = this.open.get(id);
    if (!b) return;
    if (b.video?.watcherId === watcherId) {
      b.video.stop();
      b.video = undefined;
    }
    b.watchers.delete(watcherId);
    b.pausable.delete(watcherId);
    if (!b.watchers.size && b.cdp) await this.stopScreencast(b);
    await this.closeIfFinished(b);
  }

  private async sweep(): Promise<void> {
    if (this.sweeping) return;
    this.sweeping = true;
    try {
      await this.pauseQuiet();
      await this.sweepIdle();
    } finally {
      this.sweeping = false;
    }
  }

  /**
   * Live views with no input and no page change for PAUSE_MS pause: their stream stops (every watcher's), and the
   * apps say "Paused" until the user resumes it (a new browser.watch). Paused, nobody's watching: a finished task's
   * page closes as when the viewer left. Only when every watcher's app can show the pause: an older app's view
   * would just freeze, so it keeps streaming as before.
   */
  private async pauseQuiet(): Promise<void> {
    const cutoff = this.now() - (this.o.pauseMs ?? PAUSE_MS);
    for (const b of [...this.open.values()]) {
      if (!watched(b) || b.activeAt > cutoff || !watcherIds(b).every((w) => b.pausable.has(w))) continue;
      log.info("pausing a quiet live view", { id: b.id });
      b.video?.stop();
      b.video = undefined;
      b.watchers.clear();
      b.pausable.clear();
      b.lastPicture = undefined;
      if (b.cdp) await this.stopScreencast(b);
      // Watched again while the screencast stopped (a tap on another device): it's streaming, not paused.
      if (watched(b) || !this.open.has(b.id)) continue;
      b.paused = true;
      this.o.events.publish({ type: "browser.paused", browserId: b.id });
      this.publish(b);
      await this.closeIfFinished(b);
    }
  }

  private async sweepIdle(): Promise<void> {
    const now = this.now();
    const cutoff = now - (this.o.idleMs ?? IDLE_MS);
    for (const b of [...this.open.values()]) {
      // A bot check nobody solved counts as taken over: it expires with its hold like any other wait.
      const waiting = (b.takenOver && !b.challenge) || watched(b) || this.held(b, now);
      if (b.lastUsedAt < cutoff && !waiting) {
        log.info("closing idle browser", { id: b.id });
        const unsolved = b.challenge ? this.info(b) : undefined;
        const card = b.cards?.at(-1);
        await this.close(b.id);
        try {
          if (unsolved) this.o.onChallengeExpired?.(unsolved, card);
        } catch (err) {
          log.warn("couldn't tell the agent its bot check closed", { id: b.id, error: String(err) });
        }
      }
    }
    await this.stopIfUnused();
  }

  /** No pages: let Chromium go (the profile keeps the cookies). */
  private async stopIfUnused(): Promise<void> {
    const ctx = this.context;
    if (!ctx) return;
    const keep = await ctx.then((e) => e.keepAlive).catch(() => false);
    if (!this.open.size && !this.opening && this.context === ctx && !keep) {
      this.context = undefined;
      log.info("stopping the browser engine");
      // A browser opened meanwhile waits for this: Chromium can't start on a profile that's still in use.
      const stopping = (async () => {
        await (await ctx.catch(() => undefined))?.close().catch(() => {});
      })();
      this.stopping = stopping;
      await stopping;
      if (this.stopping === stopping) this.stopping = undefined;
    }
  }

  private forget(id: string) {
    const b = this.open.get(id);
    if (!b) return;
    this.open.delete(id);
    b.watchers.clear();
    b.video?.stop();
    b.video = undefined;
    this.o.events.publish({ type: "browser.closed", browserId: id });
    this.o.onClosed?.(id, b.chatId);
  }

  private publish(b: Open) {
    if (this.open.has(b.id)) this.o.events.publish({ type: "browser.upserted", browser: this.info(b) });
  }

  private info(b: Open): BrowserInfo {
    return {
      id: b.id,
      chatId: b.chatId,
      url: b.page.url(),
      title: b.title,
      takenOver: b.takenOver,
      lastUsedAt: b.lastUsedAt,
      paused: b.paused,
    };
  }

  private ctx(chatId?: string): Promise<Engine> {
    if (!this.context) {
      const launching: Promise<Engine> = (async () => {
        await this.stopping;
        mkdirSync(this.o.profileDir, { recursive: true });
        const kind = this.o.engine?.() ?? "chrome";
        // The one choice of where this session runs (never changed until the engine stops): the person's own Chrome
        // is always theirs.
        const remote = kind !== "your-chrome" ? await this.o.machine?.open() : undefined;
        const launched = remote
          ? remote
          : this.o.launch
            ? await this.o.launch(this.o.profileDir)
            : kind === "your-chrome"
              ? await connectUserChrome({
                  chromeData: this.o.chromeData ?? CHROME_DATA,
                  profile: (url) => this.o.chromeProfile?.(url),
                  onAwaitingAllow: () => chatId && this.o.onAwaitingAllow?.(chatId),
                  readPortFile: this.o.readPortFile,
                  approveAllow: this.o.approveAllow,
                  viewport: VIEWPORT,
                })
              : await defaultLaunch(this.o.profileDir, kind, this.o.chromeSandbox ?? true, !!this.o.hosted?.(), this.o.debugPort?.());
        const engine = remote || !this.o.machine || kind === "your-chrome" ? launched : this.o.machine.local(launched);
        // The browser went away (a crash, or it was closed): forget its pages; the next open relaunches.
        engine.onClose(() => {
          if (this.context !== launching) return;
          this.context = undefined;
          for (const id of [...this.open.keys()]) this.forget(id);
        });
        return engine;
      })().catch((err) => {
        if (this.context === launching) this.context = undefined;
        throw err;
      });
      this.context = launching;
    }
    return this.context;
  }
}

/** A real Chrome on the dedicated profile when there is one; otherwise a downloaded Chromium. */
async function defaultLaunch(
  profileDir: string,
  engine: "chrome" | "chromium",
  sandbox: boolean,
  hosted: boolean,
  port?: number,
): Promise<Engine> {
  if (engine === "chromium")
    return launchChrome(profileDir, { exe: await downloadedChromium(), viewport: VIEWPORT, sandbox, hosted, port });
  const exe = findChrome();
  // No silent fallback: nobody is switched to another browser unasked. On a Mac the answer is Chrome (install.md).
  if (!exe) throw new Error(process.platform === "darwin" ? NO_CHROME_MAC : NO_CHROME);
  return launchChrome(profileDir, { exe, viewport: VIEWPORT, sandbox, hosted, port });
}

/** The compiled server: the Mac app's (containers and VPS installs run from source). */
export const COMPILED = Bun.main.includes("$bunfs") || Bun.main.includes("~BUN");
export const NO_CHROME =
  "Chrome isn't installed here. Install Google Chrome, set KREWBOT_CHROME to its path, or choose Chromium (settings.json: browser.engine = chromium).";
export const NO_CHROME_MAC =
  "Chrome isn't installed on this Mac. Install Google Chrome (https://www.google.com/chrome/), then try again; or set KREWBOT_CHROME to its path.";
export const NO_CHROMIUM_MAC =
  "Chromium isn't available in the Mac app. Install Google Chrome (https://www.google.com/chrome/), then choose Your Chrome or KrewBot's own Chrome in Settings › Browser.";

/**
 * Chromium, downloaded through Playwright's installer (the container has no Chrome), fetched once on first use. Only the download is Playwright's: it's driven over CDP like Chrome.
 * The compiled server has no Playwright on disk to download with: its package path is the build machine's.
 */
export async function downloadedChromium(): Promise<string> {
  if (COMPILED) throw new Error(NO_CHROMIUM_MAC);
  const { chromium } = await import("playwright-core");
  const exe = chromium.executablePath();
  if (existsSync(exe)) return exe;
  log.info("downloading Chromium for the browser");
  // cli.js isn't in playwright-core's exports: find it next to its package.json.
  const cli = join(dirname(require.resolve("playwright-core/package.json")), "cli.js");
  const p = Bun.spawn(lowPriority([process.execPath, cli, "install", "chromium"]), { stdout: "ignore", stderr: "pipe" });
  if ((await p.exited) !== 0) throw new Error(`Couldn't download the browser: ${(await new Response(p.stderr).text()).slice(0, 300)}`);
  return exe;
}

/** Someone is watching it: as frames, or as video. */
function watched(b: Open): boolean {
  return b.watchers.size > 0 || !!b.video;
}

/** Everyone watching it, as frames or as video. */
function watcherIds(b: Open): string[] {
  return [...b.watchers.keys(), ...(b.video ? [b.video.watcherId] : [])];
}

/**
 * The page's part of the screen, cut to what's on it: ffmpeg refuses an area that runs past the screen's edge
 * (and the live view then never starts), so a window that didn't make it to the corner streams what can be seen.
 */
export function onScreen(r: { x: number; y: number; width: number; height: number; screenWidth: number; screenHeight: number }) {
  const x = Math.max(0, Math.round(r.x));
  const y = Math.max(0, Math.round(r.y));
  return {
    x,
    y,
    width: Math.max(2, Math.min(Math.round(r.width), r.screenWidth - x)) & ~1,
    height: Math.max(2, Math.min(Math.round(r.height), r.screenHeight - y)) & ~1,
  };
}
