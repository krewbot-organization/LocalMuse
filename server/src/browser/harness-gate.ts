// The browser-harness gate (proof of concept, decisions of 2026-11-17): the assistant drives pages with
// browser-harness, unchanged, through its shell, pointed (BU_CDP_WS) at this gate instead of at Chrome. The
// gate is where KrewBot's browser rules hold:
// - each chat's harness sees and opens only its own KrewBot browsers (opened as browser_open opens them:
//   setup card, profiles, the limit of 5, the live view, closed when the reply is sent unless kept open);
// - JavaScript runs only when it changes nothing (Chrome's throwOnSideEffect); acting is mouse and keys;
// - a click or key that would commit (send, buy, submit) asks first, with the same rules, cards and
//   Always as the browser tools: it's queued, and the same action again after approval goes through;
// - only the commands the harness itself sends go through (an allowlist): cookies, storage, page scripts with
//   effects and the DOM can't be reached or changed directly, and Network events carry no cookies;
// - vault values are masked out of everything sent back.
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import type { ServerWebSocket } from "bun";
import type { Browsers } from "./browsers.ts";
import type { Tab } from "./tab.ts";
import {
  checkUrl,
  isPurchase,
  isTextBox,
  keyNeedsApproval,
  describeElementSource,
  focusedForKey,
  accessKeysOf,
  pressedByAccessKey,
  PAYMENT_FRAMES,
  sendsSensitive,
  type ElementInfo,
} from "./actions.ts";
import type { Press } from "./pays.ts";
import { maskDeep } from "../vault/vault.ts";
import { cardTypingRefused, focusedCard } from "./card-fields.ts";
import { logger } from "../core/log.ts";

const log = logger("harness-gate");

export const HARNESS_BIN = join(homedir(), ".local/bin/browser-harness");

export interface GateHooks {
  /** Opens a KrewBot browser for the chat, as browser_open does; a string is a message for the agent instead. */
  open(chatId: string, url: string): Promise<{ id: string; page: Tab } | string>;
  /** Asks for an action that commits: undefined to go ahead (approved, Always), or the text for the agent. */
  approve(chatId: string, id: string, page: Tab, verb: string, info: ElementInfo): Promise<string | undefined>;
  /** Before a click or key: undefined to go on, or the text for the agent while it has to say what the button does (pays.ts). */
  unclear?(chatId: string, id: string, page: Tab, info: ElementInfo, press: Press): string | undefined;
  /**
   * Before a page goes to a URL: undefined to go, or the text for the agent (a card asks to sign KrewBot's
   * browser in to the site from the user's own browser, site-logins.ts).
   */
  beforeNavigate?(chatId: string, url: string): Promise<string | undefined>;
  /** Once a page has gone to a URL (not awaited): a captcha there borrows the site's cookies and reloads. */
  afterNavigate?(chatId: string, page: Tab, url: string): Promise<void>;
  /** Every vault value, to mask. */
  masks(): Promise<string[]>;
  /**
   * Whether the chat may browse now: undefined, or the text for the agent (browsing is a worker's job, Muse's way,
   * owner 2026-12-13: a chat's own reply starts a worker instead).
   */
  mayBrowse?(chatId: string): string | undefined;
  /** Typed text with its {{vault:name}} placeholders filled in, or the text for the agent (missing, or queued). */
  typeVault(chatId: string, id: string, page: Tab, text: string): Promise<{ text: string } | string>;
}

type Msg = { id?: number; method?: string; params?: any; sessionId?: string };

/**
 * What the harness may send on a page's session (security audit 2026-12-03): an allowlist, every method
 * browser-harness's own source sends there (version 0.1.13, NOTICE.md; harness-gate.test.ts lists them against
 * this), plus reading the page's history and layout. Not its file upload (DOM.setFileInputFiles), refused before
 * too. Anything else (cookies, storage, Fetch, the debugger, callFunctionOn, DOM writes, replaying a request, a
 * response's body, Target.* on a page) is refused and logged. Runtime.enable is answered here, never sent.
 */
