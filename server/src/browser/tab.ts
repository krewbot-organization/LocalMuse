// One browser tab driven over raw CDP (design §14), the browser-harness way: the accessibility tree for
// reading, coordinates and real input events for acting, and only this tab (plus its own cross-site
// iframes) attached. No Playwright, nothing injected into the page's own JavaScript world.
import { type Cdp, CdpError } from "./cdp.ts";
import { logger } from "../core/log.ts";
import { DATE_TYPES, dateFieldValue, type DateType } from "./date-fields.ts";

const log = logger("browser");

/** Where an element lives: the CDP session of its frame, and its DOM node. */
interface NodeRef {
  session: string;
  backendNodeId: number;
  /** As the snapshot showed it (`button "Send"`), when it had a name: to find it again once re-rendered. */
  shown?: string;
  /** Its role in the snapshot (`option`, `button`…). */
  role?: string;
}

/** A cross-site iframe attached to this tab: its own session, inside a frame of its parent session. */
interface ChildFrame {
  session: string;
  parent: string;
  frameId: string;
}

interface AXNode {
  nodeId: string;
  ignored?: boolean;
  role?: { value?: string };
  name?: { value?: string };
  value?: { value?: unknown };
  properties?: { name: string; value: { value?: unknown } }[];
  childIds?: string[];
  backendDOMNodeId?: number;
  frameId?: string;
}

export interface TabEvents {
  /** The tab went away (closed, crashed, or its browser did). */
  close: () => void;
  /** The top frame navigated (the URL changed). */
  navigated: (url: string) => void;
  load: () => void;
}

const KEYS: Record<string, { code: string; keyCode: number; text?: string }> = {
  Enter: { code: "Enter", keyCode: 13, text: "\r" },
  NumpadEnter: { code: "NumpadEnter", keyCode: 13, text: "\r" },
  Tab: { code: "Tab", keyCode: 9 },
  Escape: { code: "Escape", keyCode: 27 },
  Backspace: { code: "Backspace", keyCode: 8 },
  Delete: { code: "Delete", keyCode: 46 },
  Space: { code: "Space", keyCode: 32, text: " " },
  " ": { code: "Space", keyCode: 32, text: " " },
  ArrowUp: { code: "ArrowUp", keyCode: 38 },
  ArrowDown: { code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { code: "ArrowRight", keyCode: 39 },
  Home: { code: "Home", keyCode: 36 },
  End: { code: "End", keyCode: 35 },
  PageUp: { code: "PageUp", keyCode: 33 },
  PageDown: { code: "PageDown", keyCode: 34 },
};
const MODIFIERS: Record<string, number> = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, command: 4, shift: 8 };

/** Object groups of the browser reads, one per call: two at once mustn't free each other's objects. */
let groups = 0;

/** The key event Tab.press sends for a combo ("Shift+Enter", "a", " "): what the page gets, whatever it's called. */
export function keyFor(combo: string) {
  const parts = combo.split("+").map((p) => p.trim());
  const key = parts.pop() || "+";
  const modifiers = parts.reduce((m, p) => m | (MODIFIERS[p.toLowerCase()] ?? 0), 0);
  const def = KEYS[key] ?? KEYS[key[0]!.toUpperCase() + key.slice(1)];
  const printable = !def && key.length === 1;
  const k = def ? (key === " " ? " " : key === "Space" ? " " : key) : key;
  const text = modifiers & 6 ? undefined : (def?.text ?? (printable ? key : undefined));
  return {
    key: k,
    code: def?.code ?? (printable ? (/[a-z]/i.test(key) ? `Key${key.toUpperCase()}` : /\d/.test(key) ? `Digit${key}` : "") : key),
    windowsVirtualKeyCode: def?.keyCode ?? (printable ? key.toUpperCase().charCodeAt(0) : 0),
    modifiers,
    text,
    named: !!def,
  };
}

/** Roles drawn as lines in a snapshot only when they have a name; otherwise their children move up. */
const STRUCTURAL = new Set([
  "generic",
  "none",
  "presentation",
  "RootWebArea",
  "WebArea",
  "group",
  "LayoutTable",
  "LayoutTableRow",
  "LayoutTableCell",
  "Section",
]);
const SKIP = new Set(["InlineTextBox", "LineBreak", "ListMarker"]);
/** Chrome's roles for date and time fields (<input type=date>, datetime-local, month, week, time). */
const DATE_ROLES = new Set(["Date", "DateTime", "InputTime"]);
/** How each date or time field is typed: whole, in the form its value keeps (date-fields.ts). */
const DATE_FORMATS: Record<string, string> = {
  date: "type the date as YYYY-MM-DD",
  "datetime-local": "type the date and time as YYYY-MM-DDTHH:MM",
  month: "type the month as YYYY-MM",
  week: "type the week as YYYY-Www",
  time: "type the time as HH:MM",
};
/** Roles shown at the top of a snapshot (pop-ups and chat windows a page often puts at its very end). */
const DIALOGS = new Set(["dialog", "alertdialog"]);
/** Roles whose text children are just their name. */
const NAMED_BY_CONTENT = new Set([
  "button",
  "link",
  "heading",
  "menuitem",
  "tab",
  "option",
  "cell",
  "columnheader",
  "rowheader",
  "listitem",
  "treeitem",
  "checkbox",
  "radio",
  "switch",
  "label",
]);

/** Only a Mac hides KrewBot's windows (or minimizes the user's Chrome's); elsewhere they're on a screen and paint. */
/** The element that has focus in this frame's document, through open shadow roots. */
function focusedElement() {
  let el = document.activeElement as any;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  return el ?? null;
}

/** What has focus in this frame: a field that takes typing, a frame (look inside it), or neither. */
const FOCUS_KIND = `() => {
  const el = (${focusedElement.toString()})();
  if (document.designMode === "on") return "field";
  if (!el || el.disabled || el.readOnly) return "none";
  if (el.tagName === "IFRAME" || el.tagName === "FRAME") return "frame";
  if (el.isContentEditable || el.tagName === "TEXTAREA") return "field";
  const untyped = ["button", "checkbox", "radio", "submit", "reset", "file", "image", "range", "color", "hidden"];
  return el.tagName === "INPUT" && !untyped.includes(String(el.type).toLowerCase()) ? "field" : "none";
}`;

export const HIDDEN_WINDOWS = process.platform === "darwin";

/**
 * Pages are told the user prefers reduced motion (as a real setting in the OS would), on Linux only: there the
 * screen is a server's virtual one, painted by the CPU, and many sites then stop their animations. On a
 * performance-2x Machine (2026-12-05) it took pch.com from 30 to 13 CPU-seconds a minute, and with software
 * compositing (chrome.ts) from 8 to under 4. A Mac's Chrome paints on its GPU and keeps the pages as they are.
 */
export const REDUCE_MOTION = process.platform === "linux";

/** Thrown for things the agent should hear about plainly (a stale ref, an element that isn't visible). */
export class TabError extends Error {}

/** A ref whose element is still on the page but not drawn: hidden, or an option of a closed drop-down. */
export class NotShown extends TabError {
  constructor(
    readonly ref: string,
    readonly where: "select" | "hidden",
  ) {
    super(
      where === "select"
        ? `${ref} is an option of a drop-down list: click it to choose it, or use browser_select.`
        : `${ref} is on the page but not shown (hidden, or inside something closed): open what holds it, or take a fresh snapshot.`,
    );
  }
}

/** A ref whose element is gone: the page re-rendered or removed it. */
export class StaleRef extends TabError {
  constructor(
    readonly tab: Tab,
    readonly ref: string,
  ) {
    super(`There's no element ${ref} on the page now (it changed): take a fresh snapshot.`);
  }
}

// Some sites request a passkey even when PublicKeyCredential is absent. Decline immediately, like
// cancelling the native dialog, so the page can offer another sign-in method. No credential data
// leaves the page. Other credential requests still go directly to the browser.
const HOSTED_PASSKEY_POLICY = `(() => {
  if (!globalThis.CredentialsContainer) return;
  const proto = CredentialsContainer.prototype;
  for (const method of ["get", "create"]) {
    const original = proto[method];
    proto[method] = function(options) {
      if (options?.publicKey) return Promise.reject(new DOMException("Passkeys are unavailable in this browser.", "NotAllowedError"));
      return Reflect.apply(original, this, arguments);
    };
  }
})();`;

export class Tab {
  private _url: string;
  private refs = new Map<string, NodeRef>();
  private refOfNode = new Map<string, string>();
  private refCounter = 0;
  private children = new Map<string, ChildFrame>();
  /** Popups the page opened (target ids), and their sessions and their iframes' (all guarded). */
  private popups = new Set<string>();
  private popupSessions = new Set<string>();
  private worlds = new Map<string, number>();
  private lifecycle = new Map<string, number>();
  /** Navigations of the top frame requested or started so far; and whether one is still loading. */
  private navigations = 0;
  private navigating = false;
  /** The left button is held (the user's press and hold or drag in the live view). */
  private buttonDown = false;
  private handlers: { [K in keyof TabEvents]: Set<TabEvents[K]> } = { close: new Set(), navigated: new Set(), load: new Set() };
  private stops: (() => void)[] = [];
  /** JavaScript dialogs the page showed since the agent last looked (they're answered at once). */
  private dialogs: string[] = [];
  closed = false;
  /** Its page crashed (its renderer died: on a hosted machine, most likely the browser's memory cap). */
  crashed = false;
  /** A password or vault secret was typed into this page: the harness's js() waits for the next one (harness-gate.ts). */
  secretTyped = false;

