import { AsyncLocalStorage } from "node:async_hooks";
import { TAB_STUCK_MS } from "./tab-queue.ts";
import type { SiteCookie } from "./reads-only.ts";
import { dirname, join } from "node:path";
import { rm } from "node:fs/promises";
import { existsSync, lstatSync, mkdirSync } from "node:fs";
import type { EventHub } from "../core/events.ts";
import { logger } from "../core/log.ts";
import { lowPriority } from "../core/low-priority.ts";
import type { BrowserInfo, Cookie } from "../protocol/models.ts";
import type { VideoTrack } from "../relay/video-track.ts";
import { type Challenge, challengeOn, checkboxOf, detectChallenge, widgetLoading } from "./challenge.ts";
import { conceal, findChrome, launchChrome, reveal, type Engine } from "./chrome.ts";
import type { ReadyMachine } from "./browser-machine.ts";
import type { ScreenVideo } from "./screen-video.ts";
import { HIDDEN_WINDOWS, type Tab } from "./tab.ts";
import { connectUserChrome, type AllowResult, type PortFileReader } from "./user-chrome.ts";
import { CHROME_DATA } from "./profile-import.ts";
import { WaitError } from "../core/wait-error.ts";

/** What runs the pages: KrewBot's own Chrome, a downloaded Chromium, or the user's own Chrome. */
export type BrowserEngine = "chrome" | "chromium" | "your-chrome";

const log = logger("browser");
export class BrowserInUse extends Error {}
export const MAX_BROWSERS = 5;
/** A hosted assistant's machine has 2 GB: Chrome with 5 pages filled it (2026-12-04). */
export const HOSTED_MAX_BROWSERS = 2;
/** Why a browser was closed by something other than the agent, told when the agent uses it next (forAgent). */
export const CRASHED = "its page crashed, most likely out of memory";
/**
 * A second page lost to memory in the same chat (a close for memory or a crash inside the browser's memory cap, owner,
 * 2026-12-27/28): that page isn't reopened, and the rest of the task goes on without it.
 */
const FINISH_WITHOUT =
  "Don't open this page again in this task. Only this page: go on with the rest of the task without it, one page at a time " +
  "(close each when you're done with it), and at the end tell the user what you couldn't do or check because of it";
/** Pages of a chat crashing within this of each other crashed together: one loss to memory, not several. */
export const CRASH_TOGETHER_MS = 5_000;
export const CRASHED_AGAIN = `its page crashed again in this task, most likely out of memory. ${FINISH_WITHOUT}`;
export const LOW_MEMORY = "the machine ran low on memory, so its least recently used browser was closed";
/** A second close for memory in the same chat (owner, 2026-12-27): that page isn't reopened; the rest goes on without it. */
export const LOW_MEMORY_AGAIN = `the machine ran low on memory again, so it was closed again in this task. ${FINISH_WITHOUT}`;
/** How many such reasons are kept (browser ids are never reused). */
const CLOSED_WHY_KEPT = 50;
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
/** How often a session's move to the browser machine is looked at (owner, 2026-12-21). */
export const MOVE_CHECK_MS = 10_000;
/** Someone typed or clicked in a page this recently: it doesn't move under them. */
export const INPUT_QUIET_MS = 30_000;
/** The longest a browser call or the user's input waits for a move; past that it's asked to try again. */
export const MOVE_WAIT_MS = 40_000;
/** A move waits this long for the agent's steps under way to finish (new ones wait for the move). */
const STEPS_WAIT_MS = 30_000;
/**
 * A started browser machine kept while a move waits (a step, something waiting on the user), for the next looks: at
 * most this long, then it's let go. The cloud suspends one unused 3 minutes after its start: with its start's wait
 * (15 s) and a move's two waits for steps (30 s each), it's still up when the pages go over.
 */
const KEEP_READY_MS = 90_000;
/** The pages go over within this long of the browser machine being ready, or it's let go (the cloud's 3 minutes). */
const OPEN_BY_MS = 140_000;
/** While a kept machine is this fresh, the memory watchdog waits for the move instead of closing a page. */
const KEPT_WAITING_MS = 50_000;
/**
 * While the browser machine starts for a memory move, the agent's new steps and page opens wait this long at most
 * (owner, 2026-12-28): past that they go on here, and the move waits for them as for any step under way.
 */
export const PREPARE_HOLD_MS = 25_000;
/** Why a page is gone after a move that couldn't reopen it (told to the agent at its next use). */
/** Why a session moves to the browser machine: throttled (D253, amended 2026-12-21) or short of memory (2026-12-27). */
export type MoveReason = "cpu" | "memory";
export const MOVE_FAILED = "this machine ran short of CPU and the browser couldn't be reopened";
/** A step whose answer came after its pages moved to the browser machine (the agent is told). */
export const MOVED_UNDER_STEP =
  "KrewBot reopened the browser while this step was still running: it isn't known whether it finished. Look at the page before doing it again.";