export const ALLOWED = new Set([
  "Page.enable",
  "DOM.enable",
  "Runtime.enable",
  "Network.enable",
  "Network.disable",
  "Page.navigate",
  "Page.reload",
  "Page.getNavigationHistory",
  "Page.captureScreenshot",
  "Page.getLayoutMetrics",
  "Page.bringToFront",
  "Emulation.setEmulatedMedia",
  "Runtime.evaluate",
  "DOM.getDocument",
  "DOM.querySelector",
  "DOM.querySelectorAll",
  "DOM.describeNode",
  "DOM.getBoxModel",
  "Input.dispatchMouseEvent",
  "Input.dispatchKeyEvent",
  "Input.insertText",
]);

/**
 * Whether the gate refuses a command on a page's session: anything not allowed, and a Page.reload with a
 * scriptToEvaluateOnLoad (addScriptToEvaluateOnNewDocument by another name, security review 2026-11-25).
 */
export function refused(method: string, params: { scriptToEvaluateOnLoad?: unknown } = {}): boolean {
  if (!ALLOWED.has(method)) return true;
  return method === "Page.reload" && params.scriptToEvaluateOnLoad !== undefined && params.scriptToEvaluateOnLoad !== "";
}

/**
 * The key presses that commit (Enter, Space): by key, code or text, and by Windows key code too (13, 32), which
 * a page's keydown sees as keyCode whatever the key says (security audit 2026-12-03).
 */
export function commitKey(p: {
  key?: string;
  code?: string;
  text?: string;
  windowsVirtualKeyCode?: number;
}): "Enter" | "Space" | undefined {
  // A text with a carriage return in it ("\r\n", "\rx") presses as Enter does.
  if (p.key === "Enter" || p.code === "Enter" || p.code === "NumpadEnter" || /\r/.test(p.text ?? "") || p.windowsVirtualKeyCode === 13)
    return "Enter";
  if (p.key === " " || p.code === "Space" || / /.test(p.text ?? "") || p.windowsVirtualKeyCode === 32) return "Space";
  return undefined;
}

/**
 * A Network event as the harness gets it (security audit 2026-12-03): no *ExtraInfo event (raw headers and
 * the cookies sent), and no Cookie or Set-Cookie header in any other. Its waits only need the request ids.
 */
export function scrubEvent(method: string, params: unknown): unknown {
  if (!method.startsWith("Network.")) return params;
  if (method.endsWith("ExtraInfo")) return undefined;
  const scrub = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(scrub);
    if (!v || typeof v !== "object") return v;
    return Object.fromEntries(
      Object.entries(v)
        .filter(([k]) => !/^(set-)?cookie2?$|^(request)?headersText$|^associatedCookies$/i.test(k))
        .map(([k, x]) => [k, scrub(x)]),
    );
  };
  return scrub(params);
}

/**
 * What browser-harness itself reads with js() (page_info, wait_for_load, its debug clicks): still answered on a
 * page a password or vault secret was typed into, where any other js() waits for the next page (security audit
 * 2026-12-03, #19: an expression can read a field's value and hand it back in a form masking doesn't catch).
 */
export const HARNESS_READS = new Set([
  "document.readyState",
  "window.devicePixelRatio",
  "JSON.stringify({url:location.href,title:document.title,w:innerWidth,h:innerHeight,sx:scrollX,sy:scrollY,pw:document.documentElement.scrollWidth,ph:document.documentElement.scrollHeight})",
]);

/**
 * Whether a mouse event is a press the gate checks: every press, whatever its button, "none" included (a
 * page's mousedown and pointerdown see them all, and `buttons` can still say left).
 */
export function checkedPress(params: { type?: string; button?: string }): boolean {
  return params.type === "mousePressed";
}

/** The final step that spends money: asked on a "Buy something" card every time (Ask-only). */
const PAYS =
  /\b(pay|pay now|purchase|place (?:your |my |the )?order|buy now|book and pay|confirm and pay|complete (?:purchase|payment|order|booking)|donate|subscribe|transfer|withdraw|wire|bid)\b/i;