  private constructor(
    readonly cdp: Cdp,
    readonly targetId: string,
    /** The tab's own (top frame) session. */
    readonly session: string,
    url: string,
    private readonly guard: () => number[],
    private readonly reduceMotion: boolean,
    private readonly hosted: boolean,
  ) {
    this._url = url;
  }

  /** Attaches to an existing target (one we created) and sets it up. */
  static async attach(
    cdp: Cdp,
    targetId: string,
    guard: () => number[] = () => [],
    options: { reduceMotion?: boolean; hosted?: boolean } = {},
  ): Promise<Tab> {
    await watchForPopups(cdp);
    const { sessionId } = await cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId, flatten: true });
    const info = await cdp.send<{ targetInfo: { url: string } }>("Target.getTargetInfo", { targetId });
    const tab = new Tab(cdp, targetId, sessionId, info.targetInfo.url, guard, options.reduceMotion ?? REDUCE_MOTION, !!options.hosted);
    ownersOf(cdp).set(targetId, tab);
    await tab.setUp();
    return tab;
  }

  /**
   * A popup this tab (or one of its popups) opened, caught paused before it loads anything: it gets
   * the same guard as the tab, then runs. It isn't one of the agent's browsers; it closes with the tab.
   */
  async adoptPopup(session: string, targetId: string): Promise<void> {
    this.popups.add(targetId);
    this.popupSessions.add(session);
    ownersOf(this.cdp).set(targetId, this);
    await this.setUpFrame(session);
    await this.cdp.send("Runtime.runIfWaitingForDebugger", {}, session).catch(() => {});
    log.info("guarded a popup the page opened", { tab: this.targetId, popup: targetId });
  }

  private async setUp() {
    const s = this.session;
    const c = this.cdp;
    this.stops.push(
      c.on("Target.detachedFromTarget", (p: { sessionId: string }) => {
        if (p.sessionId === this.session) this.gone();
        const child = this.children.get(p.sessionId);
        if (child) this.children.delete(p.sessionId);
        this.popupSessions.delete(p.sessionId);
      }),
      c.on("Target.targetDestroyed", (p: { targetId: string }) => {
        if (this.popups.delete(p.targetId)) ownersOf(c).delete(p.targetId);
        if (p.targetId === this.targetId) this.gone();
      }),
      c.on("Target.targetCrashed", (p: { targetId: string }) => {
        if (p.targetId !== this.targetId) return;
        this.crashed = true;
        this.gone();
      }),
      c.onClose(() => this.gone()),
      c.on(
        "Page.frameNavigated",
        (p: { frame: { id: string; parentId?: string; url: string; urlFragment?: string } }) => {
          // Its isolated worlds went with the old document (they're kept per session and frame).
          for (const key of this.worlds.keys()) if (key.endsWith(`/${p.frame.id}`)) this.worlds.delete(key);
          if (p.frame.parentId) return;
          this._url = p.frame.url + (p.frame.urlFragment ?? "");
          this.secretTyped = false;
          // A new document: its nodes, and so the refs, are new.
          this.refs.clear();
          this.refOfNode.clear();
          for (const fn of this.handlers.navigated) fn(this._url);
        },
        s,
      ),
      c.on(
        "Page.navigatedWithinDocument",
        (p: { frameId: string; url: string }) => {
          if (p.frameId === this.targetId) {
            this._url = p.url;
            for (const fn of this.handlers.navigated) fn(this._url);
          }
        },
        s,
      ),
      c.on("Page.loadEventFired", () => this.handlers.load.forEach((fn) => fn()), s),
      // An alert, confirm, prompt or "leave this page?" blocks the page, and every call into it, until
      // it's answered: answer at once, the cautious way (confirm and prompt cancelled; leaving allowed,
      // since that's what the agent asked for), and tell the agent.
      c.on(
        "Page.javascriptDialogOpening",
        (p: { type: "alert" | "confirm" | "prompt" | "beforeunload"; message: string }) => {
          const accept = p.type === "alert" || p.type === "beforeunload";
          void c.send("Page.handleJavaScriptDialog", { accept }, s).catch(() => {});
          const what = { alert: "an alert", confirm: "a confirm dialog", prompt: "a prompt", beforeunload: "a “leave this page?” dialog" }[
            p.type
          ];
          const answer = { alert: "closed it", confirm: "cancelled it", prompt: "cancelled it", beforeunload: "left the page" }[p.type];
          this.dialogs.push(`The page showed ${what}${p.message ? `: “${p.message.slice(0, 300)}”` : ""} (KrewBot ${answer}).`);
          log.info("page dialog answered", { type: p.type, accept });
        },
        s,
      ),
      c.on(
        "Page.lifecycleEvent",
        (p: { frameId: string; name: string }) => {
          if (p.frameId !== this.targetId) return;
          if (p.name === "init") this.lifecycle.clear();
          this.lifecycle.set(p.name, Date.now());
          if (p.name === "DOMContentLoaded") this.navigating = false;
        },
        s,
      ),
      // A click or key that submits a form or follows a link starts a navigation a moment later.
      c.on(
        "Page.frameRequestedNavigation",
        (p: { frameId: string; disposition?: string }) => {
          // A new tab (target=_blank) or a download never loads in this frame: it'd wait forever.
          if (p.frameId !== this.targetId || (p.disposition && p.disposition !== "currentTab")) return;
          this.navigations++;
          this.navigating = true;
        },
        s,
      ),
      c.on(
        "Page.frameStartedLoading",
        (p: { frameId: string }) => {
          if (p.frameId !== this.targetId) return;
          this.navigations++;
          this.navigating = true;
        },
        s,
      ),
      c.on(
        "Page.frameStoppedLoading",
        (p: { frameId: string }) => {
          if (p.frameId === this.targetId) this.navigating = false;
        },
        s,
      ),
      // Its cross-site iframes run in their own processes: attach to those (never to other tabs).
      c.on(
        "Target.attachedToTarget",
        (p: { sessionId: string; targetInfo: { type: string; targetId: string }; waitingForDebugger: boolean }, parent?: string) => {
          if (!parent) return;
          // A popup's iframes: guarded like it.
          if (this.popupSessions.has(parent)) {
            if (p.targetInfo.type === "iframe") this.popupSessions.add(p.sessionId);
            const setUp = p.targetInfo.type === "iframe" ? this.setUpFrame(p.sessionId) : Promise.resolve();
            void setUp.finally(() => c.send("Runtime.runIfWaitingForDebugger", {}, p.sessionId).catch(() => {}));
            return;
          }
          if (parent !== this.session && !this.children.has(parent)) return;
          if (p.targetInfo.type !== "iframe") {
            void c.send("Runtime.runIfWaitingForDebugger", {}, p.sessionId).catch(() => {});
            return;
          }
          this.children.set(p.sessionId, { session: p.sessionId, parent, frameId: p.targetInfo.targetId });
          void this.setUpFrame(p.sessionId).finally(() => c.send("Runtime.runIfWaitingForDebugger", {}, p.sessionId).catch(() => {}));
        },
      ),
      c.on("Fetch.requestPaused", (p: { requestId: string; request: { url: string } }, session?: string) => {
        if (session !== this.session && !this.children.has(session ?? "") && !this.popupSessions.has(session ?? "")) return;
        void this.guardRequest(p, session!);
      }),
    );
    await this.setUpFrame(s);
    await c.send("Page.setLifecycleEventsEnabled", { enabled: true }, s).catch(() => {});
  }

  private async setUpFrame(session: string) {
    const c = this.cdp;
    await Promise.all([
      c.send("Page.enable", {}, session),
      // A native prompt blocks clicks and keys, and the live view only controls the page.
      ...(this.hosted ? [c.send("Page.addScriptToEvaluateOnNewDocument", { source: HOSTED_PASSKEY_POLICY }, session)] : []),
      c.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, session),
      // Each frame in its own process (cross-site iframes, ads mostly) and each popup is told too.
      ...(this.reduceMotion
        ? [c.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-reduced-motion", value: "reduce" }] }, session)]
        : []),
      // Pages can never reach this server's own ports (design §14): only loopback requests are looked at.
      c.send(
        "Fetch.enable",
        {
          patterns: ["*://127.0.0.1*", "*://localhost*", "*://[::1]*", "*://0.0.0.0*", "*://*.localhost*", "file://*"].map(
            (urlPattern) => ({
              urlPattern,
            }),
          ),
        },
        session,
      ),
    ]).catch((err) => log.debug("frame setup", { error: String(err) }));
  }

  private async guardRequest(p: { requestId: string; request: { url: string } }, session: string) {
    let block: boolean;
    try {
      const u = new URL(p.request.url);
      block = u.protocol === "file:" || this.guard().includes(Number(u.port || (u.protocol === "https:" ? 443 : 80)));
    } catch {
      block = true;
    }
    await (
      block
        ? this.cdp.send("Fetch.failRequest", { requestId: p.requestId, errorReason: "BlockedByClient" }, session)
        : this.cdp.send("Fetch.continueRequest", { requestId: p.requestId }, session)
    ).catch(() => {});
  }

  private gone() {
    if (this.closed) return;
    this.closed = true;
    const owners = ownersOf(this.cdp);
    owners.delete(this.targetId);
    for (const popup of this.popups) {
      owners.delete(popup);
      void this.cdp.send("Target.closeTarget", { targetId: popup }).catch(() => {});
    }
    for (const stop of this.stops) stop();
    for (const fn of this.handlers.close) fn();
  }

  /** The dialogs the page showed since the last call, as lines for the agent. */
  takeDialogs(): string[] {
    return this.dialogs.splice(0);
  }

  on<K extends keyof TabEvents>(event: K, fn: TabEvents[K]): () => void {
    this.handlers[event].add(fn);
    return () => void this.handlers[event].delete(fn);
  }

  /** A raw CDP call on this tab's session (the screencast uses it). */
  send<T = any>(method: string, params: Record<string, unknown> = {}): Promise<T> {
    return this.cdp.send<T>(method, params, this.session);
  }

  url(): string {
    return this._url;
  }

  async title(): Promise<string> {
    return String((await this.evaluate(() => document.title).catch(() => "")) ?? "");
  }

  // ---- Navigation -------------------------------------------------------------------------------

  async goto(url: string, timeout = 30_000): Promise<void> {
    this.lifecycle.clear();
    const r = await this.send<{ errorText?: string }>("Page.navigate", { url });
    if (r.errorText) throw new TabError(`Couldn't load ${url}: ${r.errorText}`);
    await this.waitForLoad("domcontentloaded", timeout);
  }

  /** Replaces the document with this HTML (tests, and pages the server renders itself). */
  async setContent(html: string): Promise<void> {
    await this.send("Page.setDocumentContent", { frameId: this.targetId, html });
    this.refs.clear();
    this.refOfNode.clear();
  }

  /** Returning to an exact checkout already loaded here sends no new query to this origin. */
  async visitedCheckout(url: URL): Promise<boolean> {
    if (
      !/^\/(?:(?:convenience|consumer)\/)?checkout(?:\/|$)/i.test(url.pathname) ||
      url.username ||
      url.password ||
      !URL.canParse(this.url()) ||
      url.origin !== new URL(this.url()).origin
    )
      return false;
    const history = await this.send<{ entries: { url: string }[] }>("Page.getNavigationHistory").catch(() => undefined);
    return history?.entries.some((entry) => entry.url === url.href) ?? false;
  }

  async goBack(timeout = 15_000): Promise<void> {
    const h = await this.send<{ currentIndex: number; entries: { id: number }[] }>("Page.getNavigationHistory");
    const entry = h.entries[h.currentIndex - 1];
    if (!entry) throw new TabError("There's no page to go back to.");
    this.lifecycle.clear();
    await this.send("Page.navigateToHistoryEntry", { entryId: entry.id });
    await this.waitForLoad("domcontentloaded", timeout);
  }

  /** Waits for the document to be parsed (domcontentloaded), fully loaded, or quiet on the network. */
  async waitForLoad(state: "domcontentloaded" | "load" | "networkidle", timeout = 10_000): Promise<boolean> {
    const event = { domcontentloaded: "DOMContentLoaded", load: "load", networkidle: "networkIdle" }[state];
    const until = Date.now() + timeout;
    while (Date.now() < until && !this.closed) {
      if (this.lifecycle.has(event)) return true;
      // While a new document loads, the old one's readyState says nothing about it.
      if (state !== "networkidle" && !this.navigating) {
        const ready = await this.evaluate(() => document.readyState).catch(() => "loading");
        if (ready === "complete" || (state === "domcontentloaded" && ready === "interactive")) return true;
      }
      await Bun.sleep(100);
    }
    return false;
  }

  /**
   * Waits until the page stops changing (its text and element count the same for `quietMs`), at most
   * `timeout`: an "Add to cart" panel or a results list updates a moment after the click that caused it.
   */
  async waitForQuiet(quietMs = 500, timeout = 2_000): Promise<void> {
    const until = Date.now() + timeout;
    const look = () =>
      this.evaluate(() => `${document.getElementsByTagName("*").length}:${(document.body?.innerText ?? "").length}`).catch(() => "");
    let last = await look();
    let since = Date.now();
    while (Date.now() < until && !this.closed) {
      await Bun.sleep(150);
      const now = await look();
      if (now !== last) {
        last = now;
        since = Date.now();
      } else if (Date.now() - since >= quietMs) return;
    }
  }

  /** Waits until this text shows on the page (any frame on this tab's session). */
  async waitForText(text: string, timeout: number): Promise<boolean> {
    const until = Date.now() + timeout;
    while (Date.now() < until && !this.closed) {
      const found = await this.evaluate((t: string) => (document.body?.innerText ?? "").includes(t), text).catch(() => false);
      if (found) return true;
      await Bun.sleep(250);
    }
    return false;
  }

  // ---- Running code in the page -----------------------------------------------------------------

  /**
   * Runs a function in the top frame, in an isolated world: it sees the DOM but not the page's own
   * scripts, and they can't see it.
   */
  async evaluate<A, R>(fn: ((arg: A) => R) | string, arg?: A): Promise<Awaited<R>> {
    return this.evaluateIn(this.session, this.targetId, fn, arg);
  }

  /** The same function in every frame of the tab (same-site and cross-site iframes too). */
  async evaluateAll<A, R>(fn: ((arg: A) => R) | string, arg?: A, unread?: () => void): Promise<Awaited<R>[]> {
    const out: Awaited<R>[] = [];
    for (const session of [this.session, ...this.children.keys()]) {
      const frames = await this.frameIds(session).catch(() => (unread?.(), [] as string[]));
      for (const frameId of frames) {
        const r = await this.evaluateIn(session, frameId, fn, arg).catch(() => (unread?.(), undefined));
        if (r !== undefined) out.push(r as Awaited<R>);
      }
    }
    return out;
  }

  /**
   * `fn` on each frame's focused element, found as a key finds it: through shadow roots, closed ones too (read
   * through the browser, which the page's own scripts can't do). `fn` gets null when nothing is focused, and
   * `closed` true when a closed root's focus couldn't be read.
   */
  async focusAll<R>(fn: string, unread?: () => void): Promise<R[]> {
    const out: R[] = [];
    for (const session of [this.session, ...this.children.keys()]) {
      const frames = await this.frameIds(session).catch(() => (unread?.(), [] as string[]));
      for (const frameId of frames) {
        const r = await this.focusIn<R>(session, frameId, fn).catch(() => (unread?.(), undefined));
        if (r !== undefined) out.push(r);
      }
    }
    return out;
  }

  private async focusIn<R>(session: string, frameId: string, fn: string): Promise<R> {
    const send = <T>(method: string, params: Record<string, unknown>) => this.cdp.send<T>(method, params, session);
    const objectGroup = `krewbot-focus-${++groups}`;
    const deep =
      "let el = this.activeElement; while (el && el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement; return el;";
    const first = (contextId: number) =>
      send<{ result: { objectId?: string } }>("Runtime.evaluate", {
        expression: `(function () { ${deep} }).call(document)`,
        contextId,
        objectGroup,
      });
    let contextId = await this.world(session, frameId);
    // The world went away with a navigation: a new one, once.
    let found = await first(contextId).catch((err: Error) => {
      if (/context/i.test(err.message)) return undefined;
      throw err;
    });
    if (!found) found = await first((contextId = await this.world(session, frameId, true)));
    try {
      let el = found.result.objectId;
      let closed = false;
      for (let depth = 0; el; depth++) {
        type Root = { backendNodeId: number; shadowRootType?: string };
        const { node } = await send<{ node: { shadowRoots?: Root[] } }>("DOM.describeNode", { objectId: el, depth: 1 });
        const root = node.shadowRoots?.find((r) => r.shadowRootType === "closed");
        if (!root) break;
        const inner =
          depth < 32
            ? await send<{ object: { objectId: string } }>("DOM.resolveNode", {
                backendNodeId: root.backendNodeId,
                executionContextId: contextId,
                objectGroup,
              })
                .then(({ object }) =>
                  send<{ result: { objectId?: string } }>("Runtime.callFunctionOn", {
                    objectId: object.objectId,
                    functionDeclaration: `function () { ${deep} }`,
                    objectGroup,
                  }),
                )
                .catch(() => undefined)
            : undefined;
        if (!inner) {
          closed = true;
          break;
        }
        // Nothing focused inside: the host itself has the focus.
        if (!inner.result.objectId) break;
        el = inner.result.objectId;
      }
      const r = await send<{ result: { value?: unknown }; exceptionDetails?: { exception?: { description?: string }; text: string } }>(
        "Runtime.callFunctionOn",
        {
          executionContextId: contextId,
          functionDeclaration: `function (el, closed) { return (${fn})(el, closed); }`,
          arguments: [el ? { objectId: el } : { value: null }, { value: closed }],
          returnByValue: true,
          objectGroup,
        },
      );
      if (r.exceptionDetails) throw new TabError(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
      return r.result.value as R;
    } finally {
      void send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
    }
  }

  /**
   * `fn` on each element whose `attribute` `matches`, in every frame and shadow root (closed ones too: read through
   * the browser), in the isolated world as `evaluate` runs: what a page's shortcut key (accesskey) would press.
   */
  async withAttribute<R>(attribute: string, matches: (value: string) => boolean, fn: string, unread?: () => void): Promise<R[]> {
    type Node = {
      backendNodeId: number;
      frameId?: string;
      attributes?: string[];
      children?: Node[];
      shadowRoots?: Node[];
      contentDocument?: Node;
    };
    const objectGroup = `krewbot-attribute-${++groups}`;
    const out: R[] = [];
    for (const session of [this.session, ...this.children.keys()]) {
      const send = <T>(method: string, params: Record<string, unknown>) => this.cdp.send<T>(method, params, session);
      // It turns on the DOM's events for this connection, which KrewBot doesn't otherwise use: off again at once.
      const doc = await send<{ root: Node }>("DOM.getDocument", { depth: -1, pierce: true }).catch(() => (unread?.(), undefined));
      void send("DOM.disable", {}).catch(() => {});
      if (!doc) continue;
      const found: { backendNodeId: number; frameId: string }[] = [];
      const walk = (n: Node, frameId: string) => {
        const a = n.attributes ?? [];
        for (let i = 0; i < a.length; i += 2)
          if (a[i]!.toLowerCase() === attribute && matches(a[i + 1]!)) found.push({ backendNodeId: n.backendNodeId, frameId });
        for (const c of [...(n.children ?? []), ...(n.shadowRoots ?? [])]) walk(c, frameId);
        if (n.contentDocument) walk(n.contentDocument, n.frameId ?? n.contentDocument.frameId ?? frameId);
      };
      // The document's own frame: the tab's (its id is the target's), or the child frame the session is for.
      walk(doc.root, doc.root.frameId ?? (session === this.session ? this.targetId : this.children.get(session)!.frameId));
      for (const { backendNodeId, frameId } of found) {
        const r = await this.world(session, frameId)
          .then((executionContextId) =>
            send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId, executionContextId, objectGroup }),
          )
          .then(({ object }) =>
            send<{ result: { value?: R } }>("Runtime.callFunctionOn", {
              objectId: object.objectId,
              functionDeclaration: `function () { return (${fn})(this); }`,
              returnByValue: true,
              objectGroup,
            }),
          )
          .catch(() => (unread?.(), undefined));
        if (r?.result.value !== undefined) out.push(r.result.value);
      }
      void send("Runtime.releaseObjectGroup", { objectGroup }).catch(() => {});
    }
    return out;
  }

  /**
   * Where the iframes of the top page whose address `matches` are, in viewport pixels: found through
   * the browser rather than the page, so a frame inside a closed shadow root (Cloudflare Turnstile's) is
   * found too. Hidden or tiny frames are left out.
   */
  async frameBoxes(matches: (url: string) => boolean): Promise<{ left: number; top: number; width: number; height: number }[]> {
    // Chrome keeps the part after # apart (hCaptcha says which frame is which there).
    type Tree = { frame: { id: string; url: string; urlFragment?: string }; childFrames?: Tree[] };
    const frames: { id: string; url: string }[] = [];
    const walk = (t: Tree, top: boolean) => {
      if (!top) frames.push({ id: t.frame.id, url: t.frame.url + (t.frame.urlFragment ?? "") });
      t.childFrames?.forEach((c) => walk(c, false));
    };
    walk((await this.send<{ frameTree: Tree }>("Page.getFrameTree")).frameTree, true);
    // Frames in another process (cross-site, as captcha widgets are) are children of their own.
    for (const child of this.children.values()) {
      if (child.parent !== this.session) continue;
      const tree = await this.cdp.send<{ frameTree: Tree }>("Page.getFrameTree", {}, child.session).catch(() => undefined);
      if (tree) frames.push({ id: child.frameId, url: tree.frameTree.frame.url + (tree.frameTree.frame.urlFragment ?? "") });
    }
    const boxes: { left: number; top: number; width: number; height: number }[] = [];
    for (const f of [...new Map(frames.map((f) => [f.id, f])).values()]) {
      if (!matches(f.url)) continue;
      const box = await (async () => {
        const { backendNodeId } = await this.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: f.id });
        const { model } = await this.send<{ model: { border: number[] } }>("DOM.getBoxModel", { backendNodeId });
        const xs = model.border.filter((_, i) => i % 2 === 0);
        const ys = model.border.filter((_, i) => i % 2 === 1);
        const left = Math.min(...xs);
        const top = Math.min(...ys);
        return { left, top, width: Math.max(...xs) - left, height: Math.max(...ys) - top };
      })().catch(() => undefined);
      if (box && box.width > 20 && box.height > 20) boxes.push(box);
    }
    return boxes;
  }

  private async frameIds(session: string): Promise<string[]> {
    type Tree = { frame: { id: string }; childFrames?: Tree[] };
    const { frameTree } = await this.cdp.send<{ frameTree: Tree }>("Page.getFrameTree", {}, session);
    const ids: string[] = [];
    const walk = (t: Tree) => {
      ids.push(t.frame.id);
      t.childFrames?.forEach(walk);
    };
    walk(frameTree);
    return ids;
  }

  private async world(session: string, frameId: string, fresh = false): Promise<number> {
    const key = `${session}/${frameId}`;
    if (!fresh && this.worlds.has(key)) return this.worlds.get(key)!;
    const { executionContextId } = await this.cdp.send<{ executionContextId: number }>(
      "Page.createIsolatedWorld",
      { frameId, worldName: "krewbot", grantUniveralAccess: false },
      session,
    );
    this.worlds.set(key, executionContextId);
    return executionContextId;
  }

  private async evaluateIn<A, R>(
    session: string,
    frameId: string,
    fn: ((arg: A) => R) | string,
    arg?: A,
    retry = true,
  ): Promise<Awaited<R>> {
    const contextId = await this.world(session, frameId, !retry);
    const r = await this.cdp
      .send<{ result: { value?: unknown }; exceptionDetails?: { exception?: { description?: string }; text: string } }>(
        "Runtime.evaluate",
        {
          expression: `(${fn.toString()})(${arg === undefined ? "" : JSON.stringify(arg)})`,
          contextId,
          returnByValue: true,
          awaitPromise: true,
        },
        session,
      )
      .catch((err: Error) => {
        if (retry && /context/i.test(err.message)) return undefined;
        throw err;
      });
    // The world went away with a navigation: make a new one, once.
    if (!r) return this.evaluateIn(session, frameId, fn, arg, false);
    if (r.exceptionDetails) throw new TabError(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value as Awaited<R>;
  }

  /** Runs a function with the element as `this`'s first argument, in the element's own frame. */
  async callOn<A, R>(ref: string, fn: ((el: any, arg: A) => R) | string, arg?: A): Promise<Awaited<R>> {
    const node = this.node(ref);
    const { object } = await this.cdp
      .send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId: node.backendNodeId }, node.session)
      .catch(() => {
        throw this.stale(ref);
      });
    const r = await this.cdp.send<{
      result: { value?: unknown };
      exceptionDetails?: { exception?: { description?: string }; text: string };
    }>(
      "Runtime.callFunctionOn",
      {
        objectId: object.objectId,
        functionDeclaration: `function(arg) { return (${fn.toString()})(this, arg); }`,
        arguments: [{ value: arg ?? null }],
        returnByValue: true,
        awaitPromise: true,
      },
      node.session,
    );
    void this.cdp.send("Runtime.releaseObject", { objectId: object.objectId }, node.session).catch(() => {});
    if (r.exceptionDetails) throw new TabError(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text);
    return r.result.value as Awaited<R>;
  }

  // ---- Reading: the accessibility snapshot ------------------------------------------------------

  /**
   * The page's accessibility tree as indented lines (`- role "name" [ref=eN]`), across its frames.
   * Refs stay the same for the same element until the page navigates.
   */
  async snapshot(): Promise<string> {
    const lines: string[] = [];
    const top: { dialogs: string[]; focused?: string } = { dialogs: [] };
    await this.frameSnapshot(this.session, undefined, 0, lines, new Set(), top);
    // What the user would look at first goes first, so a long page's cut can't hide it: the field with focus,
    // and open dialogs and pop-ups (a chat window, a cookie banner), which pages often put at the very end.
    const first = [...(top.focused ? [`Focused: ${top.focused.trim().replace(/^- /, "")}`] : []), ...top.dialogs];
    return [...first, ...(first.length ? ["", "The page:"] : []), ...lines].join("\n");
  }

  private async frameSnapshot(
    session: string,
    frameId: string | undefined,
    depth: number,
    out: string[],
    seen: Set<string>,
    top: { dialogs: string[]; focused?: string },
  ) {
    const key = `${session}/${frameId ?? "top"}`;
    if (seen.has(key)) return;
    seen.add(key);
    const { nodes } = await this.cdp.send<{ nodes: AXNode[] }>("Accessibility.getFullAXTree", frameId ? { frameId } : {}, session);
    const byId = new Map(nodes.map((n) => [n.nodeId, n]));
    const root = nodes[0];
    if (!root) return;
    const render = async (n: AXNode, d: number, inDialog = false): Promise<string[]> => {
      const role = n.role?.value ?? "";
      if (SKIP.has(role)) return [];
      const kids: string[] = [];
      // A date or time field: shown whole with the format it's typed in, never its month, day and year parts (typed
      // into one at a time, they couldn't take a date) or its picker button.
      const dated = DATE_ROLES.has(role) && !n.ignored ? await this.dateFormat(session, n) : undefined;
      for (const id of dated ? [] : (n.childIds ?? [])) {
        const c = byId.get(id);
        if (c) kids.push(...(await render(c, n.ignored || this.flattened(n) ? d : d + 1, inDialog || DIALOGS.has(role))));
      }
      // An iframe: its document is another tree (this session's, or a cross-site frame's own session).
      if (role === "Iframe" && n.backendDOMNodeId) {
        const inner: string[] = [];
        const frame = await this.cdp
          .send<{ node: { frameId?: string; contentDocument?: { frameId?: string } } }>(
            "DOM.describeNode",
            { backendNodeId: n.backendDOMNodeId },
            session,
          )
          .catch(() => undefined);
        const fid = frame?.node.contentDocument?.frameId ?? frame?.node.frameId;
        const child = [...this.children.values()].find((c) => c.frameId === fid);
        if (child) await this.frameSnapshot(child.session, undefined, d + 1, inner, seen, top).catch(() => {});
        else if (fid) await this.frameSnapshot(session, fid, d + 1, inner, seen, top).catch(() => {});
        return [`${"  ".repeat(d)}- iframe${this.refFor(session, n)}:`, ...inner];
      }
      if (n.ignored || this.flattened(n)) return kids;
      const name = String(n.name?.value ?? "")
        .replace(/\s+/g, " ")
        .trim();
      if (role === "StaticText") return name ? [`${"  ".repeat(d)}- text: ${name}`] : [];
      const attrs: string[] = [];
      for (const p of n.properties ?? []) {
        const v = p.value.value;
        if (p.name === "level" && v) attrs.push(`level=${v}`);
        else if (["checked", "pressed"].includes(p.name) && v && v !== "false") attrs.push(v === "mixed" ? `${p.name}=mixed` : p.name);
        else if (["disabled", "expanded", "selected", "required", "readonly", "focused"].includes(p.name) && v === true) attrs.push(p.name);
      }
      const value = n.value?.value;
      const valueText =
        value !== undefined && value !== "" && (dated || ["textbox", "searchbox", "combobox", "spinbutton", "slider"].includes(role))
          ? `: ${JSON.stringify(String(value).slice(0, 200))}`
          : "";
      const head = `${"  ".repeat(d)}- ${role}${name ? ` ${JSON.stringify(name.slice(0, 200))}` : ""}${attrs.map((a) => ` [${a}]`).join("")}${this.refFor(session, n)}${dated ? ` (${dated})` : ""}`;
      // Text children that only repeat the name add nothing.
      const own = NAMED_BY_CONTENT.has(role) && name ? kids.filter((k) => !/^\s*- text: /.test(k)) : kids;
      const lines = valueText
        ? // A field's text is its value, shown once.
          [head + valueText, ...own.filter((k) => !/^\s*- text: /.test(k))]
        : own.length === 1 && /^\s*- text: /.test(own[0]!)
          ? [`${head}: ${own[0]!.replace(/^\s*- text: /, "")}`]
          : own.length
            ? [`${head}:`, ...own]
            : [head];
      if (attrs.includes("focused")) top.focused = lines[0];
      // A dialog moves to the top (its outermost one, with what's inside); a line marks where it was.
      if (DIALOGS.has(role) && !inDialog) {
        top.dialogs.push(...lines.map((l) => l.slice(d * 2)));
        return [`${head} (open: shown at the top)`];
      }
      return lines;
    };
    out.push(...(await render(root, depth)));
  }

  /** How a date or time field (DATE_ROLES) is typed, from its input type; undefined when it isn't one. */
  private async dateFormat(session: string, n: AXNode): Promise<string | undefined> {
    if (!n.backendDOMNodeId) return undefined;
    const d = await this.cdp
      .send<{ node: { nodeName?: string; attributes?: string[] } }>("DOM.describeNode", { backendNodeId: n.backendDOMNodeId }, session)
      .catch(() => undefined);
    if (d?.node.nodeName !== "INPUT") return undefined;
    const a = d.node.attributes ?? [];
    const i = a.findIndex((x, k) => k % 2 === 0 && x.toLowerCase() === "type");
    return DATE_FORMATS[String(i >= 0 ? a[i + 1] : "").toLowerCase()];
  }

  private flattened(n: AXNode): boolean {
    const role = n.role?.value ?? "";
    // The page itself: its title is already in the snapshot's header.
    if (role === "RootWebArea" || role === "WebArea") return true;
    return STRUCTURAL.has(role) && !n.name?.value;
  }

  private refFor(session: string, n: AXNode): string {
    if (!n.backendDOMNodeId) return "";
    const key = `${session}/${n.backendDOMNodeId}`;
    let ref = this.refOfNode.get(key);
    if (!ref) {
      ref = `e${++this.refCounter}`;
      this.refOfNode.set(key, ref);
      const name = String(n.name?.value ?? "")
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 200);
      this.refs.set(ref, {
        session,
        backendNodeId: n.backendDOMNodeId,
        shown: name ? `${n.role?.value ?? ""} ${JSON.stringify(name)}` : undefined,
        role: String(n.role?.value ?? ""),
      });
    }
    return ` [ref=${ref}]`;
  }

  private node(ref: string): NodeRef {
    const r = this.refs.get(bare(ref));
    if (!r) throw this.stale(ref);
    return r;
  }

  private stale(ref: string) {
    return new StaleRef(this, ref);
  }

  /**
   * After a stale ref: the one element on the page now shown as that one was (a menu button the page
   * re-rendered), as a hint. Never acted on: the agent clicks it (and asks, if it must) itself.
   */
  async sameElementNow(ref: string): Promise<string | undefined> {
    const shown = this.refs.get(bare(ref))?.shown;
    if (!shown) return undefined;
    // A set: a dialog shows twice (at the top, and where it was).
    const now = new Set(
      (await this.snapshot())
        .split("\n")
        .filter((l) => l.trimStart().startsWith(`- ${shown} [`))
        .map((l) => /\[ref=([^\]]+)\]/.exec(l)?.[1])
        .filter((r) => r && r !== bare(ref)),
    );
    return now.size === 1 ? `The same ${shown} is now ${[...now][0]}.` : undefined;
  }

  // ---- Acting: real input events ----------------------------------------------------------------

  /** The element's center in the tab's viewport (scrolled into view first), through any iframes. */
  async center(ref: string): Promise<{ x: number; y: number }> {
    const node = this.node(ref);
    await this.cdp.send("DOM.scrollIntoViewIfNeeded", { backendNodeId: node.backendNodeId }, node.session).catch(async () => {
      // Still there but not drawn (inside a closed menu, hidden): say so, not that it's gone.
      // A node the page replaced may still resolve (detached): that's gone, not hidden.
      const where = await this.callOn(ref, (el: any) => (!el.isConnected ? undefined : el.closest("select") ? "select" : "hidden")).catch(
        () => undefined,
      );
      if (!where) throw this.stale(ref);
      throw new NotShown(ref, where);
    });
    const { quads } = await this.cdp
      .send<{ quads: number[][] }>("DOM.getContentQuads", { backendNodeId: node.backendNodeId }, node.session)
      .catch(() => ({ quads: [] as number[][] }));
    const q = quads[0];
    if (!q) throw new TabError(`Element ${ref} isn't visible on the page.`);
    let x = (q[0]! + q[2]! + q[4]! + q[6]!) / 4;
    let y = (q[1]! + q[3]! + q[5]! + q[7]!) / 4;
    // A cross-site iframe reports its own coordinates: add where its frame sits in its parent, up to the top.
    let child = this.children.get(node.session);
    while (child) {
      const owner = await this.cdp.send<{ backendNodeId: number }>("DOM.getFrameOwner", { frameId: child.frameId }, child.parent);
      const box = await this.cdp.send<{ model: { content: number[] } }>(
        "DOM.getBoxModel",
        { backendNodeId: owner.backendNodeId },
        child.parent,
      );
      x += box.model.content[0]!;
      y += box.model.content[1]!;
      child = this.children.get(child.parent);
    }
    return { x, y };
  }

  /**
   * Throws when a click at the element would land on something else. The click is a real mouse event at
   * that point: whatever is on top there gets it. It must be the element that was inspected (and approved,
   * when it needed approval), not a banner, a modal or an overlay put over it. Checked before asking, so
   * an approval is never asked for a click that can't happen, and again when clicking.
   */
  async ensureUncovered(ref: string): Promise<{ x: number; y: number }> {
    const at = await this.center(ref);
    const onTop = await this.callOn(ref, whatGetsTheClick, CONTROLS);
    if (onTop)
      throw new TabError(
        `Element ${ref} is covered: a click there would land on ${onTop}. Take a fresh snapshot (close what covers it, or click that instead).`,
      );
    return at;
  }

  async click(ref: string): Promise<void> {
    const before = this.navigations;
    // An option of a list that takes several: added to what's chosen (a plain click would choose only it).
    if (
      this.refs.get(bare(ref))?.role === "option" &&
      (await this.callOn(ref, (el: any) => !!el.closest("select")?.multiple).catch(() => false))
    ) {
      await this.chooseOption(ref);
      return this.settle(before);
    }
    const at = await this.ensureUncovered(ref).catch(async (e) => {
      // An option of a drop-down isn't drawn while it's closed: clicking it chooses it, as a person picking it would.
      if (e instanceof NotShown && e.where === "select") return this.chooseOption(ref);
      throw e;
    });
    if (!at) return this.settle(before);
    const { x, y } = at;
    // Chrome can lose the press: a mouse move it makes itself (at the system pointer, as the page's window
    // comes up) arriving with the click leaves the page with the move but no mousedown, while the
    // protocol still reports the press sent. If no press reached the element's page, nothing was
    // clicked there: press again, once.
    const pressed = await this.watchPress(ref);
    await this.mouse("click", x, y);
    if (!(await pressed())) {
      log.info("the click's press didn't reach the page; pressing again", { tab: this.targetId, ref });
      await this.mouse("click", x, y);
    }
    await this.settle(before);
  }

  /**
   * Watches the element's page for a mouse press, out of the page's sight (the listener's state is held
   * only by this call's protocol handle); the returned function stops watching and says if one came.
   */
  private async watchPress(ref: string): Promise<() => Promise<boolean>> {
    const node = this.node(ref);
    const send = <T>(method: string, params: Record<string, unknown>) => this.cdp.send<T>(method, params, node.session);
    const { object } = await send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId: node.backendNodeId }).catch(() => {
      throw this.stale(ref);
    });
    const { result } = await send<{ result: { objectId?: string } }>("Runtime.callFunctionOn", {
      objectId: object.objectId,
      functionDeclaration: `function() {
        const w = this.ownerDocument.defaultView, seen = { press: false };
        const on = (e) => { if (e.isTrusted) seen.press = true; };
        for (const t of ["pointerdown", "mousedown"]) w.addEventListener(t, on, { capture: true });
        seen.stop = () => { for (const t of ["pointerdown", "mousedown"]) w.removeEventListener(t, on, { capture: true }); };
        return seen;
      }`,
    });
    void send("Runtime.releaseObject", { objectId: object.objectId }).catch(() => {});
    return async () => {
      if (!result.objectId) return true;
      const r = await send<{ result: { value?: boolean } }>("Runtime.callFunctionOn", {
        objectId: result.objectId,
        functionDeclaration: "function() { this.stop(); return this.press; }",
        returnByValue: true,
      }).catch(() => undefined);
      void send("Runtime.releaseObject", { objectId: result.objectId }).catch(() => {});
      // The page is gone (the click navigated it): the press came.
      return r?.result.value ?? true;
    };
  }

  /**
   * After input that may navigate (a click, Enter): if a navigation starts within a moment, waits for
   * the new document, so what's read next is the page the action led to.
   */
  private async settle(before: number): Promise<void> {
    for (let i = 0; i < 5 && this.navigations === before; i++) await Bun.sleep(50);
    if (this.navigations === before) return;
    this.lifecycle.delete("DOMContentLoaded");
    await this.waitForLoad("domcontentloaded", 15_000);
  }

  /** Mouse input at viewport coordinates: a click, or the button going down or up (press and hold). */
  async mouse(kind: "click" | "down" | "up" | "move", x: number, y: number, clicks = 1): Promise<void> {
    // The second and third press of a double or triple click select a word and a paragraph.
    const base = { x, y, button: "left", clickCount: clicks };
    if (kind === "move") {
      // While the button is held, a move is a drag.
      const held = this.buttonDown ? { button: "left", buttons: 1 } : {};
      return void (await this.paintWhile(this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y, ...held })));
    }
    if (kind === "click" || kind === "down") {
      await this.paint();
      await this.paintWhile(this.send("Input.dispatchMouseEvent", { type: "mouseMoved", x, y }));
      await this.paintWhile(this.send("Input.dispatchMouseEvent", { type: "mousePressed", ...base, buttons: 1 }));
      this.buttonDown = true;
    }
    if (kind === "click" || kind === "up") {
      await this.paintWhile(this.send("Input.dispatchMouseEvent", { type: "mouseReleased", ...base, buttons: 0 }));
      this.buttonDown = false;
    }
  }

  /**
   * A hidden or minimized window paints nothing, and then a mouse event finds nothing to land on: not a
   * button, not a captcha's frame (measured 2026-11-20, Chrome 158 on macOS). One full frame first, the
   * cheapest that works (a clipped one doesn't reach other sites' frames): about 50 ms.
   * On a screen too (Linux, hosted): Chrome drops input on a page until its first frame is shown, and a loaded
   * machine holds that back; a press soon after a load was answered and the page never saw it (CI 2026-11-28).
   */
  async paint(): Promise<void> {
    // Never waits long: a tab that paints no frames (a background one) can leave it unanswered.
    await Promise.race([this.send("Page.captureScreenshot", { format: "jpeg", quality: 1 }).catch(() => {}), Bun.sleep(1_000)]);
  }

  async wheel(deltaY: number, at?: { x: number; y: number }): Promise<void> {
    const p = at ?? (await this.viewportCenter());
    await this.paintWhile(this.send("Input.dispatchMouseEvent", { type: "mouseWheel", x: p.x, y: p.y, deltaX: 0, deltaY }));
  }

  /**
   * A mouse event in a hidden or minimized window waits for the next frame, which never comes (Chrome 158 on
   * macOS, measured 2026-11-22): a wheel times out unscrolled, a press and a release take 5.3 s each. A frame
   * painted while it waits lets it through (a whole click in 0.4 s, a wheel in 0.5 s); one before it doesn't.
   * Keys don't wait.
   */
  async paintWhile<T>(event: Promise<T>): Promise<T> {
    if (!HIDDEN_WINDOWS) return event;
    let done = false;
    void event.then(
      () => (done = true),
      () => (done = true),
    );
    for (let i = 0; i < 10 && !done; i++) {
      await this.paint();
      if (!done) await Bun.sleep(50);
    }
    return event;
  }

  private async viewportCenter() {
    const m = await this.send<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>("Page.getLayoutMetrics");
    return { x: m.cssVisualViewport.clientWidth / 2, y: m.cssVisualViewport.clientHeight / 2 };
  }

  async viewport(): Promise<{ width: number; height: number }> {
    const m = await this.send<{ cssVisualViewport: { clientWidth: number; clientHeight: number } }>("Page.getLayoutMetrics");
    return { width: Math.round(m.cssVisualViewport.clientWidth), height: Math.round(m.cssVisualViewport.clientHeight) };
  }

  /**
   * Whether what has focus takes typing (the iPhone shows its keyboard only then). A focused frame is looked
   * into, same-site or cross-site (its own session), down to the element that has focus there: a frame
   * holding only text, a captcha or an ad doesn't count. A frame whose focus can't be read doesn't either:
   * the user can tap a field again.
   */
  async typing(): Promise<boolean> {
    return this.focusTakesTyping(this.session, this.targetId, 0).catch(() => false);
  }

  private async focusTakesTyping(session: string, frameId: string, depth: number): Promise<boolean> {
    if (depth > 10) return false;
    const kind = await this.evaluateIn(session, frameId, FOCUS_KIND);
    if (kind !== "frame") return kind === "field";
    // The focused frame element, to learn which frame it holds.
    const { result } = await this.cdp.send<{ result: { objectId?: string } }>(
      "Runtime.evaluate",
      { expression: `(${focusedElement.toString()})()`, contextId: await this.world(session, frameId) },
      session,
    );
    if (!result.objectId) return false;
    const { node } = await this.cdp
      .send<{ node: { frameId?: string; contentDocument?: { frameId?: string } } }>(
        "DOM.describeNode",
        { objectId: result.objectId },
        session,
      )
      .finally(() => void this.cdp.send("Runtime.releaseObject", { objectId: result.objectId }, session).catch(() => {}));
    const inner = node.contentDocument?.frameId ?? node.frameId;
    if (!inner) return false;
    const child = [...this.children.values()].find((c) => c.frameId === inner);
    return this.focusTakesTyping(child ? child.session : session, inner, depth + 1);
  }

  // ---- The user's clipboard (copy, cut, paste, as in a browser window) ----------------------------

  /**
   * Starts noting what the page copies or cuts (the user's ⌘C, or the site's own copy button through
   * execCommand), for `copied()`. The listener is in the isolated world, so the page can't see it; it runs
   * after the page's own, and takes what the page put on the clipboard or, if nothing, the selection.
   * A password field never gives anything, as in Chrome.
   */
  async watchCopies(): Promise<void> {
    await this.evaluate(() => {
      const w = window as any;
      // Added again each time: document.open() (a page rewriting itself) drops every listener.
      if (w.__lmNote) {
        removeEventListener("copy", w.__lmNote);
        removeEventListener("cut", w.__lmNote);
      }
      w.__lmNote = (e: ClipboardEvent) => {
        let el = document.activeElement as any;
        while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
        if (el?.type === "password") return;
        const field = typeof el?.selectionStart === "number" && "value" in el;
        w.__lmCopied = e.defaultPrevented
          ? (e.clipboardData?.getData("text/plain") ?? "")
          : field
            ? String(el.value).slice(el.selectionStart, el.selectionEnd)
            : String(getSelection() ?? "");
      };
      addEventListener("copy", w.__lmNote);
      addEventListener("cut", w.__lmNote);
    });
  }

  /** What the page copied since `watchCopies()` (undefined when nothing), and forgets it. */
  async copied(): Promise<string | undefined> {
    return this.evaluate(() => {
      const w = window as any;
      const t = w.__lmCopied;
      w.__lmCopied = undefined;
      return t || undefined;
    });
  }

  /** Chrome's own Copy, Cut or Select All on what has focus (as the Edit menu would). */
  async edit(command: "copy" | "cut" | "selectAll"): Promise<void> {
    await this.send("Input.dispatchKeyEvent", { type: "rawKeyDown", commands: [command] });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp" });
  }

  /**
   * Pastes text as a browser does: the page's paste handler gets it first (a code split over six boxes),
   * and if it doesn't take it, it goes in where the cursor is. A one-line field drops line breaks.
   */
  async paste(text: string): Promise<void> {
    const insert = await this.evaluate((t: string) => {
      let el = document.activeElement as any;
      while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
      const data = new DataTransfer();
      data.setData("text/plain", t);
      const e = new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true, composed: true });
      if (!(el ?? document.body).dispatchEvent(e)) return null;
      return el?.tagName === "INPUT" ? t.replace(/\r?\n/g, "") : t;
    }, text);
    if (insert) await this.send("Input.insertText", { text: insert });
  }

  /**
   * A long press on text selects the word there, as on the iPhone (a double click); anywhere else (a
   * button, a link, a Press & Hold check) it does nothing. True when it selected something.
   */
  async selectWordAt(x: number, y: number): Promise<boolean> {
    const text = await this.evaluate(
      ([x, y]: number[]) => {
        const el = document.elementFromPoint(x!, y!) as any;
        if (!el || el.closest("button, a, label, select, [role=button], [role=link], input[type=button], input[type=submit]")) return false;
        if (el.tagName === "TEXTAREA" || (el.tagName === "INPUT" && el.type !== "password")) return true;
        const r = document.caretRangeFromPoint(x!, y!);
        return r?.startContainer.nodeType === Node.TEXT_NODE && /\S/.test(r.startContainer.textContent ?? "");
      },
      [x, y],
    );
    if (!text) return false;
    await this.mouse("click", x, y, 1);
    await this.mouse("click", x, y, 2);
    return this.selected();
  }

  /** Whether something is selected that Copy would take (not in a password field). */
  async selected(): Promise<boolean> {
    return this.evaluate(() => {
      let el = document.activeElement as any;
      while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
      if (typeof el?.selectionStart === "number" && "value" in el) return el.type !== "password" && el.selectionStart !== el.selectionEnd;
      return /\S/.test(String(getSelection() ?? ""));
    });
  }

  async focus(ref: string): Promise<void> {
    const node = this.node(ref);
    await this.cdp.send("DOM.focus", { backendNodeId: node.backendNodeId }, node.session).catch(() => {
      throw new TabError(`Element ${ref} can't take typing.`);
    });
  }

  /**
   * Replaces a field's text by typing it, key by key like a person (autocompletes and validators see
   * real keystrokes); long text goes in at once.
   */
  async fill(ref: string, text: string): Promise<void> {
    // A date field, or one of its day/month/year parts: its value is set whole (date-fields.ts).
    const dated = await this.callOn(ref, (el: any): string | undefined => {
      const input = el.tagName === "INPUT" ? el : el.getRootNode?.()?.host;
      if (!input || input.tagName !== "INPUT" || input.disabled || input.readOnly) return undefined;
      return String(input.type || "").toLowerCase();
    });
    if (dated && (DATE_TYPES as readonly string[]).includes(dated)) return this.setDate(ref, dated as DateType, text);
    // Only a field takes typing. Checked before anything happens: the click below would otherwise
    // press a button or follow a link without the approval a click needs.
    const field = await this.callOn(ref, (el: any): "multiline" | "line" | undefined => {
      if (el.disabled || el.readOnly) return undefined;
      if (el.isContentEditable || el.tagName === "TEXTAREA") return "multiline";
      if (el.tagName !== "INPUT") return undefined;
      const t = String(el.type || "text").toLowerCase();
      const typed = ["text", "search", "email", "url", "tel", "password", "number", "date", "datetime-local", "month", "time", "week"];
      return typed.includes(t) ? "line" : undefined;
    });
    if (!field) throw new TabError(`Element ${ref} isn't a text field: it can't take typing.`);
    // A one-line field can't hold a line break, and typing one there submits its form (even as text).
    if (field === "line") text = text.replace(/\r?\n/g, "");
    // Clicked like a person would (some fields only wake up on a click); focused if something covers it.
    await this.click(ref).catch(() => this.focus(ref));
    await this.focus(ref);
    const had = await this.callOn(ref, (el: any) => {
      if (typeof el.select === "function" && "value" in el) {
        el.select();
        return String(el.value ?? "").length > 0;
      }
      if (el.isContentEditable) {
        const r = document.createRange();
        r.selectNodeContents(el);
        const s = getSelection();
        s?.removeAllRanges();
        s?.addRange(r);
        return (el.textContent ?? "").length > 0;
      }
      return false;
    });
    if (had) await this.press("Backspace");
    await this.type(text);
  }

  /** A date field's value set whole, as the field keeps it, with the input and change events typing fires. */
  private async setDate(ref: string, type: DateType, text: string): Promise<void> {
    const v = dateFieldValue(type, text);
    if ("error" in v) throw new TabError(v.error);
    const set = await this.callOn(
      ref,
      (el: any, value: string) => {
        const input = el.tagName === "INPUT" ? el : el.getRootNode().host;
        input.focus();
        // The prototype's setter, as typing sets it (a framework's own setter on the element would be bypassed).
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
        input.dispatchEvent(new Event("input", { bubbles: true }));
        input.dispatchEvent(new Event("change", { bubbles: true }));
        return String(input.value);
      },
      v.value,
    );
    if (set !== v.value) throw new TabError(`The field didn't take ${v.value}${set ? ` (it holds ${set})` : ""}: check its limits.`);
  }

  /**
   * Types into whatever has focus. A line break goes in as text, not as an Enter key press (fill()
   * drops them for one-line fields, where even that submits the form).
   */
  async type(text: string): Promise<void> {
    if (text.length > 200) return void (await this.send("Input.insertText", { text }));
    for (const ch of text) {
      if (ch === "\n") {
        await this.send("Input.insertText", { text: "\n" });
        continue;
      }
      await this.send("Input.dispatchKeyEvent", { type: "keyDown", key: ch, text: ch, unmodifiedText: ch });
      await this.send("Input.dispatchKeyEvent", { type: "keyUp", key: ch });
    }
  }

  /** A key with optional modifiers, e.g. "Enter", "Shift+Enter", "Control+a", "ArrowDown". */
  async press(combo: string): Promise<void> {
    const { text, named, ...common } = keyFor(combo);
    const def = named;
    const before = this.navigations;
    await this.send("Input.dispatchKeyEvent", {
      type: text ? "keyDown" : "rawKeyDown",
      ...common,
      ...(text ? { text, unmodifiedText: text } : {}),
    });
    await this.send("Input.dispatchKeyEvent", { type: "keyUp", ...common });
    // Named keys (Enter, Space…) may submit or follow a link; typed characters don't.
    if (def) await this.settle(before);
  }

  /**
   * Chooses the option (or a list's option inside its group) in its drop-down, with the events a person's choice
   * fires. In a list that takes several, it's added to what's chosen. Disabled ones can't be chosen.
   */
  async chooseOption(ref: string): Promise<undefined> {
    const said = await this.callOn(ref, (el: any) => {
      const sel = el.closest("select");
      const opt = el.tagName === "OPTION" ? el : null;
      if (!sel || !opt) return "That's a group in a drop-down list, not an option: choose one of its options.";
      if (sel.disabled || opt.disabled || opt.closest("optgroup")?.disabled) return "That option is disabled: it can't be chosen.";
      sel.focus();
      if (!sel.multiple) for (const o of sel.options) o.selected = o === opt;
      else opt.selected = true;
      sel.dispatchEvent(new Event("input", { bubbles: true }));
      sel.dispatchEvent(new Event("change", { bubbles: true }));
      return "";
    });
    if (said) throw new TabError(said);
    return undefined;
  }

  async select(ref: string, values: string[]): Promise<string[]> {
    return this.callOn(
      ref,
      (el: any, wanted: string[]) => {
        if (el.tagName !== "SELECT") throw new Error("That isn't a select element: click it and pick an option instead.");
        const options = Array.from(el.options) as any[];
        const matches = options.filter(
          (o) => wanted.includes(o.value) || wanted.includes(o.label) || wanted.includes((o.textContent ?? "").trim()),
        );
        if (!matches.length) throw new Error(`No option matches ${JSON.stringify(wanted)}.`);
        // Chosen first, then set: unselecting a dropdown's only selected option makes the browser select its first
        // option again at once, so reading `selected` while unselecting would report that one.
        const chosen = el.multiple ? matches : matches.slice(0, 1);
        for (const o of options) if (!chosen.includes(o)) o.selected = false;
        for (const o of chosen) o.selected = true;
        const picked = chosen.map((o) => o.label || o.value);
        el.dispatchEvent(new Event("input", { bubbles: true }));
        el.dispatchEvent(new Event("change", { bubbles: true }));
        return picked;
      },
      values,
    );
  }

  async screenshot(quality = 70): Promise<Buffer> {
    const { data } = await this.send<{ data: string }>("Page.captureScreenshot", { format: "jpeg", quality });
    return Buffer.from(data, "base64");
  }

  async bringToFront(): Promise<void> {
    await this.send("Page.bringToFront").catch(() => {});
    await this.cdp.send("Target.activateTarget", { targetId: this.targetId }).catch(() => {});
  }

  /**
   * Sizes this tab's window so the page itself (not the window with Chrome's tab strip and toolbar
   * around it) is `viewport`. The toolbar's height is measured, not guessed: it differs by platform and
   * Chrome version. A minimized window can't be resized; it's left alone.
   */
  async fitWindow(viewport: { width: number; height: number }): Promise<void> {
    const w = await this.cdp.send<{ windowId: number }>("Browser.getWindowForTarget", { targetId: this.targetId }).catch(() => undefined);
    if (!w) return;
    for (let i = 0; i < 3; i++) {
      const { bounds } = await this.cdp.send<{ bounds: { windowState: string; width: number; height: number } }>(
        "Browser.getWindowBounds",
        { windowId: w.windowId },
      );
      if (bounds.windowState !== "normal") return;
      const page = await this.evaluate(() => ({ width: innerWidth, height: innerHeight }));
      if (page.width === viewport.width && page.height === viewport.height) return;
      await this.cdp.send("Browser.setWindowBounds", {
        windowId: w.windowId,
        bounds: { width: bounds.width + viewport.width - page.width, height: bounds.height + viewport.height - page.height },
      });
      await Bun.sleep(100);
    }
    // The screen is too small for that window (a 1440x900 Mac): pin the page area instead, as the
    // user's own Chrome does.
    await this.send("Emulation.setDeviceMetricsOverride", { ...viewport, deviceScaleFactor: 0, mobile: false });
  }

  /**
   * Puts this tab's window in the screen's top-left corner. A hosted server streams the page's part of the screen
   * (watchVideo): Chrome doesn't always open there (production 2026-12-05, after a restart: at 10,10, so the
   * 1280-wide page ran 10 pixels off the 1280-wide screen and every capture failed).
   */
  async moveWindowToCorner(): Promise<void> {
    const w = await this.cdp.send<{ windowId: number }>("Browser.getWindowForTarget", { targetId: this.targetId }).catch(() => undefined);
    if (!w) return;
    await this.cdp.send("Browser.setWindowBounds", { windowId: w.windowId, bounds: { left: 0, top: 0 } }).catch(() => {});
  }

  /** This tab's browser window, normal-sized (not minimized). */
  async restoreWindow(): Promise<void> {
    await this.setWindowState("normal");
  }

  /** Puts this tab's window back out of sight (the Dock), e.g. once a bot check is solved. */
  async minimizeWindow(): Promise<void> {
    await this.setWindowState("minimized");
  }

  /** Sets the window state and waits (up to 3 s) until it's there: macOS animates (de)miniaturizing. */
  private async setWindowState(windowState: "normal" | "minimized"): Promise<void> {
    const w = await this.cdp.send<{ windowId: number }>("Browser.getWindowForTarget", { targetId: this.targetId }).catch(() => undefined);
    if (!w) return;
    const now = () =>
      this.cdp
        .send<{ bounds: { windowState: string } }>("Browser.getWindowBounds", { windowId: w.windowId })
        .then((r) => r.bounds.windowState)
        .catch(() => windowState);
    if ((await now()) === windowState) return;
    await this.cdp.send("Browser.setWindowBounds", { windowId: w.windowId, bounds: { windowState } }).catch(() => {});
    for (let i = 0; i < 30 && (await now()) !== windowState; i++) await Bun.sleep(100);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    await this.cdp.send("Target.closeTarget", { targetId: this.targetId }).catch((err) => {
      // No answer at all: Chrome itself is frozen, for the caller to end (Browsers.close).
      if (err instanceof CdpError && err.code === -2) throw err;
    });
    this.gone();
  }
}

