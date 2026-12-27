import { AsyncLocalStorage } from "node:async_hooks";
import { logger } from "../core/log.ts";
import { WaitError } from "../core/wait-error.ts";

const log = logger("browser");

/**
 * How long the action at the head of a page's queue may run before the next one goes ahead anyway: a stuck action
 * never holds its page for good. Room for a page load; a wait on the user (a card) leaves the queue meanwhile (outside).
 */
export const TAB_STUCK_MS = 30_000;
/**
 * How long an action waits for its turn at most: then it does nothing and says to try again. With the action's own
 * time, under the engines' MCP call timeout (60 s): an action never runs after its call has been given up.
 */
export const TAB_WAIT_MS = 40_000;
/**
 * All the waiting one call may do, its turn and a wait on the user (outside) together: the action itself then still
 * ends before the engines' MCP call timeout.
 */
export const TAB_CALL_MS = 45_000;

/** Stopped while waiting for the page: nothing was done. */
export class TabWaitStopped extends Error {
  constructor() {
    super("Stopped: nothing was done on the page.");
  }
}

interface Entry {
  /** Resolves when the action starts (one that gave up waiting: when the one it waited for did). */
  started: Promise<void>;
  /** When it started. */
  startedAt(): number | undefined;
  /** Resolves when the action ends (one that gave up waiting: when the one it waited for does). */
  done: Promise<void>;
}

/** The place an action holds in its page's queue, while it runs. */
interface Place {
  id: string;
  signal?: AbortSignal;
  /** When the call came: its waits end by TAB_CALL_MS after it. */
  came: number;
  release: () => void;
  /** Its run ended, or it's waiting outside already: outside() takes no turn for it. */
  ended?: boolean;
  outside?: boolean;
}

/**
 * One queue per page: the agent's actions on a browser (typing, clicks, navigation, the page read after them) run one
 * at a time, in the order they came. Typing goes key by key into whatever has focus, so two typings at once in one tab
 * mixed their letters (an engine runs a step's tool calls in parallel). Different browsers still run in parallel.
 */
export class TabQueue {
  private readonly last = new Map<string, Entry>();
  private readonly current = new AsyncLocalStorage<Place>();

  constructor(
    private readonly stuckMs = TAB_STUCK_MS,
    private readonly waitMs = TAB_WAIT_MS,
    private readonly callMs = TAB_CALL_MS,
  ) {}

  async run<T>(id: string, fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const came = Date.now();
    const place: Place = { id, ...(signal ? { signal } : {}), came, release: await this.take(id, signal, this.waitMs) };
    try {
      return await this.current.run(place, fn);
    } finally {
      place.ended = true;
      place.release();
    }
  }

  /**
   * A wait on something other than the page (the user's answer on a card), inside an action: the page's other actions
   * go on meanwhile. `wait` gets the time the call has left; when `again` says the action goes on with the page, it
   * takes its turn again (within that time, or the busy error: what it waited for, an approval, stays for the next call).
   */
  async outside<T>(wait: (msLeft: number) => Promise<T>, again: (result: T) => boolean): Promise<T> {
    const place = this.current.getStore();
    if (!place) return wait(this.callMs);
    const left = () => place.came + this.callMs - Date.now();
    if (place.ended || place.outside) return wait(Math.max(0, left()));
    place.release();
    place.release = () => {};
    place.outside = true;
    let result: T;
    try {
      result = await wait(Math.max(0, left()));
    } finally {
      place.outside = false;
    }
    if (again(result) && !place.ended) {
      const release = await this.take(place.id, place.signal, left());
      // Its run ended meanwhile: nobody would give the turn up.
      if (place.ended) release();
      else place.release = release;
    }
    return result;
  }

  /** Waits for the page's turn (at most `waitMs`): the function that gives it up. */
  private async take(id: string, signal: AbortSignal | undefined, waitMs: number): Promise<() => void> {
    if (signal?.aborted) throw new TabWaitStopped();
    const before = this.last.get(id);
    let start!: (v: void | PromiseLike<void>) => void;
    let end!: (v: void | PromiseLike<void>) => void;
    const own: { at?: number; gaveUp?: boolean } = {};
    const entry: Entry = {
      started: new Promise((r) => (start = r)),
      startedAt: () => (own.gaveUp ? before?.startedAt() : own.at),
      done: new Promise((r) => (end = r)),
    };
    this.last.set(id, entry);
    try {
      if (before) await this.turnAfter(id, before, signal, waitMs);
    } catch (err) {
      // Its place goes to the action it waited for: the next one waits for that one as it would have for this.
      own.gaveUp = true;
      start(before!.started);
      end(before!.done);
      void before!.done.then(() => this.last.get(id) === entry && this.last.delete(id));
      throw err;
    }
    own.at = Date.now();
    start();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      end();
      if (this.last.get(id) === entry) this.last.delete(id);
    };
  }

  private busy(): WaitError {
    return new WaitError("KrewBot: another step is still running in this browser. Make the same call again in a moment.");
  }

  /** Waits until the action before has ended, or has run for stuckMs; at most waitMs in all, and never past a stop. */
  private async turnAfter(id: string, before: Entry, signal: AbortSignal | undefined, waitMs: number): Promise<void> {
    const giveUpAt = Date.now() + Math.min(waitMs, this.waitMs);
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const after = <T>(ms: number, value: T) => new Promise<T>((r) => timers.push(setTimeout(() => r(value), Math.max(0, ms))));
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<"stopped">((r) => {
      onAbort = () => r("stopped");
      signal?.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const began = await Promise.race([
        before.started.then(() => "began" as const),
        stopped,
        after(giveUpAt - Date.now(), "late" as const),
      ]);
      if (began === "stopped") throw new TabWaitStopped();
      if (began === "late") throw this.busy();
      const stuckAt = Math.min((before.startedAt() ?? Date.now()) + this.stuckMs, giveUpAt);
      const ended = await Promise.race([
        before.done.then(() => "ended" as const),
        stopped,
        after(stuckAt - Date.now(), stuckAt < giveUpAt ? ("stuck" as const) : ("late" as const)),
      ]);
      if (ended === "stopped") throw new TabWaitStopped();
      if (ended === "late") throw this.busy();
      if (ended === "stuck") log.warn("an earlier step on the page is still running: going ahead", { browser: id });
    } finally {
      for (const t of timers) clearTimeout(t);
      if (onAbort) signal?.removeEventListener("abort", onAbort);
    }
  }
}