/**
 * Whether the gate asks about a click or key press (decisions of 2026-11-18): paying, sending as the
 * user and deleting; links, Continue, search and a booking's in-between steps don't. Paying is the browser
 * tools' check (isPurchase: a checkout's own commit, a reservation, a payment provider's frame), not only
 * a paying label (security review 2026-11-26). It's the "Buy something" card, Ask-only.
 */
export function harnessAsks(info: ElementInfo, sendsBox = false): boolean {
  const name = info.name || info.tag;
  return sendsBox || (!info.editable && (PAYS.test(name) || isPurchase(info))) || SENDS.test(name) || DESTROYS.test(name);
}

/** Sending as the user: a button labelled just that ("Send", "Post", "Reply now"), not "Send a message to Ana". */
const SENDS =
  /^(send|post|publish|reply|comment|tweet|share)\b(?!\s+(?:me\s+)?(?:a\s+)?(?:new\s+)?(?:code|link|otp|verification|again))(\s+\S+){0,2}$|^(?:reply|respond)\b.*\bwith\b/i;
/** Deleting or cancelling something of the user's. */
const DESTROYS =
  /\b(delete|remove|unsubscribe|close (?:my |your )?account|cancel (?:my |your |the )?(?:order|subscription|account|booking|plan|reservation|trip|flight))\b/i;

/** Runs on the element Chrome finds at a point: what it is (a frame of another process: where it's from). */
const DESCRIBE_THIS = `function () {
  if (this.tagName === "IFRAME" || this.tagName === "FRAME") {
    try { return { frame: new URL(this.src, location.href).hostname }; } catch { return { frame: "" }; }
  }
  return (${describeElementSource()})(this);
}`;
/** Whether the page is a checkout (ElementInfo.checkout), read in the top frame whatever has the focus. */
const CHECKOUT_PAGE = `() => {
  const el = document.activeElement && document.activeElement !== document.documentElement ? document.activeElement : document.body;
  const info = (${describeElementSource()})(el);
  return !!(info && info.checkout);
}`;
/** Frames a click may go into without the gate seeing inside: the captcha vendors' checkboxes. */
// The vendors challenge.ts recognizes (DataDome's "slide to verify", QA 2026-11-28): acting on a bot check
// isn't an action to approve, and a queued one means the attempt never happens.
export const CAPTCHA_FRAMES =
  /(^|\.)(challenges\.cloudflare\.com|google\.com|recaptcha\.net|hcaptcha\.com|captcha-delivery\.com|arkoselabs\.com|funcaptcha\.com)$/;

interface Client {
  chatId: string;
  ws: ServerWebSocket<{ token: string }>;
  /** The harness's sessions, by session id: the browser each one is in. */
  sessions: Map<string, string>;
  /** Of those, the pages' own (top frame) sessions: the only ones input goes to. */
  tops: Set<string>;
  untaps: Map<unknown, () => void>;
  queue: Promise<unknown>;
  /** Key presses already let through at key-down: their char isn't asked about again. */
  pass: Map<string, string>;
}

export class HarnessGate {
  hooks?: GateHooks;
  private tokens = new Map<string, string>();
  private port = 0;
  private maskCache?: { at: number; values: Promise<string[]> };

  constructor(private readonly browsers: Browsers) {}

  get available(): boolean {
    // shortcut: on whenever browser-harness is installed on this Mac (never under bun test); a setting when it ships.
    return process.env.NODE_ENV !== "test" && !!Bun.file(HARNESS_BIN).size;
  }

  start(): void {
    const server = Bun.serve<{ token: string }>({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (req, srv) => {
        const token = new URL(req.url).pathname.slice(1);
        if (this.tokens.has(token) && srv.upgrade(req, { data: { token } })) return;
        return new Response("not found", { status: 404 });
      },
      websocket: {
        open: (ws) => void this.clients.set(ws, this.newClient(ws)),
        message: (ws, data) => {
          const c = this.clients.get(ws);
          if (c) c.queue = c.queue.then(() => this.onMessage(c, String(data))).catch((e) => log.warn("gate error", { error: String(e) }));
        },
        close: (ws) => {
          const c = this.clients.get(ws);
          for (const untap of c?.untaps.values() ?? []) untap();
          this.clients.delete(ws);
        },
      },
    });
    this.port = server.port!;
    log.info("browser-harness gate listening", { port: this.port });
  }