/** A ref as written by the agent ("e5", "ref=e5", "[ref=e5]"), as the snapshot gives it. */
const bare = (ref: string) => ref.replace(/^\[?ref=/, "").replace(/\]$/, "");

/** What counts as one clickable thing: a click anywhere in it acts on it (as describeElement in actions.ts). */
export const CONTROLS =
  "button, input, textarea, select, a, [role=button], [role=link], [role=menuitem], [contenteditable=true], [contenteditable='']";

/**
 * Runs in the page: undefined when a click at the element's center reaches it (or the control it's
 * part of); otherwise a short description of what would get the click instead.
 */
function whatGetsTheClick(el: Element, controls: string): string | undefined {
  const box = el.getClientRects()[0] ?? el.getBoundingClientRect();
  const x = box.left + box.width / 2;
  const y = box.top + box.height / 2;
  const root = el.getRootNode() as Document | ShadowRoot;
  const hit = (typeof root.elementFromPoint === "function" ? root : document).elementFromPoint(x, y);
  if (!hit) return "nothing (it's outside the visible page)";
  const control = (e: Element) => e.closest(controls) ?? e;
  // The same control; or, where there's none, the element itself or something inside it.
  const hitControl = hit.closest(controls);
  if (hitControl ? hitControl === control(el) : el.contains(hit)) return undefined;
  // A link under another link to the same place (a result card that is one big link over its title):
  // the click goes where the inspected link goes.
  const link = control(el);
  if (link instanceof HTMLAnchorElement && hitControl instanceof HTMLAnchorElement && link.href && hitControl.href === link.href)
    return undefined;
  const c = control(hit);
  const text = (c.getAttribute("aria-label") || (c as HTMLElement).innerText || "").replace(/\s+/g, " ").trim().slice(0, 60);
  return `<${c.tagName.toLowerCase()}>${text ? ` “${text}”` : ""}`;
}