export const MOVE_FAILED_MEMORY = "this machine ran short of memory and the browser couldn't be reopened";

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
  /** A retained page stays in the parent until used or idle expiry. Its requester stays the same. */
  inherited?: { asker: string; unused: boolean };
  retained?: boolean;
  page: Tab;
  openedAt: number;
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
  video?: { watcherId: string; keyframe(): void; stop(): void; track: VideoTrack; maxWidth: number };
  /** The screencast running, or its start in progress (stops listening when resolved). */
  cdp?: Promise<() => void>;
  /** A stop of the screencast in progress: a new start waits for it (Chromium refuses a second start). */
  stopping?: Promise<void>;
  /** Kept open until then: it waits on the user (a login or "show me" card, a queued approval). */
  heldUntil?: number;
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
  /** When the user last typed or clicked in it. */
  inputAt?: number;
  /** Its page was reopened by a move, at this address: the agent hears it at its next browser call (reopenedNote). */
  reopened?: string;
  /** Takes its page's handlers off (attach): a page left behind by a move doesn't act on it any more. */
  detach?: () => void;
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
  /**
   * This server's own Chrome runs inside a memory cap (hosted): a page crash then counts as a page lost to memory, like a
   * close for memory (owner, 2026-12-28).
   */
  capped?: () => boolean;
  /** How long a memory move's start holds new steps and page opens (default PREPARE_HOLD_MS). */
  prepareHoldMs?: number;
  /** How long a move waits for the agent's steps under way (default STEPS_WAIT_MS). */
  stepsWaitMs?: number;
  /** After this long a step no longer holds a memory move (default TAB_STUCK_MS, when its page's queue gives up on it). */
  stepStuckMs?: number;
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
  /**
   * A hosted assistant's browser machine (browser-machine.ts): asked once per session, when the engine starts, whether
   * this session runs there (an engine) or here (undefined); a session never moves. `local` wraps the engine
   * started here. It throws when the session may run neither there nor here (the action fails; the next one asks again).
   */
  machine?: {
    open(): Promise<Engine | undefined>;
    /** Why a new session would run here, not on the browser machine; undefined: it would start the machine. */
    localReason?(): string | undefined;
    local(engine: Engine): Engine;
    /** A session running here should move to the browser machine (it's been throttled for a while). */
    wantsMove?(): boolean;
    /** A move could start now (credit left, no failed start lately), whatever the CPU: for a move for memory. */
    canMove?(): boolean;
    /** Why a move can't start now (no credit, a failed start lately), for the log; undefined when it can. */
    moveBlock?(): string | undefined;
    /** The browser machine started for a move, or undefined when it can't now. */
    ready?(): Promise<ReadyMachine | undefined>;
    moveFailed?(): void;
  };
  /** Something waits on the user for this page outside it (an approval card, a login card): it doesn't move then. */
  waitingOnUser?: (id: string, chatId: string) => boolean;
  /** How often a move is looked at (default MOVE_CHECK_MS). */
  moveCheckMs?: number;
}

/**
 * The browsers (design §14, decisions of 2026-11-07): one Chromium, with a real window, with a persistent profile;
 * each "browser" is a page in it, tied to the chat that opened it. At most 5 (hosted: 2); idle ones close after
 * 15 minutes unless they wait on the user. The user can watch one live (a CDP screencast) and take it
 * over, which pauses the agent. Chromium itself shuts down when no page is open.
 */
/** One of the agent's browser steps (Browsers.step). */
interface Step {
  /** When it began on its page. */
  at: number;
  /** Moves before then. */
  moves: number;
  /** It has its page's turn (or needs none). */
  began: boolean;
}

