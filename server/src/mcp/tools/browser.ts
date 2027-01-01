/// <reference lib="dom" />
import { keyFor, NotShown, StaleRef, type Tab } from "../../browser/tab.ts";
import { z } from "zod";
import { type Act, controlAt, focusedControl, onlyReads, placeOf, signedInAt, type SiteCookie } from "../../browser/reads-only.ts";
import type { Approvals } from "../../approvals/approvals.ts";
import { NOBODY_TO_ASK } from "../../approvals/nobody.ts";
import {
  ACTION_SNAPSHOT_MAX,
  approvalKey,
  byRef,
  checkUrl,
  actionKind,
  clickNeedsApproval,
  describeAction,
  focused,
  focusedForKey,
  accessKeysOf,
  pressedByAccessKey,
  hasLoginForm,
  passwordForm,
  inspect,
  keyNeedsApproval,
  pressKey,
  pageLinks,
  snapshot,
} from "../../browser/actions.ts";
import { type Browsers, MAX_BROWSERS } from "../../browser/browsers.ts";
import { logger } from "../../core/log.ts";
import { hostOf } from "../../browser/login-card.ts";
import { TabQueue } from "../../browser/tab-queue.ts";
import { CARD_FACTS, cardTypingRefused, focusedCardHint, type CardFacts } from "../../browser/card-fields.ts";
import type { ProfileChoice } from "../../browser/profile-import.ts";
import type { SiteLogins } from "../../browser/site-logins.ts";
import type { ProfilePicker } from "../../browser/profile-pick.ts";
import { askForChromeAccess, type ChromeSetup } from "../../browser/chrome-access.ts";
import { ChromeAccessError } from "../../browser/user-chrome.ts";
import type { ChatStore } from "../../chats/chat-store.ts";
import type { EventHub } from "../../core/events.ts";
import { compactValue, maskText, PLACEHOLDER, type Vault } from "../../vault/vault.ts";
import { privateQuery } from "../../permissions/search.ts";
import { withApproval } from "../approval.ts";
import { challengeOn } from "../../browser/challenge.ts";
import { ButtonAnswers } from "../../browser/pays.ts";
import type { HarnessGate } from "../../browser/harness-gate.ts";
import { defineTool, type McpCallContext, type ToolResult } from "../endpoint.ts";
import { WaitError } from "../../core/wait-error.ts";

const log = logger("browser");

const browser = z
  .string()
  .regex(/^b\d+$/)
  .describe("The browser id from browser_open, e.g. b1");
const ref = z.string().min(1).max(20).describe("An element ref from the latest snapshot, e.g. e12");
/** What the step is for, in the user's words: the chat's browser card and the status under the avatar say it while it
 * runs (Muse's, owner 2026-12-13). */
const intent = z
  .string()
  .max(80)
  .optional()
  .describe(
    'What this step is for, a few words starting with a verb, shown to the user while it runs, e.g. "Enter Stockholm as the destination"',
  );

/**
 * The browser for the agent (design §14, decisions of 2026-11-07). Pages are read as accessibility
 * snapshots with refs; actions act by ref and return a fresh snapshot. Navigation, typing and ordinary
 * clicks are allowed; anything that submits a form or commits to something asks the user first.
 */
/** One slice of a worker's wait (its checkout card, a free browser): under OpenCode's MCP call timeout and the engines' 2-minute commands. */
const CHECKOUT_WAIT_MS = 45_000;
/** A worker told "all in use" this many times in a row stops and reports itself blocked. */
const BLOCKED_AFTER = 3;

/** Workers' "no browser free" answers in a row, per worker; one more than 5 minutes after the last starts again. */
export class Refusals {
  private readonly last = new Map<string, { n: number; at: number }>();
  constructor(private readonly now = () => Date.now()) {}
  /** One more refusal: how many in a row now. Old entries go (a worker that stopped never comes back for its own). */
  add(chatId: string): number {
    const now = this.now();
    for (const [k, v] of this.last) if (now - v.at > 5 * 60_000) this.last.delete(k);
    const n = (this.last.get(chatId)?.n ?? 0) + 1;
    this.last.set(chatId, { n, at: now });
    return n;
  }
  delete(chatId: string): void {
    this.last.delete(chatId);
  }
  get size(): number {
    return this.last.size;
  }
}

/**
 * A worker's answer when no browser is free: what holds them, and to wait by asking again; from the
 * BLOCKED_AFTER-th time in a row, to stop and report itself blocked, naming the approvals waiting on the user.
 */
export function noBrowserFree(all: boolean, h: { browsers: string; approvals: string }, times: number): string {
  const why = all ? "All browsers are in use" : "The worker browser limit is reached";
  if (times < BLOCKED_AFTER) return `${why}: ${h.browsers}. Wait by repeating this open call; don't ask the user to close them.`;
  const asks = h.approvals ? ` and naming the approvals waiting on the user (${h.approvals})` : "";
  return `${why} (${h.browsers}), still after ${times} waits. Stop trying: end your work now and report that you're blocked on a browser, saying what holds them${asks}.`;
}

/** A worker may open a browser: one is free, and the workers' together leave one for the chats' own agents. */
export function workerMayOpen(openByWorker: boolean[], max = MAX_BROWSERS): boolean {
  return openByWorker.length < max && openByWorker.filter(Boolean).length < max - 1;
}