/** Per browser connection: the agent's tabs and their popups, by target id. */
const owners = new WeakMap<Cdp, Map<string, Tab>>();
const watching = new WeakMap<Cdp, Promise<void>>();

function ownersOf(cdp: Cdp): Map<string, Tab> {
  let m = owners.get(cdp);
  if (!m) owners.set(cdp, (m = new Map()));
  return m;
}

/**
 * Popups (window.open, a target=_blank link) are new tabs, which a tab's own auto-attach doesn't reach:
 * the browser's does. Every new tab comes in paused; one the agent's tab opened is adopted and guarded
 * before it loads anything (design §14: pages never reach this server's ports). Anything else is let go
 * at once, untouched: in the user's own Chrome that's their tabs, which are never read or changed.
 */
function watchForPopups(cdp: Cdp): Promise<void> {
  let ready = watching.get(cdp);
  if (ready) return ready;
  // While it's being turned on, the tabs already open come in too (not paused): let those go as well.
  let turningOn = true;
  const letGo = (session: string) =>
    void cdp
      .send("Runtime.runIfWaitingForDebugger", {}, session)
      .catch(() => {})
      .finally(() => cdp.send("Target.detachFromTarget", { sessionId: session }).catch(() => {}));
  cdp.on(
    "Target.attachedToTarget",
    (
      p: { sessionId: string; waitingForDebugger: boolean; targetInfo: { type: string; targetId: string; openerId?: string } },
      parent?: string,
    ) => {
      // A tab's own iframes and workers come with its session; attachToTarget's own sessions aren't paused.
      if (parent || (!p.waitingForDebugger && !turningOn)) return;
      const opener = p.targetInfo.type === "page" && p.targetInfo.openerId ? ownersOf(cdp).get(p.targetInfo.openerId) : undefined;
      if (opener && !opener.closed) return void opener.adoptPopup(p.sessionId, p.targetInfo.targetId);
      letGo(p.sessionId);
    },
  );
  ready = cdp
    .send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true })
    .catch((err) => log.warn("can't watch for popups", { error: String(err) }))
    .finally(() => (turningOn = false));
  watching.set(cdp, ready);
  return ready;
}