export class Browsers {
  private context: Promise<Engine> | undefined;
  private open = new Map<string, Open>();
  /** Pages where KrewBot already clicked a captcha's checkbox, by address: never twice. */
  private checkboxClicked = new WeakMap<Tab, Set<string>>();
  /** The load of a page (widgetLoading) whose captcha widget was waited for. */
  private widgetWaited = new WeakMap<Tab, number>();
  /** Opens in progress (they count against the limit). */
  private opening = 0;
  /** An idle sweep is running: the next one is skipped (a page's close can take a minute). */
  private sweeping = false;
  /** The engine shutting down after the last page closed; a new launch waits for it. */
  private stopping?: Promise<void>;
  /** Browsers closed by a crash or the memory watchdog, and why (CRASHED, LOW_MEMORY). */
  private closedWhy = new Map<string, string>();
  /** The running engine is this server's own Chrome (not the browser machine's, not the person's own Chrome). */
  private local = false;
  private counter = 0;
  private timer: ReturnType<typeof setInterval> | undefined;
  private moveTimer: ReturnType<typeof setInterval> | undefined;
  /** The agent's browser steps under way (step): when each began on its page (`began`), and the moves before then. */
  private running = new Set<Step>();
  /** The step the code runs in: one begun before a move can't reach the moved pages. */
  private readonly inStep = new AsyncLocalStorage<Step>();
  /** Moves so far. */
  private moves = 0;
  /** The pages moving to the browser machine: steps, opens and the user's input wait for it. */
  private moving?: Promise<void>;
  /** This engine's session moved, or tried to: at most once per session. */
  private moved = false;
  /** The browser machine starting for a move (BrowserMachines.ready): one at a time. */
  private preparing = false;
  /** A browser machine started for a move that something then held up (typing, a card): used at the next quiet look. */
  private kept?: { ready: ReadyMachine; at: number; why: MoveReason };
  /** Where the last move took the pages: the browser machine, or back here after its session failed to open. */
  private movedRemote = true;
  /** Why the last move happened: the agent is told (reopenedNote). */
  private movedFor: MoveReason = "cpu";
  /** Pages lost to memory (closed for it, or crashed inside the cap), by chat: from the second on, the agent goes on without that page. */
  private memoryCloses = new Map<string, number>();
  /** Each chat's last counted crash, for crashes together counted once. */
  private lastCrash = new Map<string, { at: number; why: string }>();
  /** The browser machine starting for a memory move: new steps and page opens wait for it, until `until` at most. */
  private startHold?: { done: Promise<void>; release: () => void; until: number };
  /** Page opens waiting for a move (held or under way): a memory move goes ahead for them with no page left to move. */
  private waitingOpens = 0;
  /** Why the last memory move didn't happen, logged once per change. */
  private noMoveWhy?: string;
  private stopped = false;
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
    if (this.o.machine?.wantsMove)
      this.moveTimer = setInterval(
        () => void this.maybeMove().catch((err) => log.warn("moving the browser failed", { error: String(err) })),
        this.o.moveCheckMs ?? MOVE_CHECK_MS,
      );
  }

  /** One of the agent's browser steps: it waits for a move under way, and none starts under it. */
  async step<T>(fn: () => Promise<T>): Promise<T> {
    // Waited only while a move is under way or starting, and counted in the same tick: a move can't start in between.
    const until = Date.now() + MOVE_WAIT_MS;
    while (this.mustWait(until)) await this.waitOnce(until);
    const s: Step = { at: Date.now(), moves: this.moves, began: true };
    this.running.add(s);
    let r: T;
    try {
      r = await this.inStep.run(s, fn);
    } catch (err) {
      if (!this.stale(s)) throw err;
      throw new Error(MOVED_UNDER_STEP, { cause: err });
    } finally {
      this.running.delete(s);
    }
    // Its answer came after the pages were reopened: it's not known what it did, and it isn't repeated blindly.
    if (this.stale(s)) throw new Error(MOVED_UNDER_STEP);
    return r;
  }

  /** The step waits for its page's turn (its queue): until it begins, nothing of it is on a page. */
  stepWaits(): void {
    const s = this.inStep.getStore();
    if (s) s.began = false;
  }

  /** The step's turn on its page came: from now it acts on the pages as they are. */
  stepBegins(): void {
    const s = this.inStep.getStore();
    if (s) Object.assign(s, { at: Date.now(), moves: this.moves, began: true });
  }

  /** A step that began before the pages were reopened. */
  private stale(s = this.inStep.getStore()): boolean {
    return !!s && s.began && s.moves !== this.moves;
  }

  /** Times the pages were reopened elsewhere (moved, or back here): a step that waited across one looks again first. */
  get moveCount(): number {
    return this.moves;
  }

  /** Called where a step reaches the pages: one begun before they were reopened can't. */
  notStale(): void {
    if (this.stale()) throw new Error(MOVED_UNDER_STEP);
  }

  /**
   * Steps under way that a move waits for. For memory, not one still waiting for its page's turn, nor one its page's
   * queue has given up on (TAB_STUCK_MS): a hung step doesn't keep the pages here while memory runs out.
   */
  private stepsUnderWay(memory: boolean): boolean {
    const now = Date.now();
    const stuck = this.o.stepStuckMs ?? TAB_STUCK_MS;
    return [...this.running].some((s) => !memory || (s.began && now - s.at < stuck));
  }

  /**
   * An agent's step or page open: waits while the browser machine starts for a memory move (at most until its hold
   * ends: then it goes on here) and while a move is under way (at most MOVE_WAIT_MS in all). The caller counts itself
   * in the same tick as the last look, so a move can't start in between.
   */
  private mustWait(until: number): boolean {
    return !!this.moving || (!!this.startHold && Date.now() < Math.min(this.startHold.until, until));
  }

  private async waitOnce(until: number): Promise<void> {
    if (this.moving) return this.afterMove(until);
    const h = this.startHold;
    if (h) await Promise.race([h.done, Bun.sleep(Math.min(h.until, until) - Date.now())]);
  }

  /** Waits for a move under way, at most MOVE_WAIT_MS; past that, an error saying to try again. */
  private async afterMove(until = Date.now() + MOVE_WAIT_MS): Promise<void> {
    while (this.moving) {
      const left = until - Date.now();
      if (left <= 0)
        throw new WaitError("KrewBot is moving the browser to a faster machine right now. Make the same call again in a moment.");
      await Promise.race([this.moving.catch(() => {}), Bun.sleep(left)]);
    }
  }

  /**
   * Nothing under way that a move would break (owner, 2026-12-21): no step of the agent's or page opening, nobody
   * typing or clicking in the last 30 s, no bot check, card or approval waiting on the user.
   */
  private quiet(): boolean {
    return !this.running.size && !this.opening && !this.moving && this.nothingWaiting();
  }

  /** Nothing of the user's under way or waiting on them (typing, a bot check, a card, an approval, a login). */
  private nothingWaiting(): boolean {
    const now = this.now();
    return [...this.open.values()].every(
      (b) =>
        (b.inputAt ?? 0) <= now - INPUT_QUIET_MS &&
        !b.challenge &&
        // A card showing it to the user (hold): until the agent uses it again.
        (b.heldUntil ?? 0) <= now &&
        !this.o.waitingOnUser?.(b.id, b.chatId),
    );
  }

  /**
   * This server's own Chrome, throttled for a while (`cpu`), or squeezed for memory inside its cap (`memory`, the memory
   * watchdog, owner 2026-12-27): once quiet, its pages reopen on the browser machine (the same addresses, the same
   * browser ids, the logins copied over as at any session start), and the agent is told. At most once per session;
   * when the browser machine can't start, Chrome is left alone and it's tried again later. For memory, never while the
   * person has taken a browser over.
   */
  async maybeMove(why: MoveReason = "cpu"): Promise<boolean> {
    const m = this.o.machine;
    if (!m?.ready || this.preparing || this.moving) return false;
    const gone = this.stopped || !this.local || this.moved || !this.open.size;
    // A kept machine past its time, or with nothing left to move: let go.
    if (this.kept && (gone || Date.now() - this.kept.at > KEEP_READY_MS)) {
      this.kept.ready.cancel();
      this.kept = undefined;
    }
    // Started for memory: its reason goes with it, and so does the take-over rule.
    if (this.kept?.why === "memory") why = "memory";
    const memory = why === "memory";
    if (gone) return this.noMove(why, this.goneWhy());
    // For memory (owner, 2026-12-28) a step under way or a page opening doesn't stop it: they finish first, and the
    // new ones wait. Only the person's own things do (typing, a bot check, a card, a take-over).
    const free = () => (memory ? this.nothingWaiting() && !this.takenOver() : this.quiet());
    let ready: ReadyMachine | undefined;
    let readyAt: number;
    if (this.kept) {
      if (!free()) return this.noMove(why, this.busyWhy());
      ({ ready, at: readyAt } = this.kept);
      this.kept = undefined;
    } else {
      if (memory ? !m.canMove?.() : !m.wantsMove?.()) return this.noMove(why, m.moveBlock?.() ?? "the browser machine can't start now");
      if (!free()) return this.noMove(why, this.busyWhy());
      this.preparing = true;
      if (memory) this.beginHold();
      try {
        ready = await m.ready();
      } finally {
        this.preparing = false;
        // A failed start: the held steps go on here.
        if (!ready) this.endHold();
      }
      if (!ready) return this.noMove(why, "the browser machine didn't start");
      readyAt = Date.now();
    }
    if (memory) {
      // The steps under way finish first, new ones held meanwhile (until the hold ends: then they go on here). Still
      // busy after STEPS_WAIT_MS: the machine is kept for the next look, and the held steps go on: none waits on a move
      // that can't begin.
      if (!this.startHold) this.beginHold();
      const until = Date.now() + (this.o.stepsWaitMs ?? STEPS_WAIT_MS);
      while ((this.stepsUnderWay(true) || this.opening) && Date.now() < until) await Bun.sleep(100);
      if (this.stepsUnderWay(true) || this.opening) {
        this.kept = { ready, at: readyAt, why };
        this.endHold();
        return this.noMove(why, "a step still under way after 30 s: the browser machine is kept for the next look");
      }
    }
    // From here nothing new starts (steps, opens and the user's input wait for it), and those under way finish first.
    let open!: () => void;
    this.moving = new Promise<void>((r) => (open = r));
    this.endHold();
    try {
      const until = Date.now() + (this.o.stepsWaitMs ?? STEPS_WAIT_MS);
      while ((this.stepsUnderWay(memory) || this.opening) && Date.now() < until) await Bun.sleep(100);
      // For memory, a page the agent is about to open counts: it closed its page while the machine started, and the
      // new one opens over there.
      const pages = this.open.size > 0 || (memory && this.waitingOpens > 0);
      const still = !this.stopped && this.local && !this.moved && pages;
      if (!still || this.stepsUnderWay(memory) || this.opening || !this.nothingWaiting() || (memory && this.takenOver())) {
        // Held up (typing, a card, a long step, a take-over): the started machine is kept for the next looks.
        if (still) this.kept = { ready, at: readyAt, why };
        else ready.cancel();
        return this.noMove(
          why,
          !still
            ? `${this.goneWhy()} once the browser machine was up: it was let go`
            : this.stepsUnderWay(memory) || this.opening
              ? "a step still under way after 30 s: the browser machine is kept for the next look"
              : `${this.busyWhy()}: the browser machine is kept for the next look`,
        );
      }
      // Its start and the waits since took long: the cloud may suspend it before the pages get there. Let go.
      if (Date.now() - readyAt > OPEN_BY_MS) {
        ready.cancel();
        return this.noMove(why, "the browser machine waited too long for the pages: it was let go");
      }
      this.moved = true;
      this.movedFor = why;
      this.noMoveWhy = undefined;
      await this.move(ready);
      return true;
    } finally {
      this.moving = undefined;
      open();
    }
  }

  /** New steps and page opens wait while the browser machine starts or the steps under way finish, at most the hold. */
  private beginHold(): void {
    let release!: () => void;
    const done = new Promise<void>((r) => (release = r));
    this.startHold = { done, release, until: Date.now() + (this.o.prepareHoldMs ?? PREPARE_HOLD_MS) };
  }

  private endHold(): void {
    this.startHold?.release();
    this.startHold = undefined;
  }

  /** Logs once per change why a memory move didn't happen (owner, 2026-12-28); false. */
  private noMove(why: MoveReason, reason: string): false {
    if (why === "memory" && reason !== this.noMoveWhy) {
      this.noMoveWhy = reason;
      log.info("no move to the browser machine for memory", { why: reason });
    }
    return false;
  }

  private goneWhy(): string {
    if (this.stopped) return "stopping";
    if (this.moved) return "moved already in this session";
    if (!this.local) return this.context ? "on the browser machine already" : "no browser here";
    return "no pages open";
  }

  private busyWhy(): string {
    if (this.takenOver()) return "the person has taken a browser over";
    if (!this.nothingWaiting()) return "waiting on the person (typing, a bot check, a card, an approval or a login)";
    return "a step or a page opening under way";
  }

  /** For memory (owner, 2026-12-27): never while the person has taken a browser over. */
  private takenOver(): boolean {
    return [...this.open.values()].some((b) => b.takenOver);
  }

  /** A move is under way or waiting to happen (the browser machine starting, started and kept, or the pages moving). */
  moveUnderWay(): boolean {
    return this.preparing || !!this.moving || (!!this.kept && Date.now() - this.kept.at < KEPT_WAITING_MS);
  }

  private async move(ready: ReadyMachine): Promise<void> {
    this.moves++;
    const pages = [...this.open.values()];
    log.info(`moving the browser to the browser machine: ${this.movedFor === "memory" ? "short of memory" : "throttled"} here`, {
      ids: pages.map((b) => b.id),
    });
    const videos = new Map<string, NonNullable<Open["video"]>>();
    for (const b of pages) {
      b.reopened = b.page.url();
      // The old page's close (Chrome going away) isn't this browser's any more.
      b.detach?.();
      if (b.video) videos.set(b.id, b.video);
      b.video?.stop();
      b.video = undefined;
      // Its listeners only: Chrome here is about to close, and a throttled one is slow to answer.
      const cast = b.cdp;
      b.cdp = undefined;
      void cast?.then((off) => off()).catch(() => {});
    }
    // Chrome here closes first: its logins as they are now go over with the session.
    const old = this.context;
    const launching: Promise<Engine> = (async () => {
      await (await old?.catch(() => undefined))?.close().catch(() => {});
      let engine: Engine;
      let remote = true;
      try {
        engine = await ready.open();
      } catch (err) {
        log.warn("the browser machine's session didn't open: the pages reopen here", { error: String(err) });
        this.o.machine?.moveFailed?.();
        engine = await this.launchHere();
        remote = false;
      }
      this.watchEngine(engine, () => launching);
      this.local = !remote;
      this.movedRemote = remote;
      // Back here: another try once the browser machine's wait is over (BrowserMachines.wantsMove).
      this.moved = remote;
      return engine;
    })();
    this.context = launching;
    let e: Engine;
    try {
      e = await launching;
    } catch (err) {
      // No browser anywhere: its pages are gone, and the agent is told why; the next open starts afresh.
      log.warn("moving the browser failed: no browser could start", { error: String(err) });
      if (this.context === launching) this.context = undefined;
      this.local = false;
      this.moved = false;
      for (const b of pages)
        if (this.open.get(b.id) === b) this.forget(b.id, this.movedFor === "memory" ? MOVE_FAILED_MEMORY : MOVE_FAILED);
      return;
    }
    if (this.stopped) return void (await e.close().catch(() => {}));
    // All at once: each page's load takes as long as it takes.
    const reopen = async (b: Open) => {
      // Closed meanwhile (the user, an idle sweep): not reopened.
      if (this.open.get(b.id) !== b) return;
      const url = b.reopened!;
      try {
        const page = await e.newTab(() => this.o.blockedPorts?.() ?? [], url);
        this.attach(b, page);
        if (url !== "about:blank")
          await page.goto(url, 30_000).catch((err) => log.info("reopen: navigation failed", { id: b.id, error: String(err) }));
        b.title = await page.title().catch(() => b.title);
        this.publish(b);
      } catch (err) {
        log.warn("couldn't reopen a page", { id: b.id, error: String(err) });
        this.forget(b.id, this.movedFor === "memory" ? MOVE_FAILED_MEMORY : MOVE_FAILED);
        return;
      }
      // Someone watching sees the page reopen: the same live view, from its new place; one that can't be streamed
      // from there pauses (the app offers to resume it).
      const v = videos.get(b.id);
      const streamed = v
        ? await this.videoOn(b.id, v.watcherId, v.track, v.maxWidth, { pausable: b.pausable.has(v.watcherId) }).catch(() => undefined)
        : undefined;
      if (v && !streamed) {
        b.paused = true;
        this.o.events.publish({ type: "browser.paused", browserId: b.id });
        this.publish(b);
      }
      if (b.watchers.size) {
        const cast = this.startScreencast(b);
        b.cdp = cast;
        // Its page went again at once (a crash): no picture, and the app offers to resume.
        cast.catch((err) => {
          log.info("reopen: the live view didn't restart", { id: b.id, error: String(err) });
          if (b.cdp !== cast) return;
          b.cdp = undefined;
          b.paused = true;
          this.o.events.publish({ type: "browser.paused", browserId: b.id });
        });
      }
    };
    await Promise.all(pages.map(reopen));
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.endHold();
    this.kept?.ready.cancel();
    this.kept = undefined;
    clearInterval(this.timer);
    clearInterval(this.moveTimer);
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

  /** Only Chromium's rebuildable caches. Service Worker/CacheStorage can contain offline user data. */
  async clearCache(): Promise<void> {
    if (!this.o.hosted?.() || this.engine === "your-chrome") throw new Error("Only the hosted assistant's own browser can be cleaned.");
    await this.withEngineStopped(async () => {
      const profile = join(this.o.profileDir, "Default");
      const caches = ["Cache", "Code Cache", "GPUCache"].map((name) => join(profile, name));
      // Never traverse a link in the profile or accept a path from the model.
      for (const dir of [this.o.profileDir, profile, ...caches]) {
        const stat = lstatSync(dir, { throwIfNoEntry: false });
        if (stat && !stat.isDirectory()) throw new Error("Unexpected browser cache layout.");
      }
      for (const dir of caches) await rm(dir, { recursive: true, force: true });
    });
  }

  /**
   * Runs `change` with Chromium stopped, e.g. to replace its profile. Refused while a browser is open; a
   * browser opened meanwhile waits for it.
   */
  async withEngineStopped<T>(change: () => T | Promise<T>): Promise<T> {
    if (this.open.size || this.opening) throw new BrowserInUse("Close the open browsers first");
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
    for (const id of [...this.open.keys()]) await this.close(id, "the browser engine changed");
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
  async cookieNames(site: string): Promise<SiteCookie[]> {
    return (await this.cookies()).filter((c) => {
      const d = c.domain.replace(/^\./, "");
      return d === site || d.endsWith(`.${site}`);
    });
  }

  /** Every cookie in the browser, without its value. */
  async cookies(): Promise<SiteCookie[]> {
    const { cookies } = await (
      await this.ctx()
    ).cdp.send<{
      cookies: { name: string; domain: string; expires: number; session: boolean; httpOnly: boolean }[];
    }>("Storage.getCookies");
    // CDP's times are seconds since 1970; the check takes Chrome's (microseconds since 1601).
    return cookies.map((c) => ({
      name: c.name,
      domain: c.domain,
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

  /**
   * Whether a page would open in this server's own browser now: not in the person's own Chrome, and not on the
   * browser machine (which costs credit). The web search fallback runs only then.
   */
  ownBrowserHere(): boolean {
    if (this.engine === "your-chrome") return false;
    if (this.context) return this.local;
    return !this.o.machine || !!this.o.machine.localReason?.();
  }

  list(chatId?: string): BrowserInfo[] {
    return [...this.open.values()].filter((b) => !chatId || this.accessible(b, chatId)).map((b) => this.info(b));
  }

  /** Whether a page can open without the person seeing or doing anything: their own Chrome asks to be allowed first. */
  opensQuietly(): boolean {
    return this.engine !== "your-chrome" || !!this.context;
  }

  async openPage(chatId: string, url: string): Promise<{ id: string; page: Tab }> {
    this.notStale();
    // Opens waiting for a move count too: they all open once it's over.
    if (this.open.size + this.opening + this.waitingOpens >= this.max) {
      // All taken by other chats: no waiting (an engine cuts a tool call off after a minute), the person decides.
      throw new Error(
        this.list(chatId).length
          ? `${this.max} browsers are open already; close one first (browser_close), or ask the user to.`
          : "The assistant's browsers are all busy with other tasks right now. Tell the user, and ask what they'd like: try again later, carry on without a browser, or, if they agree, schedule a retry (create_schedule).",
      );
    }
    const until = Date.now() + MOVE_WAIT_MS;
    if (this.mustWait(until)) {
      this.waitingOpens++;
      try {
        while (this.mustWait(until)) await this.waitOnce(until);
      } finally {
        this.waitingOpens--;
      }
    }
    const openedAt = this.now();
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
      openedAt,
      lastUsedAt: this.now(),
      activeAt: this.now(),
      takenOver: false,
      title: "",
      watchers: new Map(),
      pausable: new Set(),
      paused: false,
    };
    this.open.set(id, b);
    this.attach(b, page);
    try {
      await page.goto(url, 30_000);
    } catch (err) {
      log.info("open: navigation failed", { id, error: String(err) });
      if (page.url() === "about:blank" || page.url().startsWith("chrome-error:")) {
        await this.close(id, "its page didn't load").catch(() => {});
        throw err;
      }
    }
    b.title = await page.title().catch(() => "");
    this.publish(b);
    return { id, page };
  }

  /**
   * The agent's first use of its browsers after they moved (maybeMove): what it's told instead of that step, once per
   * chat, so it carries on by itself (owner, 2026-12-21: "Make sure the agent knows to resume browsing").
   */
  reopenedNote(chatId: string): string | undefined {
    const moved = [...this.open.values()].filter((b) => b.chatId === chatId && b.reopened !== undefined);
    if (!moved.length) return undefined;
    for (const b of moved) b.reopened = undefined;
    const pages = moved.map((b) => `- ${b.id}: "${b.title || "(untitled)"}" at ${b.page.url()}`).join("\n");
    const short = this.movedFor === "memory" ? "memory" : "CPU";
    const what = this.movedRemote
      ? `KrewBot moved your browsers to a ${short === "memory" ? "bigger" : "faster"} machine (this one was short of ${short}) and reopened their pages there`
      : `KrewBot had to restart your browsers (this machine was short of ${short}) and reopened their pages`;
    return `${what}:\n${pages}\nThey're the same browsers you were using, at the same addresses, still signed in. Your last browser call wasn't run, anything typed but not yet submitted is gone, and earlier refs no longer apply. Carry on with your task from here by yourself (no need to tell or wait for the user): look at the page and do the next step. Before a payment, booking, send or form submit, first check whether that step already went through.`;
  }

  /** `page` is the browser's page now (opened, or reopened by a move): its events are its. */
  private attach(b: Open, page: Tab): void {
    b.page = page;
    const offs = [
      page.on("close", () => {
        // Counted once: a crashed page's close can come again (Chrome closing after it).
        if (b.page === page && this.open.get(b.id) === b) this.forget(b.id, page.crashed ? this.crashedWhy(b.chatId) : undefined);
      }),
    ];
    const refresh = () =>
      void page
        .title()
        .then((t) => {
          if (b.page !== page) return;
          b.title = t;
          this.publish(b);
        })
        .catch(() => {});
    offs.push(page.on("navigated", refresh), page.on("load", refresh));
    b.detach = () => offs.forEach((off) => off());
  }

  /** The page behind a browser id, for the agent in that chat. Throws with a message for the agent. */
  /** `look`: the agent only looks (a snapshot, a screenshot, a scroll): a page held for a card the person hasn't answered
   *  stays held. */
  forAgent(id: string, chatId: string, look = false): Tab {
    this.notStale();
    const b = this.open.get(id);
    const why = this.closedWhy.get(id);
    if (!b && why)
      throw new Error(
        why === LOW_MEMORY_AGAIN || why === CRASHED_AGAIN
          ? `Browser ${id} was closed: ${why}.`
          : `Browser ${id} was closed: ${why}. If the task still needs it, open the page again, with as few tabs and pages as you can.`,
      );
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
    // Acting on the page takes it back from a card waiting on the person; a look doesn't, while the card still waits.
    if (b.heldUntil !== undefined && (!look || !this.o.waitingOnUser?.(b.id, b.chatId))) b.heldUntil = undefined;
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

  /** Keeps a page open past the idle timeout: it waits on the user. Released when the agent acts on it next (not a look). */
  /** `reply`: a chat reply may continue on the page (an ordinary card). A sign-up or a bot check is the person's own,
   *  on the page itself. */
  hold(id: string, cardMessageId?: string, reply = true): void {
    this.notStale();
    const b = this.open.get(id);
    if (!b) return;
    b.heldUntil = this.now() + HOLD_MS;
    if (cardMessageId) {
      (b.cards ??= []).push(cardMessageId);
      b.shown = reply ? { asker: this.o.asker?.(b.chatId) ?? "", until: this.now() + HOLD_MS, replied: false } : undefined;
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

  /** Nothing waits on it any more (its card was skipped): it closes with the turn, unless the agent uses it. */
  release(id: string): void {
    const b = this.open.get(id);
    if (b) b.heldUntil = undefined;
  }

  get(id: string): BrowserInfo | undefined {
    const b = this.open.get(id);
    return b ? this.info(b) : undefined;
  }

  /** Closes a browser; `why` goes in the log (never its address or content). */
  async close(id: string, why = "closed"): Promise<void> {
    const b = this.open.get(id);
    if (!b) return;
    log.info("browser closed", { id, why });
    // A Chrome that can't close a page within a minute is frozen: its connection goes, which ends it and all its
    // processes (chrome.ts) and forgets its pages, rather than forgetting this one with its memory still held.
    await b.page.close().catch(() => b.page.cdp.close());
    this.forget(id);
  }

  /**
   * The memory watchdog (memory-watchdog.ts): the machine is thrashing, so the least recently used browser of this
   * server's own Chrome closes, never one the user has taken over. The agent is told why when it uses it next; the
   * second in the same chat tells it to go on without that page and tell the user what's missing (owner, 2026-12-27).
   * With none left, Chrome stops. Returns the one closed, if any.
   */
  async closeForMemory(): Promise<BrowserInfo | undefined> {
    if (!this.local || this.moving) return undefined;
    const b = [...this.open.values()].filter((x) => !x.takenOver).sort((x, y) => x.lastUsedAt - y.lastUsedAt)[0];
    if (!b) return undefined;
    const info = this.info(b);
    log.info("closing a browser: the machine is low on memory", { id: b.id });
    this.remember(b.id, this.lostToMemory(b.chatId) > 1 ? LOW_MEMORY_AGAIN : LOW_MEMORY);
    await this.close(b.id, "low on memory");
    await this.stopIfUnused();
    return info;
  }

  /** One more page of this chat's task lost to memory (closed for it, or crashed in the cap): how many so far. */
  private lostToMemory(chatId: string): number {
    const n = (this.memoryCloses.get(chatId) ?? 0) + 1;
    this.memoryCloses.delete(chatId);
    this.memoryCloses.set(chatId, n);
    for (const old of this.memoryCloses.keys()) {
      if (this.memoryCloses.size <= CLOSED_WHY_KEPT) break;
      this.memoryCloses.delete(old);
    }
    return n;
  }

  /**
   * Why a crashed page is gone: inside the cap here it counts as lost to memory, and from the second in a task on the agent
   * goes on without that page. Pages of a chat that crash together (within CRASH_TOGETHER_MS: one squeeze, or Chrome itself
   * going) are one loss (owner, 2026-12-29): the task keeps its second chance.
   */
  private crashedWhy(chatId: string): string {
    if (!this.local || !this.o.capped?.()) return CRASHED;
    const now = this.now();
    const last = this.lastCrash.get(chatId);
    if (last && now - last.at <= CRASH_TOGETHER_MS) return last.why;
    const why = this.lostToMemory(chatId) > 1 ? CRASHED_AGAIN : CRASHED;
    this.lastCrash.delete(chatId);
    this.lastCrash.set(chatId, { at: now, why });
    for (const old of this.lastCrash.keys()) {
      if (this.lastCrash.size <= CLOSED_WHY_KEPT) break;
      this.lastCrash.delete(old);
    }
    return why;
  }

  private remember(id: string, why: string) {
    this.closedWhy.set(id, why);
    for (const old of this.closedWhy.keys()) {
      if (this.closedWhy.size <= CLOSED_WHY_KEPT) break;
      this.closedWhy.delete(old);
    }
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
    // Its task is over: the next one's first close for memory is a first close again.
    this.memoryCloses.delete(chatId);
    this.lastCrash.delete(chatId);
    const done = [...this.open.values()].filter((b) => {
      if (!this.accessible(b, chatId)) return false;
      if (b.shown?.replied && b.shown.asker === (this.o.asker?.(chatId) ?? "")) b.shown.replied = false;
      if (b.inherited?.unused) return false;
      const kept = b.keep !== undefined;
      b.keep = undefined;
      const done = !kept && !b.takenOver && !b.challenge && (b.heldUntil ?? 0) <= now && !waitingOnUser(b.id);
      b.retained = !done || watched(b);
      return done;
    });
    // One the user is watching doesn't go blank under them: it closes when they stop watching.
    for (const b of done) if (watched(b)) b.finished = true;
    const closing = done.filter((b) => !watched(b));
    for (const b of closing) await this.close(b.id, "its task finished");
    if (closing.length) log.info("closed the finished task's browsers", { chatId, ids: closing.map((b) => b.id) });
    await this.stopIfUnused();
    return closing.map((b) => b.id);
  }

  private async closeIfFinished(b: Open): Promise<void> {
    if (!b.finished || watched(b) || b.takenOver || b.challenge || (b.heldUntil ?? 0) > this.now()) return;
    await this.close(b.id, "its task finished");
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
   * hands itself back once solved). The notes for the agent come with the message's turn.
   */
  handBackForMessage(chatId: string, asker?: string) {
    const notes: { id: string; note: string }[] = [];
    for (const b of this.open.values())
      if (b.chatId === chatId && (!b.inherited || b.inherited.asker === (asker ?? this.o.asker?.(chatId))) && b.takenOver && !b.challenge) {
        notes.push({ id: b.id, note: this.handBack(b.id, "message").note });
      }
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
    // A widget still drawing itself gets up to 4 s to show up before the page counts as having none: once, not at
    // every step on a page whose widget never draws.
    let loading = await widgetLoading(page);
    if (loading && this.widgetWaited.get(page) !== loading) {
      for (let i = 0; i < 8 && loading; i++) {
        this.widgetWaited.set(page, loading);
        await Bun.sleep(500);
        loading = await widgetLoading(page);
      }
    }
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
    this.notStale();
    const b = this.open.get(id);
    if (!b || b.challenge) return;
    b.challenge = vendor;
    b.takenOver = true;
    b.heldUntil = this.now() + HOLD_MS;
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
    const run = (b.inputs ?? Promise.resolve()).then(async () => {
      while (this.moving) await this.afterMove();
      return this.inputNow(id, p);
    });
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
    b.inputAt = this.now();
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
    // A page mid-move: watched once it's reopened.
    while (this.moving) await this.afterMove();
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
    // A page mid-move: streamed once it's reopened (the move streams the views it had itself, videoOn).
    while (this.moving) await this.afterMove();
    return this.videoOn(id, watcherId, track, maxWidth, opts);
  }

  private async videoOn(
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
      b.video = { watcherId, keyframe: s.keyframe, stop: s.stop, track, maxWidth };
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
    const paced = (ack: () => void) => {
      ackAt = Math.max(Date.now(), ackAt + FRAME_GAP_MS);
      setTimeout(ack, ackAt - Date.now());
    };
    let held: { frame: Frame; acks: (() => void)[] } | undefined;
    let heldTimer: ReturnType<typeof setTimeout> | undefined;
    const retry = () => {
      if (!held) return;
      if (!send(held.frame)) return void (heldTimer = setTimeout(retry, 250));
      const { acks } = held;
      held = undefined;
      for (const ack of acks) paced(ack);
    };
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
        // Backed up everywhere: the frame waits here, and Chrome is asked for the next only once a watcher took it
        // (acked after 250 ms, Chrome kept sending the frames they dropped as fast as a watched page's: from a
        // browser machine, all of them over its link to the assistant). Otherwise the next is asked for no sooner
        // than FRAME_GAP_MS after the last: Chrome sends one new frame per ack, so at most 15 a second (owner,
        // 2026-12-05), and the next frame it sends is the page as it is then (none of the changes is skipped, as
        // everyNthFrame does).
        if (held) {
          held.frame = frame;
          held.acks.push(ack);
          return;
        }
        if (!send(frame)) {
          held = { frame, acks: [ack] };
          return void (heldTimer = setTimeout(retry, 250));
        }
        paced(ack);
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
    log.info("streaming a browser as pictures", { id: b.id });
    return off;
    function off() {
      clearInterval(quiet);
      clearTimeout(heldTimer);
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
    // Pages mid-move are neither idle nor closable: the next sweep sees them.
    if (this.sweeping || this.moving) return;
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
      const waiting = (b.takenOver && !b.challenge) || watched(b) || (b.heldUntil ?? 0) > now;
      if (b.lastUsedAt < cutoff && !waiting) {
        log.info("closing idle browser", { id: b.id });
        const unsolved = b.challenge ? this.info(b) : undefined;
        const card = b.cards?.at(-1);
        await this.close(b.id, "unused");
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
    if (this.moving) return;
    const keep = await this.context?.then((e) => e.keepAlive).catch(() => false);
    if (!this.open.size && !this.opening && this.context && !keep) {
      const ctx = this.context;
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

  private forget(id: string, why?: string) {
    const b = this.open.get(id);
    if (!b) return;
    if (why) {
      log.info("a browser went away", { id, why });
      this.remember(id, why);
    }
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
      openedAt: b.openedAt,
      lastUsedAt: b.lastUsedAt,
      paused: b.paused,
    };
  }

  /** Chrome on this machine (or the person's own Chrome): what a session runs in when not on the browser machine. */
  private async launchHere(chatId?: string): Promise<Engine> {
    const kind = this.o.engine?.() ?? "chrome";
    const launched = this.o.launch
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
    return !this.o.machine || kind === "your-chrome" ? launched : this.o.machine.local(launched);
  }

  /** The browser went away (a crash, or it was closed): its pages are forgotten; the next open relaunches. */
  private watchEngine(engine: Engine, launching: () => Promise<Engine>): void {
    engine.onClose(() => {
      if (this.context !== launching()) return;
      // Not stopped by us (stopIfUnused clears the context first): it crashed, or the cap's kill took Chrome itself.
      this.context = undefined;
      for (const [id, b] of [...this.open]) this.forget(id, this.crashedWhy(b.chatId));
      this.local = false;
    });
  }

  private ctx(chatId?: string): Promise<Engine> {
    if (!this.context) {
      const launching: Promise<Engine> = (async () => {
        await this.stopping;
        mkdirSync(this.o.profileDir, { recursive: true });
        const kind = this.o.engine?.() ?? "chrome";
        // Where this session runs (the person's own Chrome is always theirs): chosen here, and changed only when this
        // server's own Chrome is throttled for a while (maybeMove).
        const remote = kind !== "your-chrome" ? await this.o.machine?.open() : undefined;
        const engine = remote ?? (await this.launchHere(chatId));
        this.moved = false;
        this.watchEngine(engine, () => launching);
        this.local = !remote && kind !== "your-chrome";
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