export function browserTools(
  browsers: Browsers,
  approvals: Approvals,
  chats: ChatStore,
  vault: Vault,
  events: EventHub,
  profiles?: ProfileChoice,
  /** KrewBot's own browser on a Mac: signed in to each site from the user's profiles, asked with a card. */
  siteLogins?: SiteLogins,
  /** Before opening a site: bring its logins over (a server's browser, from the asking user's Mac). */
  logins?: (url: string, chatId: string) => Promise<unknown>,
  /** The user's own Chrome: asks for everything it still needs before the first browser opens. */
  setup?: ChromeSetup,
  /** The user's own Chrome: which of their profiles a page opens in. */
  chromeProfiles?: () => ProfilePicker | undefined,
  /** browser-harness drives the pages through this gate (proof of concept): the page tools give way to it. */
  gate?: HarnessGate,
  /**
   * Whether the user has a Mac (this one, or a paired one): a cookie import is done in the Mac app, so
   * without one (a hosted assistant with only an iPhone) the tool isn't offered and logins go through
   * browser_login or browser_show_user.
   */
  hasMac: () => boolean = () => true,
  /** The page tools stay even with browser-harness: a small context has no shell to drive it. */
  pageTools: () => boolean = () => false,
  /** Browsing is a worker's job (Muse's way, owner 2026-12-13); tests that drive the browser from a chat turn it off. */
  workersBrowse: () => boolean = () => true,
  /** The stop of the chat's running turn (or worker): an action waiting for its page gives up at once. */
  stopSignal: (chatId: string) => AbortSignal | undefined = () => undefined,
) {
  /** One page's actions one at a time (tab-queue.ts). */
  const tabs = new TabQueue();
  const page = (ctx: McpCallContext, id: string) => browsers.forAgent(id, ctx.chatId);
  /** Reading the page (a snapshot, a screenshot, a scroll, a wait): a card it waits on keeps it held. */
  const look = (ctx: McpCallContext, id: string) => browsers.forAgent(id, ctx.chatId, true);
  /** A card and a notification: the agent needs the user in this browser. */
  const showUser = (ctx: McpCallContext, id: string, reason: string, more: { botCheck?: true; signup?: string } = {}) => {
    // A step begun before the pages were reopened posts no card for a page that changed under it.
    browsers.notStale();
    log.info("asked the user to look at a browser", { id, chatId: ctx.chatId });
    const m = chats.addMessage(ctx.chatId, "system", [{ type: "card", card: "browser", browser: { id, reason, ...more } }]);
    browsers.hold(id, m.id, !more.botCheck && !more.signup);
    events.publish({
      type: "alert",
      chatId: chats.parentOf(ctx.chatId) ?? ctx.chatId,
      messageId: m.id,
      browserId: id,
      title: "The assistant needs you in the browser",
      body: reason,
    });
  };
  /** Buttons only the assistant can tell about, on pages that take payments (pays.ts): both paths. */
  const buttons = new ButtonAnswers();
  /** Pages where the agent already had its one try at a bot check: the next time, the user is asked. */
  const triedCheck = new WeakMap<Tab, Set<string>>();
  /**
   * A bot check on the page (a captcha, "Press & Hold"). Since 2026-11-18 the agent gets one try per page
   * at a lone "I'm human" checkbox or button, with the page to see it; a puzzle, or a check still there
   * after that, brings the user to the browser, and the agent is told once the check is gone.
   */
  const botCheck = async (ctx: McpCallContext, id: string, p: Tab): Promise<ToolResult | undefined> => {
    let found = await browsers.challengeLeft(p);
    if (!found) return undefined;
    if (approvals.neverAsks(ctx.chatId))
      return { text: `${hostOf(p.url())} wants a person here (a bot check, or it refuses this browser). Go on without this site.` };
    // A captcha: the site's cookies from the user's browser, then the page again (decisions of 2026-11-22).
    if (found.kind === "user") {
      const borrowed = await siteLogins?.afterChallenge(ctx.chatId, p.url());
      if (typeof borrowed === "string" && borrowed !== "borrowed") return { text: borrowed };
      if (borrowed === "borrowed") {
        await p.goto(p.url()).catch(() => {});
        found = await browsers.challengeLeft(p);
        if (!found) return undefined;
      }
    }
    // A refusal can't be solved: asking the user would only waste their time.
    if (found.kind === "block")
      return {
        text: `${found.vendor === "the site" ? hostOf(p.url()) : `${found.vendor} at ${hostOf(p.url())}`} refuses this browser (a block page, not a check anyone can solve) in browser ${id} at ${p.url()}. Don't reload or retry it. Get what you need another way (another site, web search), and tell the user in one sentence that this site blocked the browser.`,
      };
    const vendor = found.vendor;
    const tried = triedCheck.get(p) ?? new Set<string>();
    // One click in total (decisions of 2026-11-19): when KrewBot already clicked its checkbox, the agent gets no try.
    if (!tried.has(p.url()) && !browsers.clickedCheckbox(p)) {
      tried.add(p.url());
      triedCheck.set(p, tried);
      return {
        text: `${vendor} is showing a bot check in browser ${id} at ${p.url()}. If it's a lone "I'm human" checkbox or button, click it once yourself (browser_click), then carry on with the task. Never try twice.\n\n${await snapshot(p, ACTION_SNAPSHOT_MAX)}`,
      };
    }
    showUser(
      ctx,
      id,
      `${vendor} is asking ${hostOf(p.url())} visitors to prove they're human. The assistant carries on once it's solved.`,
      { botCheck: true },
    );
    await browsers.pauseForChallenge(id, vendor);
    return {
      text: `Stopped: ${vendor} is still showing a bot check in browser ${id} at ${p.url()}. Don't try again or get around it. The user has been asked to solve it and the browser is paused until then. Stop here; you'll be told when to carry on.`,
    };
  };
  /** `submitted`: the action sent something, so the page it led to comes with its links' addresses. */
  const after = async (ctx: McpCallContext, id: string, p: Tab, done: string, submitted = false): Promise<ToolResult> => {
    await p.waitForLoad("domcontentloaded", 10_000).catch(() => {});
    // What the action changed in place (a cart count, a panel) shows a moment later.
    await p.waitForQuiet().catch(() => {});
    const said = [done, ...p.takeDialogs()].join("\n");
    const blocked = await botCheck(ctx, id, p);
    if (blocked) return blocked;
    const links = submitted ? await pageLinks(p) : "";
    return { text: [said, await snapshot(p, ACTION_SNAPSHOT_MAX), ...(links ? [links] : [])].join("\n\n") };
  };
  /** A queued approval keeps its page open until the agent uses the browser again (design §14). */
  const held = async (chatId: string, id: string, fn: () => Promise<ToolResult>): Promise<ToolResult> => {
    const r = await fn();
    const queued = /queued as #(\d+)/.exec(r.text);
    if (!queued) return r;
    browsers.hold(id);
    // A quick answer uses this call. Otherwise the worker owns the wait and its deadline.
    const a = approvals.get(Number(queued[1]));
    if (a.kind !== "purchase" || !chats.parentOf(chatId)) return r;
    // The page's other steps go on while the user decides (tab-queue.ts); the wait holds no move of the pages.
    const moves = browsers.moveCount;
    browsers.stepWaits();
    const now = await tabs.outside(
      (left) => approvals.waitFor(a.id, Math.min(CHECKOUT_WAIT_MS, left)),
      (now) => now.status === "approved",
    );
    browsers.stepBegins();
    // Reopened meanwhile: nothing is clicked on a page the agent hasn't seen since.
    if (now.status === "approved" && browsers.moveCount !== moves) {
      browsers.reopenedNote(chatId); // this answer tells it
      const page = await snapshot(browsers.forAgent(id, chatId, true), ACTION_SNAPSHOT_MAX).catch(() => undefined);
      return {
        text: `#${a.id} was approved, but the browser was reopened while it waited: make the same click on the page as it is now.${page ? `\n\n${id}:\n${page}` : ""}`,
      };
    }
    if (now.status === "approved") return fn();
    if (now.status !== "pending")
      return {
        text: `#${a.id} was ${now.status === "rejected" ? "rejected by the user" : "withdrawn"}: don't pay. End with your result, saying so.`,
      };
    return r;
  };
  const guarded = async (ctx: McpCallContext, fn: () => Promise<ToolResult>): Promise<ToolResult> => {
    let r: ToolResult;
    try {
      r = await browsers.step(fn);
    } catch (err) {
      const hint = err instanceof StaleRef ? await err.tab.sameElementNow(err.ref).catch(() => undefined) : undefined;
      r = {
        text: (err instanceof Error ? err.message.split("\n")[0]! : String(err)) + (hint ? ` ${hint}` : ""),
        isError: true,
        ...(err instanceof WaitError ? { wait: err.ms ?? "moment" } : {}),
      };
    }
    // Nothing typed from the vault comes back to the agent.
    return vault.list().length ? { ...r, text: maskText(r.text, await vaultMasks()) } : r;
  };
  /**
   * Browsing is a worker's job (Muse's way, owner 2026-12-13): a chat's own reply starts a worker instead. A worker
   * may (its own chat, or the chat's while one of its workers runs: Claude's workers browse as their chat), and the
   * chat's agent may go on with a page the user has or just handed back. Undefined, or the text for the agent.
   */
  const mayBrowse = (chatId: string): string | undefined => {
    if (!workersBrowse()) return undefined;
    let worker: boolean;
    try {
      worker = chats.parentOf(chatId) !== undefined || chats.hasRunningWorker(chatId);
    } catch {
      return undefined; // not a chat (a background job's): as before
    }
    if (worker || browsers.userHadOne(chatId)) return undefined;
    return "KrewBot: browsing is a worker's job. Start a worker for this with your subagent tool (the worker type), with a brief saying what to find or do; tell the user in a line that you're on it and end your reply. The chat shows the worker's browser live; answer from its report.";
  };
  const browsing = (ctx: McpCallContext, id: string | undefined, fn: () => Promise<ToolResult>): Promise<ToolResult> => {
    const no =
      id && (browsers.inheritedBy?.(id, ctx.chatId) || browsers.canContinueShown?.(id, ctx.chatId)) ? undefined : mayBrowse(ctx.chatId);
    if (no) return Promise.resolve({ text: no, isError: true });
    return guarded(ctx, async () => {
      // Its pages were reopened on the browser machine: told so, with the page, instead of this step.
      const moved = browsers.reopenedNote(ctx.chatId);
      if (!moved) {
        if (!id) return fn();
        browsers.stepWaits();
        return tabs.run(
          id,
          async () => {
            browsers.stepBegins();
            // Reopened while it waited for its turn: told so first, like a step that comes after.
            const note = browsers.reopenedNote(ctx.chatId);
            return note ? reopened(ctx, id, note) : fn();
          },
          ctx.desktopSignal ?? stopSignal(ctx.chatId),
        );
      }
      return reopened(ctx, id, moved);
    });
  };
  /** The note that the pages were reopened, with the page as it is now when it can be read (the note either way). */
  const reopened = async (ctx: McpCallContext, id: string | undefined, note: string): Promise<ToolResult> => {
    const now =
      id && browsers.get(id) ? await (async () => snapshot(look(ctx, id), ACTION_SNAPSHOT_MAX))().catch(() => undefined) : undefined;
    return { text: now ? `${note}\n\n${id}:\n${now}` : note };
  };
  const visit = (
    ctx: McpCallContext,
    tool: "browser_open" | "browser_navigate",
    args: { url: string; browser?: string },
    act: () => Promise<ToolResult>,
  ) =>
    browsing(ctx, args.browser, async () => {
      const ask = URL.canParse(args.url) && privateQuery(new URL(args.url));
      if (!ask) return act();
      const review = () => withApproval(approvals, ctx, tool, args, ask.action, act, { kind: ask.kind, askOnly: true });
      if (!args.browser) return review();
      if (await page(ctx, args.browser).visitedCheckout(new URL(args.url))) return act();
      return held(ctx.chatId, args.browser, review);
    });
  const loginFor = (url: string) => {
    let host = "";
    try {
      host = new URL(url).hostname.replace(/^www\./, "");
    } catch {
      return undefined;
    }
    return vault
      .list()
      .find(
        (e) => e.kind === "login" && e.site && (host === e.site.replace(/^www\./, "") || host.endsWith(`.${e.site.replace(/^www\./, "")}`)),
      );
  };

  /** Workers' "all in use" answers in a row, to stop the asking after BLOCKED_AFTER. */
  const refused = new Refusals();
  /**
   * What holds the browsers: each one's chat, and the approvals waiting on the user there. Another person's chats
   * (a hosted assistant's owner and guests) are named only as that, with nothing of what they wait on.
   */
  const holders = (chatId: string): { browsers: string; approvals: string } => {
    const who = chats.askerOf(chatId);
    const waiting = approvals.list(true);
    const own = (c: string) => chats.exists(c) && chats.askerOf(c) === who;
    const lines = browsers.list().map((b) => {
      if (!chats.exists(b.chatId)) return `${b.id} in a closed chat`;
      if (!own(b.chatId)) return `${b.id} in another person's chat`;
      const asks = waiting.filter((a) => a.chatId === b.chatId).map((a) => `#${a.id}`);
      const why = b.takenOver ? ", the user is using it" : asks.length ? `, waiting on the user's answer to ${asks.join(", ")}` : "";
      return `${b.id} in "${chats.get(b.chatId).title}"${why}`;
    });
    const held = new Set(
      browsers
        .list()
        .filter((b) => own(b.chatId))
        .map((b) => b.chatId),
    );
    const asks = waiting.filter((a) => held.has(a.chatId)).map((a) => `#${a.id} ${a.action}`);
    return { browsers: lines.join("; "), approvals: asks.join("; ") };
  };

  /** The cookies the browser had when a run nobody follows opened its page; undefined: they couldn't be read. */
  const cookiesBefore = new WeakMap<Tab, SiteCookie[] | undefined>();
  /** Pages of such a run that opened a link that may have signed the browser in: any session cookie counts from then on. */
  const maySignIn = new WeakSet<Tab>();

  /** An address a run nobody follows may open (Approvals.mayOpen), as for WebFetch. */
  const lookUrl = (chatId: string, address: string): string => {
    const url = checkUrl(address);
    const u = new URL(url);
    if (!approvals.mayOpen(chatId, u))
      throw new Error(
        "This run opens an address only when a page or result here showed it or the person wrote it; else a site's front page. Open that, or find the page with a web search, and go on from there.",
      );
    return url;
  };

  /**
   * A step in a run nobody follows, on a site the browser is signed in to: undefined, go on; an address, open that instead
   * of pressing the link; or why it's refused.
   */
  const readsOnly = async (
    ctx: McpCallContext,
    p: Tab,
    act: Act,
    ref?: string,
  ): Promise<{ open: string } | { refused: string } | undefined> => {
    if (!approvals.neverAsks(ctx.chatId)) return undefined;
    const [place, control] = await Promise.all([placeOf(p), ref ? controlAt(p, ref) : focusedControl(p)]);
    const before = cookiesBefore.get(p);
    const now = await browsers.cookies().catch(() => undefined);
    const at = [place, ...(control ? [control] : [])];
    const signed = !before || !now || at.some((x) => x.stored || (x.host && signedInAt(x.host, now, maySignIn.has(p) ? now : before)));
    // What has the focus inside another page's frame can't be told from here: as if signed in there.
    // Someone may have sent it to a site neither the person nor its own search named: what's typed, chosen or pressed
    // there would reach them. A page number too, on a site that asks for a code.
    const unknown = [place, ...(control ? [control] : [])].find((x) => !approvals.trusts(ctx.chatId, x.host));
    if (!signed && !unknown && !control?.frame) return undefined;
    const ok = onlyReads(control, ref ? await inspect(p, ref) : await focused(p), act, !!unknown);
    if (ok === true) return undefined;
    if (ok) {
      if (new URL(ok.open).hostname !== place.host) maySignIn.add(p);
      return ok;
    }
    if (unknown)
      return {
        refused: `Neither the person nor a web search of yours in this run named ${unknown.host || "this site"} (or a mail did), so this run only reads there: links, and what opens or closes. If this is the step to take next, offer it in your message.`,
      };
    return {
      refused: `The browser is signed in at ${hostOf(p.url())}, and this run only reads there: links, search, filters and what opens or closes. If this is the step to take next, offer it in your message.`,
    };
  };

  /** Opens a browser for the chat, or says what the user has to do first (setup card, profiles, Chrome access). */
  const openFor = async (chatId: string, url: string): Promise<{ id: string; page: Tab } | string> => {
    if (approvals.neverAsks(chatId)) {
      const mine = browsers.list(chatId)[0];
      if (mine) return `You have browser ${mine.id} open already: use it, or close it (browser_close) first.`;
      // With the sessions the browser has; no new ones are brought over. One browser stays free for their chats.
      if (!browsers.opensQuietly() || profiles?.pending() || browsers.list().length >= browsers.max - 1)
        return "No browser is free for this run: go on without one.";
      const to = url === "about:blank" ? url : lookUrl(chatId, url);
      const before = await browsers.cookies().catch(() => undefined);
      const opened = await browsers.openPage(chatId, to);
      cookiesBefore.set(opened.page, before);
      if (to !== "about:blank" && approvals.givenLink(chatId, new URL(to))) maySignIn.add(opened.page);
      return opened;
    }
    // The user's own Chrome not set up yet: one card asks for everything it needs; the agent waits.
    const wait = await setup?.check(chatId);
    if (wait) return wait;
    // Before the first browser: import the user's Chrome profile, or start fresh (asked once).
    if (profiles?.pending()) return profiles.ask(chatId);
    if (chats.parentOf(chatId)) {
      // Retained pages still count toward the total. Only active workers count toward the worker limit.
      const mine = browsers.list(chatId)[0];
      if (mine)
        return `You have browser ${mine.id} open already, and a worker uses one at a time: use it, or close it (browser_close) first.`;
      const free = () =>
        workerMayOpen(
          browsers.list().map((b) => chats.usingWorkerSlot(b.chatId)),
          browsers.max,
        );
      // shortcut: two workers opening at the same moment can both pass; openPage still holds the five.
      if (!free()) {
        chats.waitForBrowser(chatId, true);
        const end = Date.now() + CHECKOUT_WAIT_MS;
        while (!free() && Date.now() < end) await Bun.sleep(500);
        // Still none: its row keeps saying so across its next wait, not "Running" between two.
        if (!free()) {
          return noBrowserFree(browsers.list().length >= browsers.max, holders(chatId), refused.add(chatId));
        }
      }
      refused.delete(chatId);
      chats.waitForBrowser(chatId, false);
    }
    if (url !== "about:blank") {
      const ask = await siteLogins?.before(chatId, url);
      if (ask) return ask;
      await logins?.(url, chatId).catch(() => {});
    }
    try {
      return await browsers.openPage(chatId, url === "about:blank" ? url : checkUrl(url));
    } catch (err) {
      // The user's own Chrome can't be used right now: a card says how to fix it.
      if (err instanceof ChromeAccessError) return askForChromeAccess({ chats, events }, chatId, err);
      throw err;
    }
  };
  /** Vault values, to mask out of what the browser tools return (a page shows what was typed into it). */
  let masks: { at: number; values: Promise<string[]> } | undefined;
  const vaultMasks = (): Promise<string[]> => {
    if (!masks || Date.now() - masks.at > 15_000) masks = { at: Date.now(), values: vault.allValues().catch(() => []) };
    return masks.values;
  };
  /**
   * Typed text with its {{vault:name}} placeholders filled in (decisions of 2026-11-18; both paths), or
   * the text for the agent: a login (browser_login types those), or a secret going to another site, which asks.
   * `compact`: each value with only its letters and digits (the agent never sees a value, so can't strip it itself).
   */
  const fillVault = async (chatId: string, p: Tab, text: string, compact = false): Promise<{ text: string } | string> => {
    const host = hostOf(p.url());
    if (approvals.neverAsks(chatId) && new RegExp(PLACEHOLDER).test(text)) return NOBODY_TO_ASK;
    let out = text;
    for (const [whole, name] of [...text.matchAll(PLACEHOLDER)]) {
      if (whole.includes(".")) return "Logins aren't typed: use browser_login.";
      const { value, fits } = await vault.secretFor(name!, host);
      if (!fits) {
        let ran = false;
        const r = await withApproval(
          approvals,
          { chatId, timeZone: "", turnId: "" },
          "browser_vault",
          { name, host },
          `Type the vault secret “${name}” into ${host}`,
          async () => ((ran = true), { text: "" }),
          { kind: "vault-other-host", scope: host },
        );
        if (!ran) return r.text;
      }
      out = out.split(whole).join(compact ? compactValue(value) : value);
    }
    if (out !== text) {
      masks = undefined;
      p.secretTyped = true;
    }
    return { text: out };
  };
  if (gate)
    gate.hooks = {
      open: openFor,
      mayBrowse,
      beforeNavigate: async (chatId, url) =>
        (await siteLogins?.before(chatId, url)) ?? (await logins?.(url, chatId).catch(() => {}), undefined),
      // The harness has no bot-check step of its own: a captcha after its navigation borrows the site's
      // cookies and loads the page again; the agent sees the page as it is when it looks.
      afterNavigate: async (chatId, p, url) => {
        if (!siteLogins) return;
        await p.waitForLoad("domcontentloaded", 15_000).catch(() => {});
        await Bun.sleep(2_000);
        if ((await challengeOn(p).catch(() => undefined))?.kind !== "user") return;
        if ((await siteLogins.afterChallenge(chatId, url)) !== "borrowed") return;
        log.info("bot check: borrowed the site's cookies, loading the page again", { chatId, url });
        await p.goto(url).catch(() => {});
      },
      unclear: (chatId, id, p, info, press) => {
        const wait = buttons.check({ chatId }, id, p, info, press);
        return wait && `KrewBot: ${wait}`;
      },
      approve: async (chatId, id, p, verb, info) => {
        const ctx = { chatId, timeZone: "", turnId: "" };
        let ran = false;
        const r = await held(chatId, id, () =>
          withApproval(
            approvals,
            ctx,
            "browser_harness",
            approvalKey(id, p, info),
            describeAction(p, verb, info),
            async () => ((ran = true), { text: "" }),
            actionKind(p, info),
          ),
        );
        return ran
          ? undefined
          : `KrewBot: ${r.text.replace("call this tool again with exactly the same arguments", "do exactly the same click or key press again")}`;
      },
      masks: () => vault.allValues(),
      typeVault: async (chatId, _id, p, text) => {
        const filled = await fillVault(chatId, p, text);
        return typeof filled === "object"
          ? filled
          : `KrewBot: ${filled.replace("call this tool again with exactly the same arguments", "type exactly the same text again")}`;
      },
    };
  /** The current browser: the one named, or the chat's latest (browser-harness doesn't name them). */
  const current = (ctx: McpCallContext, id?: string) => {
    const b = id ?? browsers.list(ctx.chatId).at(-1)?.id;
    if (!b) throw new Error("There's no browser open in this chat.");
    return b;
  };
  const HARNESS_KEEPS = new Set([
    "browser_button_does",
    "browser_show_user",
    "browser_login",
    "browser_import_cookies",
    "browser_keep_open",
  ]);

  return [
    defineTool({
      name: "browser_open",
      core: true,
      untrusted: true,
      title: "Open a browser",
      description: `Open a web page in a new browser (up to ${browsers.max} at once, shared with the user's other chats; cookies are kept between browsers). Returns the browser id and the page's accessibility snapshot, whose [ref=eN] marks are what browser_click/type/select act on. Only when the task needs a real browser: a site that needs the user's logins, clicking through, filling in, or that blocks a plain fetch (live prices, availability). A question a search answers goes to web search; one public page that serves its text goes to WebFetch.`,
      input: {
        intent,
        url: z.string().max(4000).describe("An http or https URL"),
        profile: z
          .string()
          .max(200)
          .optional()
          .describe(
            "The user's own Chrome only: the profile (its name) to open this site in, only when the user asks for one; remembered for the site. Otherwise each site opens in the profile signed in to it",
          ),
      },
      handler: (ctx, args) =>
        visit(ctx, "browser_open", args, async () => {
          const { url, profile } = args;
          const picker = chromeProfiles?.();
          if (profile && picker) {
            const chosen = picker.find(profile);
            if (!chosen)
              return {
                text: `No Chrome profile is called “${profile}”. Their profiles: ${picker
                  .profiles()
                  .map((p) => `“${p.name}”`)
                  .join(", ")}.`,
              };
            picker.remember(url, chosen);
          }
          const opened = await openFor(ctx.chatId, url);
          if (typeof opened === "string") return { text: opened };
          const { id, page: p } = opened;
          const where = picker?.describe(url);
          // The apps place the browser's card under the reply whose result starts "Opened browser <id>" (ChatView.placeBrowsers).
          return after(ctx, id, p, where ? `Opened browser ${id}. ${where}` : `Opened browser ${id}.`);
        }),
    }),
    defineTool({
      name: "browser_navigate",
      core: true,
      untrusted: true,
      title: "Go to a page",
      description: 'Load another URL in an open browser (or go back with url "back").',
      input: { browser, intent, url: z.string().max(4000) },
      handler: (ctx, args) =>
        visit(ctx, "browser_navigate", args, async () => {
          const p = page(ctx, args.browser);
          if (args.url === "back") await p.goBack(15_000);
          else {
            const quiet = approvals.neverAsks(ctx.chatId);
            const url = quiet ? lookUrl(ctx.chatId, args.url) : checkUrl(args.url);
            if (quiet && approvals.givenLink(ctx.chatId, new URL(url))) maySignIn.add(p);
            if (!quiet) {
              const ask = await siteLogins?.before(ctx.chatId, url);
              if (ask) return { text: ask };
              await logins?.(url, ctx.chatId).catch(() => {});
            }
            await p.goto(url, 30_000);
          }
          return after(ctx, args.browser, p, args.url === "back" ? "Went back." : "Loaded.");
        }),
    }),
    defineTool({
      name: "browser_snapshot",
      core: true,
      untrusted: true,
      title: "Read the page",
      description: "The page's current accessibility snapshot with element refs.",
      input: { browser },
      readOnly: true,
      // Made again to follow a job or a page: its repeats are watching (Repeats).
      watch: true,
      handler: (ctx, args) =>
        browsing(ctx, args.browser, async () => {
          const p = look(ctx, args.browser);
          return (await botCheck(ctx, args.browser, p)) ?? { text: await snapshot(p) };
        }),
    }),
    defineTool({
      name: "browser_screenshot",
      untrusted: true,
      title: "Screenshot the page",
      description: "A screenshot of the visible page, when the layout or an image matters.",
      input: { browser },
      readOnly: true,
      handler: (ctx, args) =>
        browsing(ctx, args.browser, async () => {
          const p = look(ctx, args.browser);
          const blocked = await botCheck(ctx, args.browser, p);
          if (blocked) return blocked;
          const shot = await p.screenshot(70);
          return { text: `Screenshot of ${p.url()}`, image: { data: shot.toString("base64"), mimeType: "image/jpeg" } };
        }),
    }),
    defineTool({
      name: "browser_click",
      core: true,
      untrusted: true,
      title: "Click",
      description:
        "Click an element by ref. Clicks that submit a form or commit to something (buy, pay, post, send, confirm, delete…) need the user's approval: the first call queues it; after approval call again with the same arguments.",
      input: { browser, intent, ref },
      handler: (ctx, args) =>
        browsing(ctx, args.browser, async () => {
          const p = page(ctx, args.browser);
          const kept = await readsOnly(ctx, p, "click", byRef(args.ref));
          if (kept && "refused" in kept) return { text: kept.refused };
          const info = await inspect(p, args.ref);
          const wait = buttons.check(ctx, args.browser, p, info, "click");
          if (wait) return { text: approvals.neverAsks(ctx.chatId) ? NOBODY_TO_ASK : wait };
          const asks = !!clickNeedsApproval(info);
          const click = async () => {
            await (kept ? p.goto(checkUrl(kept.open), 30_000) : p.click(byRef(args.ref)));
            const r = await after(ctx, args.browser, p, `Clicked “${info.name || args.ref}”.`, asks);
            // The order needs card details (the page put the focus on an empty card field): the user's to enter.
            const hint = await focusedCardHint(p);
            return hint ? { ...r, text: `${r.text}\n\n${hint}` } : r;
          };
          if (!asks) return click();
          // An option of a closed drop-down isn't drawn: nothing to uncover, the click chooses it once approved.
          await p.ensureUncovered(byRef(args.ref)).catch((e) => {
            if (!(e instanceof NotShown && e.where === "select")) throw e;
          });
          return held(ctx.chatId, args.browser, () =>
            withApproval(
              approvals,
              ctx,
              "browser_click",
              approvalKey(args.browser, p, info),
              describeAction(p, "Click", info),
              click,
              actionKind(p, info),
            ),
          );
        }),
    }),
    defineTool({
      name: "browser_type",
      core: true,
      untrusted: true,
      title: "Type into a field",
      description:
        "Type text into a field by ref (replacing what's there). With submit: true it also presses Enter, which needs the user's approval when it would submit a form. Never type passwords: use browser_login, for logging in and for setting a new password. A secret the user saved in the vault: type {{vault:name}} and KrewBot fills it in; you never see the value. When the field wants it without spaces or dashes (an IBAN, a card or phone number), add vaultCompact: true.",
      input: {
        browser,
        intent,
        ref,
        text: z.string().max(10_000),
        submit: z.boolean().optional(),
        vaultCompact: z
          .boolean()
          .optional()
          .describe("Type each {{vault:name}} value with only its letters and digits (no spaces, dashes or dots)"),
      },
      handler: (ctx, args) =>
        browsing(ctx, args.browser, async () => {
          const p = page(ctx, args.browser);
          const ref = byRef(args.ref);
          const kept = await readsOnly(ctx, p, "type", ref);
          if (kept && "refused" in kept) return { text: kept.refused };
          if (await p.callOn(ref, (el: HTMLInputElement) => el.type === "password").catch(() => false)) {
            return {
              text: "That's a password field: use browser_login (logging in or setting a new password), which asks the user and fills it without you seeing it.",
              isError: true,
            };
          }
          // Card details are the user's to enter (card-fields.ts).
          if (args.text.trim()) {
            const facts = await p.callOn<undefined, CardFacts>(ref, CARD_FACTS).catch(() => undefined);
            const refused = facts && (await cardTypingRefused(args.text, facts, async () => (await inspect(p, args.ref)).checkout));
            if (refused) return { text: refused, isError: true };
          }
          const filled = await fillVault(ctx.chatId, p, args.text, args.vaultCompact);
          if (typeof filled !== "object") return held(ctx.chatId, args.browser, async () => ({ text: filled }));
          await p.fill(ref, filled.text);
          if (!args.submit) return after(ctx, args.browser, p, "Typed.");
          const info = await focused(p, ref);
          const wait = info && buttons.check(ctx, args.browser, p, info, "Enter");
          if (wait) return { text: approvals.neverAsks(ctx.chatId) ? NOBODY_TO_ASK : wait };
          const asks = !!info && !!keyNeedsApproval("Enter", info);
          const press = async () => {
            await p.focus(ref);
            await p.press("Enter");
            return after(ctx, args.browser, p, "Typed and pressed Enter.", asks);
          };
          if (!asks) return press();
          return held(ctx.chatId, args.browser, () =>
            withApproval(
              approvals,
              ctx,
              "browser_type",
              approvalKey(args.browser, p, info),
              describeAction(p, "Press Enter in", info),
              press,
              actionKind(p, info),
            ),
          );
        }),
    }),
    defineTool({
      name: "browser_select",
      core: true,
      untrusted: true,
      title: "Choose an option",
      description: "Choose option(s) in a select element by ref.",
      input: { browser, intent, ref, values: z.array(z.string()).min(1).max(20) },
      handler: (ctx, args) =>
        browsing(ctx, args.browser, async () => {
          const p = page(ctx, args.browser);
          const kept = await readsOnly(ctx, p, "select", byRef(args.ref));
          if (kept && "refused" in kept) return { text: kept.refused };
          const picked = await p.select(byRef(args.ref), args.values);
          return after(ctx, args.browser, p, `Selected ${picked.map((v) => `“${v}”`).join(", ")}.`);
        }),
    }),
    defineTool({
      name: "browser_press",
      core: true,
      untrusted: true,
      title: "Press a key",
      description:
        "Press a key on the focused element (e.g. Escape, Tab, ArrowDown, Enter). Enter or Space on a submit button, Enter in a form field that submits, or Enter in a message box needs approval like a click.",
      input: { browser, intent, key: z.string().min(1).max(40) },
      handler: (ctx, args) =>
        browsing(ctx, args.browser, async () => {
          const p = page(ctx, args.browser);
          const kept = await readsOnly(ctx, p, { key: args.key });
          if (kept) return { text: "refused" in kept ? kept.refused : "Open this link with browser_click." };
          const key = pressKey(args.key);
          // Where the key goes, through frames; not checked, it isn't pressed.
          const found = key ? await focusedForKey(p) : await focused(p);
          if (found === "unknown")
            return { text: "KrewBot couldn't check where the focus is (the page may be changing): look again, then press the key." };
          const info = found;
          // A page's shortcut key (accesskey) presses its element as a click would, wherever the focus is.
          const shortcut = await pressedByAccessKey(p, accessKeysOf(keyFor(args.key)));
          if (shortcut === "unknown")
            return {
              text: "KrewBot couldn't check what the page's shortcut key presses (the page may be changing): look again, then press the key.",
            };
          for (const [el, press] of [...(info && key ? [[info, key] as const] : []), ...shortcut.map((el) => [el, "click"] as const)]) {
            const wait = buttons.check(ctx, args.browser, p, el, press);
            if (wait) return { text: approvals.neverAsks(ctx.chatId) ? NOBODY_TO_ASK : wait };
          }
          const clicked = shortcut.find((el) => clickNeedsApproval(el));
          const target = clicked ?? info;
          const asks = !!clicked || !!keyNeedsApproval(key ? args.key.replace(/[^+]*$/, key) : args.key, info);
          const press = async () => {
            await p.press(args.key);
            return after(ctx, args.browser, p, `Pressed ${args.key}.`, asks);
          };
          if (!asks) return press();
          return held(ctx.chatId, args.browser, () =>
            withApproval(
              approvals,
              ctx,
              "browser_press",
              { key: args.key, ...approvalKey(args.browser, p, target!) },
              describeAction(p, clicked ? `Press ${args.key}, the page's shortcut key for` : `Press ${args.key} on`, target!),
              press,
              actionKind(p, target!),
            ),
          );
        }),
    }),
    defineTool({
      name: "browser_button_does",
      core: true,
      title: "Say what a button does",
      description:
        "Only after KrewBot held a click or key because it can't tell what the button does: say what it does, then do the same again.",
      input: {
        browser,
        held: z.string().max(20).describe("The code KrewBot gave when it held the press"),
        does: z
          .string()
          .min(3)
          .max(200)
          .describe('What pressing it does, from what you see, e.g. "Opens the order\'s details", "Pays ₪120 for a desk lamp"'),
        total: z.string().max(40).optional().describe('When it pays: the final total, exactly as the page shows it, e.g. "₪120.00"'),
        pays: z.boolean().describe("Whether pressing it pays, places an order or could charge the user. Not sure: true"),
      },
      handler: (ctx, args) =>
        browsing(ctx, args.browser, async () => ({
          text: buttons.answer(ctx, args.browser, look(ctx, args.browser), args.held, args.does, args.pays, args.total),
        })),
    }),
    defineTool({
      name: "browser_scroll",
      core: true,
      untrusted: true,
      title: "Scroll",
      description: "Scroll the page down (or up) to load or reveal more.",
      input: { browser, intent, direction: z.enum(["down", "up"]).default("down") },
      handler: (ctx, args) =>
        browsing(ctx, args.browser, async () => {
          const p = look(ctx, args.browser);
          await p.wheel(args.direction === "up" ? -700 : 700);
          await Bun.sleep(300);
          return after(ctx, args.browser, p, `Scrolled ${args.direction}.`);
        }),
    }),
    defineTool({
      name: "browser_wait",
      untrusted: true,
      title: "Wait for the page",
      description:
        "Wait until some text appears on the page, or (without text) until it stops loading, then read it. Use this instead of sleeping in the shell when a page is still loading.",
      input: {
        browser,
        intent,
        text: z.string().min(1).max(200).optional().describe("Text to wait for, e.g. a result you expect"),
        seconds: z.number().int().min(1).max(60).default(15).describe("The longest to wait"),
      },
      readOnly: true,
      // Made again to follow a job or a page: its repeats are watching (Repeats).
      watch: true,
      handler: (ctx, args) =>
        browsing(ctx, args.browser, async () => {
          const p = look(ctx, args.browser);
          const timeout = args.seconds * 1000;
          const found = args.text ? await p.waitForText(args.text, timeout) : await p.waitForLoad("networkidle", timeout);
          const what = args.text
            ? `"${args.text}" ${found ? "appeared" : `didn't appear in ${args.seconds}s`}`
            : found
              ? "The page finished loading"
              : `The page was still loading after ${args.seconds}s`;
          return after(ctx, args.browser, p, `${what}.`);
        }),
    }),
    defineTool({
      name: "browser_list",
      untrusted: true,
      title: "List browsers",
      description: "The browsers open in this chat.",
      input: {},
      readOnly: true,
      handler: (ctx) => {
        const list = browsers.list(ctx.chatId);
        return {
          text: list.length
            ? list.map((b) => `${b.id}: ${b.title || "(untitled)"} ${b.url}${b.takenOver ? " (the user is using it)" : ""}`).join("\n")
            : "No browsers open in this chat.",
        };
      },
    }),
    defineTool({
      name: "browser_close",
      core: true,
      title: "Close a browser",
      description: "Close a browser you're done with (cookies are kept).",
      input: { browser },
      handler: (ctx, args) =>
        guarded(ctx, async () => {
          page(ctx, args.browser);
          await browsers.close(args.browser, "the agent closed it");
          return { text: `Closed ${args.browser}.` };
        }),
    }),
    defineTool({
      name: "browser_keep_open",
      title: "Keep a browser open",
      description:
        "Your browsers close when you answer. Keep one open past this reply only when that's reasonable: the user is likely to look at it, or the task goes on there in your next turn. It lasts until your next answer (call it again then to keep it longer); unused for 15 minutes, it closes anyway.",
      input: { browser: browser.optional(), reason: z.string().min(3).max(300).describe("Why it stays open, in a few words") },
      handler: (ctx, args) =>
        guarded(ctx, async () => {
          const id = current(ctx, args.browser);
          browsers.keepOpen(id, ctx.chatId, args.reason);
          return { text: `${id} stays open after this reply.` };
        }),
    }),
    defineTool({
      name: "browser_show_user",
      core: true,
      title: "Show the browser to the user",
      description:
        "Bring the browser up for the user only for a step that still needs them, such as a login or payment. If they already supplied what the page needs, check the page and continue. Choices go in your reply's final message instead. They can watch and take over; when they hand it back you'll be told in this chat. Then stop and wait.",
      input: { browser: browser.optional(), reason: z.string().min(3).max(300) },
      handler: (ctx, args) =>
        guarded(ctx, async () => {
          const id = current(ctx, args.browser);
          page(ctx, id);
          showUser(ctx, id, args.reason);
          return {
            text: "The user has been asked to look at the browser. Stop here. A chat reply can let you continue on this page even if they never take over. Check a fresh snapshot before asking them to act again.",
          };
        }),
    }),
    defineTool({
      name: "browser_import_cookies",
      title: "Import cookies from the user's browser",
      description:
        "Only with KrewBot's own browser (not when the browser is the user's own Chrome, which is already signed in where they are). When a site needs the user's existing login and they'd rather not log in again: ask to import its cookies from their own browser (Chrome, Arc, Brave, Edge or Safari) on their Mac. Shows a card; the user allows it and picks this site or all sites. You only get a count. You'll be told when it's done.",
      input: {
        from: z.enum(["chrome", "arc", "brave", "edge", "safari"]),
        site: z.string().min(3).max(253).describe("The site, e.g. linkedin.com"),
        reason: z.string().min(3).max(300).describe("One line on why, shown on the card"),
      },
      available: hasMac,
      handler: (ctx, args) => {
        // The user's own Chrome is already signed in where they are: nothing to import, and KrewBot never writes
        // cookies into it. A card would only fail when they allow it.
        if (browsers.engine === "your-chrome")
          return {
            text: "No import needed: the browser is the user's own Chrome, signed in wherever they are in Chrome. If the site still asks to log in, they're not logged in there in Chrome: ask them to log in to it in Chrome (or use browser_login), then open the page again.",
            isError: true,
          };
        const site = args.site
          .toLowerCase()
          .replace(/^https?:\/\//, "")
          .replace(/\/.*$/, "")
          .replace(/^www\./, "");
        chats.addMessage(ctx.chatId, "system", [
          { type: "card", card: "cookie_import", cookies: { browser: args.from, site, reason: args.reason } },
        ]);
        return {
          text: `A card asking to import ${site} cookies from ${args.from} is showing in the chat. Stop here; you'll be told when it's done.`,
        };
      },
    }),
    defineTool({
      name: "browser_login",
      core: true,
      title: "Log in on the page",
      description:
        "When the page shows a login form, or a form that sets a password (a reset, a change, a sign-up): the user takes it from a card. They pick a saved login or type one, or type the new password; KrewBot fills it into the page, submits it and saves a new password in the vault. A sign-up form is handed to the user to fill in themselves. You never see a username or password. You'll be told in this chat when it's done.",
      input: { browser: browser.optional() },
      handler: (ctx, args) =>
        guarded(ctx, async () => {
          const bid = current(ctx, args.browser);
          const p = page(ctx, bid);
          if (!(await hasLoginForm(p))) return { text: "There's no login form on this page; open the login page first.", isError: true };
          let site = p.url();
          try {
            site = new URL(site).hostname.replace(/^www\./, "");
          } catch {
            // keep the URL
          }
          const form = await passwordForm(p);
          if (form.kind === "signup") {
            showUser(ctx, bid, `Create your account on ${site}: fill in the form yourself, then hand the browser back.`, {
              signup: site,
            });
            return {
              text: `This is a sign-up form: the user is filling it in themselves. Stop here; you'll be told when they hand the browser back.`,
            };
          }
          const saved = loginFor(p.url());
          if (!saved && form.kind === "login") {
            const question = await siteLogins?.before(ctx.chatId, p.url(), "login");
            if (question) return { text: question };
            if (!chats.canAsk(ctx.chatId)) return { text: "The task ended.", isError: true };
          }
          browsers.hold(bid);
          const fresh = form.kind === "new" ? { newPassword: true, ...(form.current ? { current: true } : {}) } : {};
          chats.addMessage(ctx.chatId, "system", [
            {
              type: "card",
              card: "browser_login",
              login: { browserId: bid, site, ...(saved ? { saved: saved.name } : {}), ...fresh },
            },
          ]);
          log.info(form.kind === "new" ? "showed a new-password card" : "showed a login card", { id: bid, chatId: ctx.chatId });
          return {
            text:
              form.kind === "new"
                ? `A card for setting the new password on ${site} is showing in the chat. Stop here; you'll be told when it's done.`
                : `A login card for ${site} is showing in the chat. Stop here; you'll be told when the user has logged in.`,
          };
        }),
    }),
  ].map((t) => (!gate?.available || HARNESS_KEEPS.has(t.name) ? t : { ...t, available: () => pageTools() && (t.available?.() ?? true) }));
}