  private clients = new Map<ServerWebSocket<{ token: string }>, Client>();

  private newClient(ws: ServerWebSocket<{ token: string }>): Client {
    return {
      chatId: this.tokens.get(ws.data.token)!,
      ws,
      sessions: new Map(),
      tops: new Set(),
      untaps: new Map(),
      queue: Promise.resolve(),
      pass: new Map(),
    };
  }

  /** The engine's environment for a chat's turn: its own harness daemon, pointed at the gate. */
  envFor(chatId: string): Record<string, string> {
    if (!this.port || !this.available) return {};
    let token = [...this.tokens].find(([, c]) => c === chatId)?.[0];
    if (!token) this.tokens.set((token = randomBytes(16).toString("hex")), chatId);
    return {
      BU_NAME: `kb${token.slice(0, 10)}`,
      BU_CDP_WS: `ws://127.0.0.1:${this.port}/${token}`,
      // Its folders out of ~/.config, which the sandbox closes.
      BH_HOME: join(tmpdir(), "krewbot-harness"),
      BH_TAB_MARKER: "0",
      BH_DOMAIN_SKILLS: "0",
      BH_RECORD: "0",
      BH_UPDATE_CHECK: "0",
      // Nothing about the user's browsing leaves the Mac (browser-harness reports usage to PostHog by default).
      BH_TELEMETRY: "0",
      BH_OPEN_LIVE_URL: "0",
      PATH: `${join(homedir(), ".local/bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    };
  }

  private masks(): Promise<string[]> {
    if (!this.maskCache || Date.now() - this.maskCache.at > 15_000)
      this.maskCache = { at: Date.now(), values: this.hooks?.masks().catch(() => []) ?? Promise.resolve([]) };
    return this.maskCache.values;
  }

  private async send(c: Client, m: object) {
    c.ws.send(JSON.stringify(maskDeep(m, await this.masks())));
  }

  private async onMessage(c: Client, raw: string) {
    const m: Msg = JSON.parse(raw);
    const p = m.params ?? {};
    const reply = (result: unknown) => this.send(c, { id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) });
    const refuse = (message: string) =>
      this.send(c, { id: m.id, error: { code: -32000, message }, ...(m.sessionId ? { sessionId: m.sessionId } : {}) });
    const method = m.method ?? "";
    const refuseLogged = (why: string, message: string) => {
      log.info("refused", { method, why, chatId: c.chatId });
      return refuse(message);
    };
    try {
      // Opening a page or acting on one; listing and attaching (the harness's own housekeeping) go on.
      if (m.sessionId || method === "Target.createTarget") {
        const no = this.hooks?.mayBrowse?.(c.chatId);
        if (no) return refuseLogged("a chat's own reply", no);
      }
      if (!m.sessionId) return await this.browserLevel(c, m, reply, refuseLogged);
      if (refused(method, p))
        return refuseLogged(
          "not allowed",
          `KrewBot: ${method} isn't available. Act with the mouse and keys; read with js(), which can't change the page.`,
        );
      const id = c.sessions.get(m.sessionId);
      if (!id) return refuse("KrewBot: that session isn't one of this chat's browsers.");
      // The gate's hit test is the page's: a click or key sent into a frame's own session would skip it.
      if (method.startsWith("Input.") && !c.tops.has(m.sessionId))
        return refuseLogged("input in a frame", "KrewBot: act on the page itself (its own session), not inside one of its frames.");
      const page = this.browsers.forAgent(id, c.chatId);
      if (method === "Runtime.evaluate" && page.secretTyped && !HARNESS_READS.has(p.expression))
        return refuseLogged(
          "secret typed",
          "KrewBot: js() is paused on this page since a password or vault secret was typed into it, until it goes to another page. Look with a screenshot meanwhile.",
        );
      // Card details are the user's to enter (card-fields.ts): text, or a key that types digits, into a card's field.
      const typed =
        method === "Input.insertText"
          ? String(p.text ?? "")
          : method === "Input.dispatchKeyEvent" && /\d/.test(p.text ?? "")
            ? String(p.text)
            : "";
      if (typed.trim()) {
        const field = await focusedCard(page);
        const no = field && (await cardTypingRefused(typed, field, () => page.evaluate<undefined, boolean>(CHECKOUT_PAGE)));
        if (no) return refuseLogged("card details", no);
      }
      const held = await this.check(c, id, page, m);
      if (held) return refuse(held);
      // {{vault:name}} in typed text: KrewBot types the secret, the agent never sees it (decisions of 2026-11-18).
      if (method === "Input.insertText" && /\{\{\s*vault:/i.test(p.text ?? "")) {
        const typed = await this.hooks!.typeVault(c.chatId, id, page, p.text);
        if (typeof typed !== "object") return refuse(typed);
        m.params = { ...p, text: typed.text };
        this.maskCache = undefined;
      }
      if (method === "Page.navigate") {
        m.params = { ...p, url: checkUrl(p.url) };
        // browser-harness opens a blank page and navigates it: the site's login is offered here.
        const ask = await this.hooks?.beforeNavigate?.(c.chatId, m.params.url);
        if (ask) return refuse(`KrewBot: ${ask}`);
      }
      // Sites see Runtime.enable: HUMAN (Skyscanner's bot check) flags the browser for it and every later visit
      // gets its captcha, while Page, DOM and Network .enable pass (measured on 2026-11-22 with Chrome 158). The
      // harness asks for it on every tab but uses none of its events, and evaluate works without it.
      if (method === "Runtime.enable") return reply({});
      // Only what the harness passes, and only when it changes nothing.
      if (method === "Runtime.evaluate")
        m.params = { expression: p.expression, returnByValue: p.returnByValue, awaitPromise: p.awaitPromise, throwOnSideEffect: true };
      const sent = page.cdp.send(method, m.params ?? {}, m.sessionId);
      // A mouse event in KrewBot's hidden window waits for a frame (Tab.paintWhile).
      const result = method === "Input.dispatchMouseEvent" ? await page.paintWhile(sent) : await sent;
      if (method === "Page.navigate") void this.hooks?.afterNavigate?.(c.chatId, page, m.params.url).catch(() => {});
      return reply(result);
    } catch (err) {
      return refuse(err instanceof Error ? err.message.replace(/^\S+: /, "") : String(err));
    }
  }

  /**
   * Whether an input event goes through: undefined to send it, or the text for the agent. Asks only what the
   * user decided (decisions of 2026-11-18): paying is handed to the user, sending as them asks, and so
   * does deleting or cancelling; links, Continue, search, choices and a booking's in-between steps don't.
   * A refused press stops the harness's helper, so its release or key-up never comes; one alone does nothing.
   */
  private async check(c: Client, id: string, page: Tab, m: Msg): Promise<string | undefined> {
    const p = m.params ?? {};
    if (m.method === "Input.dispatchMouseEvent") {
      if (p.type === "mousePressed") for (const k of ["Enter", "Space", "access"]) c.pass.delete(`${m.sessionId} key ${k}`);
      // KrewBot's window is hidden: without a fresh frame the press lands nowhere (Tab.paint).
      if (p.type === "mousePressed") await page.paint();
      if (!checkedPress(p)) return undefined;
      // Chrome's own hit test finds the element inside same-site frames too (LinkedIn's chat box is in one).
      const info = await page.cdp
        .send<{ backendNodeId: number }>("DOM.getNodeForLocation", { x: Math.round(p.x), y: Math.round(p.y) }, page.session)
        .then((n) => page.cdp.send<{ object: { objectId: string } }>("DOM.resolveNode", { backendNodeId: n.backendNodeId }, page.session))
        .then((o) =>
          page.cdp.send<{ result: { value?: ElementInfo | { frame: string } } }>(
            "Runtime.callFunctionOn",
            { objectId: o.object.objectId, functionDeclaration: DESCRIBE_THIS, returnByValue: true },
            page.session,
          ),
        )
        .then((r) => r.result.value)
        .catch(() => undefined);
      // When in doubt, it doesn't go through (as decided).
      if (!info) return "KrewBot couldn't check what's at that point (the page may be changing): look again, then click.";
      if ("frame" in info) {
        if (CAPTCHA_FRAMES.test(info.frame)) return undefined;
        return this.hooks?.approve(c.chatId, id, page, "Click", {
          name: `something inside a frame from ${info.frame || "another site"}`,
          tag: "iframe",
          paymentFrame: PAYMENT_FRAMES.test(info.frame),
          context: "",
          submits: false,
          fields: [],
          search: false,
          loginStep: false,
          button: false,
          composer: false,
          editable: false,
        });
      }
      return this.hooks?.unclear?.(c.chatId, id, page, info, "click") ?? this.decide(c, id, page, "Click", info, false);
    }
    if (m.method !== "Input.dispatchKeyEvent") return undefined;
    const shortcut = await this.accessKey(c, id, page, m);
    if (shortcut) return shortcut;
    const key = commitKey(p);
    // A key let through counts for its own char only: any other key may have moved the focus since.
    if (!key && p.type !== "keyUp") for (const k of ["Enter", "Space"]) c.pass.delete(`${m.sessionId} key ${k}`);
    if (!key) return undefined;
    const press = `${m.sessionId} key ${key}`;
    if (p.type === "keyUp") return void c.pass.delete(press);
    const mods = [p.modifiers & 2 && "Control", p.modifiers & 4 && "Meta", p.modifiers & 1 && "Alt", p.modifiers & 8 && "Shift"].filter(
      Boolean,
    );
    const combo = [...mods, key].join("+");
    // The focus may be inside a frame (LinkedIn's chat box): every frame is asked.
    const info = await focusedForKey(page);
    if (info === "unknown") return "KrewBot couldn't check where the focus is (the page may be changing): look again, then press the key.";
    // Its char goes on only to what its key-down went to: the focus may have moved since (another session's Tab).
    const target = info
      ? JSON.stringify([info.tag, info.name, info.button, info.submits, info.composer, info.editable, info.paymentFrame])
      : "";
    if (p.type === "char" && c.pass.get(press) === target) return undefined;
    const unclear = info && this.hooks?.unclear?.(c.chatId, id, page, info, key);
    const held =
      unclear ??
      (info && keyNeedsApproval(combo, info)
        ? await this.decide(c, id, page, `Press ${combo} in`, info, key === "Enter" && info.composer && !info.search)
        : undefined);
    if (!held) c.pass.set(press, target);
    return held;
  }

  /**
   * A page's shortcut key (accesskey) presses its element as a click would, wherever the focus is: checked like one.
   * The browser acts on the key's char, which a keyDown with text carries too.
   */
  private async accessKey(c: Client, id: string, page: Tab, m: Msg): Promise<string | undefined> {
    const p = m.params ?? {};
    const press = `${m.sessionId} key access`;
    const chars = p.type === "keyUp" ? [] : accessKeysOf(p);
    if (!chars.length) {
      if (p.type !== "keyUp") c.pass.delete(press);
      return undefined;
    }
    const found = await pressedByAccessKey(page, chars);
    if (found === "unknown")
      return "KrewBot couldn't check what the page's shortcut key presses (the page may be changing): look again, then press the key.";
    const target = JSON.stringify(found.map((el) => [el.tag, el.name, el.button, el.submits, el.paymentFrame]));
    if (p.type === "char" && c.pass.get(press) === target) return undefined;
    let held: string | undefined;
    for (const el of found) {
      held = this.hooks?.unclear?.(c.chatId, id, page, el, "click") ?? (await this.decide(c, id, page, "Click", el, false));
      if (held) break;
    }
    if (!held) c.pass.set(press, target);
    return held;
  }

  private async decide(c: Client, id: string, page: Tab, verb: string, info: ElementInfo, sendsBox: boolean): Promise<string | undefined> {
    // A click into a text box sends nothing (the key that may submit is checked on its own).
    if (verb === "Click" && isTextBox(info)) return undefined;
    if (harnessAsks(info, sendsBox) || sendsSensitive(info)) return this.hooks?.approve(c.chatId, id, page, verb, info);
    return undefined;
  }

  /** Browser-level commands: the chat's own browsers only. */
  private async browserLevel(c: Client, m: Msg, reply: (r: unknown) => Promise<void>, refuse: (why: string, s: string) => Promise<void>) {
    const p = m.params ?? {};
    const mine = this.browsers.list(c.chatId);
    const own = (targetId: string) => {
      const b = mine.find((x) => this.browsers.forUser(x.id).targetId === targetId);
      if (!b) throw new Error("KrewBot: that tab isn't one of this chat's browsers.");
      return { id: b.id, page: this.browsers.forUser(b.id) };
    };
    switch (m.method) {
      case "Browser.getVersion":
        return reply({ protocolVersion: "1.3", product: "Chrome", revision: "", userAgent: "", jsVersion: "" });
      case "Target.setDiscoverTargets":
        return reply({});
      case "Target.getTargets":
        return reply({
          targetInfos: mine.map((b) => ({
            targetId: this.browsers.forUser(b.id).targetId,
            type: "page",
            title: b.title,
            url: b.url,
            attached: false,
            canAccessOpener: false,
          })),
        });
      case "Target.createTarget": {
        const url = p.url && p.url !== "about:blank" ? checkUrl(p.url) : "about:blank";
        const opened = await this.hooks!.open(c.chatId, url);
        if (typeof opened === "string") return refuse("open", opened);
        log.info("opened a browser for the harness", { id: opened.id, chatId: c.chatId });
        return reply({ targetId: opened.page.targetId });
      }
      case "Target.attachToTarget": {
        const { id, page } = own(p.targetId);
        const r = await page.cdp.send<{ sessionId: string }>("Target.attachToTarget", { targetId: p.targetId, flatten: true });
        c.sessions.set(r.sessionId, id);
        c.tops.add(r.sessionId);
        this.tapEvents(c, page);
        return reply(r);
      }
      case "Target.getTargetInfo":
      case "Target.detachFromTarget": {
        const { page } = p.targetId ? own(p.targetId) : { page: this.pageOfSession(c, p.sessionId) };
        return reply(await page.cdp.send(m.method, p));
      }
      case "Target.activateTarget":
        own(p.targetId);
        return reply({});
      case "Target.closeTarget": {
        const { id } = own(p.targetId);
        await this.browsers.close(id, "the agent closed its tab");
        return reply({ success: true });
      }
    }
    return refuse("not allowed", `KrewBot: ${m.method} isn't available.`);
  }

  private pageOfSession(c: Client, sessionId: string): Tab {
    const id = c.sessions.get(sessionId);
    if (!id) throw new Error("KrewBot: that session isn't one of this chat's browsers.");
    return this.browsers.forUser(id);
  }

  /** The harness gets its own sessions' events (and the iframes they attach), nothing else. */
  private tapEvents(c: Client, page: Tab) {
    if (c.untaps.has(page.cdp)) return;
    c.untaps.set(
      page.cdp,
      page.cdp.tap((method, params: any, sessionId) => {
        if (sessionId && c.sessions.has(sessionId)) {
          if (method === "Target.attachedToTarget") c.sessions.set(params.sessionId, c.sessions.get(sessionId)!);
          const scrubbed = scrubEvent(method, params);
          if (scrubbed !== undefined) void this.send(c, { method, params: scrubbed, sessionId });
        } else if (!sessionId && method === "Target.detachedFromTarget" && c.sessions.has(params.sessionId)) {
          c.sessions.delete(params.sessionId);
          c.tops.delete(params.sessionId);
          void this.send(c, { method, params });
        }
      }),
    );
  }
}
