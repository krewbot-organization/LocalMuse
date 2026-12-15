// Asking for macOS permissions with a card, never a bare macOS prompt mid-task (design §13, decisions of
// 2026-11-15). A Mac tool that needs a permission macOS hasn't granted doesn't run: the Mac app says what it
// needs (mac.result `needs`), and one mac_access card in the chat asks for it (Allow / Open Mac Settings /
// Don't allow / Check again; on the iPhone, Remind me on my Mac). The task waits; while the card is open the
// server asks the Mac now and then, and once it's on the card is done and the agent carries on by itself.
// The same card offers Start at login once, after the user's 15th message. Like ChromeSetup (§14), whose
// browser card stays as it is.
import type { ChatStore } from "../chats/chat-store.ts";
import { completeCard, findCard, optionalCard, type CardKind, type CardPart } from "../chats/cards.ts";
import { RpcError } from "../core/errors.ts";
import type { EventHub } from "../core/events.ts";
import { logger } from "../core/log.ts";
import { type Db, kvGet, kvSet } from "../db/database.ts";
import type { MacAccessKind, MacPermissionState, Message } from "../protocol/models.ts";
import { type MacBridge, OWNER } from "./mac-bridge.ts";
import { macPermissions } from "./mac-permissions.ts";

const log = logger("mac");
export const NOTIFY_TOOL = "mac_notify";
/** Start at login is offered once, after this many of the user's own messages. */
export const LOGIN_ITEM_AFTER = 15;
const OFFERED = "mac.loginItemOffered";
/** Open cards older than this aren't picked up again by themselves: the person has moved on (Check again still works). */
const RESUME_WITHIN_MS = 24 * 60 * 60_000;

/** Cards only the Mac can finish, and the notification "Remind me on my Mac" sends there. */
const REMIND: Partial<Record<CardKind, (c: CardPart) => { title: string; body: string }>> = {
  mac_access: (c) => ({ title: ACCESS[c.access!.kind].title, body: `${c.access!.reason} Open KrewBot to allow it.` }),
  browser_access: () => ({
    title: "Let your assistant use Chrome",
    body: "Your assistant is waiting to use your Chrome. Open KrewBot to finish.",
  }),
  cookie_import: (c) => ({ title: "Import cookies?", body: `${c.cookies!.reason} Open KrewBot to import them.` }),
};

/** Each kind: the card's title, and what the agent is told it is (and why). */
export const ACCESS: Record<MacAccessKind, { title: string; what: string }> = {
  "full-disk-access": { title: "Check browser profiles on your Mac?", what: "Full Disk Access" },
  messages: { title: "Turn on Messages?", what: "Messages (Full Disk Access, to read your messages)" },
  "automation-notes": { title: "Let KrewBot use Notes?", what: "permission to control Notes (to search, read and create notes)" },
  "automation-messages": {
    title: "Let KrewBot use Messages?",
    what: "permission to control Messages (to send the messages you approve)",
  },
  "automation-finder": { title: "Let KrewBot use the Finder?", what: "permission to control the Finder (to read its selection)" },
  "automation-chrome": { title: "Let KrewBot use Chrome?", what: "permission to control Google Chrome" },
  "screen-recording": { title: "Let KrewBot see a window?", what: "Screen Recording (to take a screenshot of a window)" },
  contacts: { title: "Let KrewBot use Contacts?", what: "access to Contacts (to look people up)" },
  calendars: { title: "Let KrewBot use Calendar?", what: "access to Calendar (to read and add events)" },
  reminders: { title: "Let KrewBot use Reminders?", what: "access to Reminders (to read and add reminders)" },
  "login-item": { title: "Start KrewBot at login?", what: "Start at login" },
  "this-mac": {
    title: "This Mac hasn't allowed your assistant to use it",
    what: "the user's OK on their Mac to use it (Settings → This Mac)",
  },
};

export interface MacAccessDeps {
  chats: ChatStore;
  events: EventHub;
  bridge: MacBridge;
  db: Db;
  tellAgent: (chatId: string, text: string, asker?: string, messageId?: string) => void;
  /** A card was posted (`asked`) or granted (`granted`): the onboarding metrics. */
  counted?: (result: "asked" | "granted", kind: MacAccessKind) => void;
  /** How often to ask the Mac while a card is open, and for how long after it opened or was checked. */
  pollMs?: number;
  watchMs?: number;
}

export class MacAccess {
  /** Open cards being watched: card message id → stop. */
  private watching = new Map<string, () => void>();

  constructor(private readonly d: MacAccessDeps) {}

  /**
   * A tool needs a permission macOS hasn't granted: one card asks for it (the chat's open one for the same
   * kind, if there is one). Returns what to tell the agent.
   */
  ask(chatId: string, kind: MacAccessKind, reason: string): string {
    const open = this.openCard(chatId, kind);
    const id = open?.message.id ?? this.post(chatId, kind, reason).id;
    // Messages and this Mac are done by the Mac's own register (mac.register), not by polling.
    if (kind !== "messages" && kind !== "this-mac") this.watch(id);
    return (
      `Stopped: this needs ${ACCESS[kind].what} on the user's Mac, which macOS hasn't granted yet. A card asks the user for it. ` +
      "Don't retry and don't work around it: say in one short line that you'll carry on once it's allowed, then stop. You'll be told when it's on."
    );
  }

  /** Discovery is optional. One offer per owner conversation, even across workers and restarts. */
  offerProfileAccess(chatId: string): void {
    const { chats } = this.d;
    if (!chats.exists(chatId) || chats.askerOf(chatId) !== OWNER) return;
    const target = chats.parentOf(chatId) ?? chatId;
    if (!chats.exists(target) || chats.askerOf(target) !== OWNER) return;
    const kind = "full-disk-access";
    if (chats.cardsIn(target, ["mac_access"]).some(({ card }) => card.access?.kind === kind)) return;
    const message = this.post(
      target,
      kind,
      "Checking browser profiles requires Full Disk Access. This gives KrewBot access to protected data beyond your browser. You can keep browsing without it.",
    );
    this.watch(message.id);
  }

  private post(chatId: string, kind: MacAccessKind, reason: string): Message {
    const m = this.d.chats.addMessage(chatId, "system", [{ type: "card", card: "mac_access", access: { kind, reason } }]);
    this.d.counted?.("asked", kind);
    this.d.events.publish({ type: "alert", chatId, messageId: m.id, title: ACCESS[kind].title, body: reason });
    return m;
  }

  private openCard(chatId: string, kind: MacAccessKind): { message: Message; card: CardPart } | undefined {
    for (const message of this.d.chats.listMessages(chatId, { limit: 50 }).messages.toReversed()) {
      if (message.author !== "system") continue;
      const card = message.parts.find((p): p is CardPart => p.type === "card" && p.card === "mac_access" && p.access?.kind === kind);
      if (card) return card.done ? undefined : { message, card };
    }
    return undefined;
  }

  /** What the Mac of `account` (the chat's asker, security #15) says now; undefined when no Mac can tell. */
  async state(kind: MacAccessKind, account = OWNER): Promise<MacPermissionState | undefined> {
    if (kind === "messages") return this.d.bridge.has("mac_messages_search", account) ? "on" : undefined;
    if (kind === "this-mac") return this.d.bridge.connectedFor(account) && !this.d.bridge.notAllowed(account) ? "on" : undefined;
    const r = await macPermissions(this.d.bridge, [kind], account);
    return r.permissions.find((p) => p.id === kind)?.state;
  }

  /** Check again (or the Mac after Allow): done once it's on; otherwise the card shows the state and keeps watching. */
  async check(messageId: string): Promise<Message> {
    const found = findCard(this.d.chats, messageId, "mac_access", { open: true });
    const kind = found.card.access!.kind;
    const state = await this.state(kind, this.d.chats.personOf(found.message.id));
    // A decline or skip can settle the request while the Mac is checking.
    if (state === "on") return this.done(found);
    const current = this.d.chats.getMessage(messageId);
    if (current.parts.some((p) => p.type === "card" && p.done)) return current;
    if (state && state !== found.card.access!.state) {
      found.card.access = { ...found.card.access!, state };
      this.d.chats.updateMessage(found.message);
    }
    if (kind !== "messages" && kind !== "this-mac") this.watch(messageId);
    return found.message;
  }

  /** From the iPhone: a notification on the Mac, where only it can be granted or done (a permission, Chrome, cookies). */
  async remind(messageId: string): Promise<Message> {
    const kind = this.d.chats.getMessage(messageId).parts.find((p) => p.type === "card" && p.card in REMIND);
    const found = findCard(this.d.chats, messageId, kind?.type === "card" ? kind.card : "mac_access", { open: true });
    const account = this.d.chats.personOf(found.message.id);
    // A Mac that hasn't let this assistant use it lists no tools, so it can't be reminded: it's done there, in Settings.
    if (!this.d.bridge.has(NOTIFY_TOOL, account)) throw RpcError.conflict("Your Mac isn't connected: open KrewBot on it.");
    const r = await this.d.bridge.call(
      NOTIFY_TOOL,
      { ...REMIND[found.card.card]!(found.card), chatId: found.message.chatId },
      false,
      undefined,
      account,
    );
    if (r.isError) throw RpcError.conflict(r.text);
    return found.message;
  }

  /** The user said Don't allow (cards.decline). */
  declined(messageId: string): void {
    this.stopWatching(messageId);
  }

  /**
   * The Mac was unlocked, or a Mac registered (the server just started, or the app is back after macOS's "Quit &
   * Reopen" for Screen Recording or Full Disk Access): each card still open is checked again and watched afresh,
   * so one allowed meanwhile carries on, once. Found in the store, since a restart forgets what was watched.
   */
  resume(): void {
    for (const { message, card } of this.d.chats.openCards("mac_access")) {
      const kind = card.access?.kind;
      if (!kind || kind === "messages" || kind === "this-mac" || Date.now() - message.createdAt > RESUME_WITHIN_MS) continue;
      void this.check(message.id).catch((err: unknown) => log.warn("checking a Mac permission again failed", { error: String(err) }));
    }
  }

  /** The user sent a message: after their 15th, Start at login is offered once (never again after either answer). */
  userMessageSent(chatId: string): void {
    if (kvGet(this.d.db, OFFERED)) return;
    const { n } = this.d.db.query("SELECT COUNT(*) AS n FROM messages WHERE author = 'user'").get() as { n: number };
    if (n < LOGIN_ITEM_AFTER) return;
    void (async () => {
      const state = await this.state("login-item");
      // No Mac app to ask: try again with the next message.
      if (state === undefined || kvGet(this.d.db, OFFERED)) return;
      kvSet(this.d.db, OFFERED, "1");
      if (state === "on") return;
      log.info("offering Start at login", { messages: n });
      this.post(chatId, "login-item", "Start KrewBot when you log in, so your assistant is always there, even after a restart.");
    })().catch((err: unknown) => log.warn("couldn't offer Start at login", { error: String(err) }));
  }

  private watch(id: string): void {
    this.stopWatching(id);
    const started = Date.now();
    let ticking = false;
    const timer = setInterval(() => {
      if (ticking) return;
      ticking = true;
      void (async () => {
        const message = this.d.chats.getMessage(id);
        const card = message.parts.find((p): p is CardPart => p.type === "card" && p.card === "mac_access");
        if (!card || card.done) return this.stopWatching(id);
        if ((await this.state(card.access!.kind, this.d.chats.personOf(message.id))) === "on") {
          const now = this.d.chats.getMessage(id);
          const current = now.parts.find((p): p is CardPart => p.type === "card");
          if (current && !current.done) this.done({ message: now, card: current });
          return;
        }
        // The user walked away: the card stays; Check again starts watching again.
        if (Date.now() - started > (this.d.watchMs ?? 10 * 60_000)) this.stopWatching(id);
      })()
        .catch((err: unknown) => log.warn("checking a Mac permission failed", { error: String(err) }))
        .finally(() => (ticking = false));
    }, this.d.pollMs ?? 2000);
    this.watching.set(id, () => clearInterval(timer));
  }

  private done(found: { message: Message; card: CardPart }): Message {
    // The Mac's check after Allow and the watch can both see it on: the first one resumes the agent.
    const now = this.d.chats.getMessage(found.message.id);
    if (now.parts.some((p) => p.type === "card" && p.card === "mac_access" && p.done)) return now;
    this.stopWatching(found.message.id);
    const kind = found.card.access!.kind;
    const message = completeCard(this.d.chats, found, (c) => void (c.access = { ...c.access!, state: "on" }));
    log.info("a Mac permission was granted", { kind });
    this.d.counted?.("granted", kind);
    if (!optionalCard(found.card))
      this.d.tellAgent(
        message.chatId,
        `The user allowed ${ACCESS[kind].what}. Carry on with their request.`,
        this.d.chats.personOf(message.id),
        message.id,
      );
    return message;
  }

  private stopWatching(id: string): void {
    this.watching.get(id)?.();
    this.watching.delete(id);
  }

  /** On shutdown. */
  close(): void {
    for (const id of [...this.watching.keys()]) this.stopWatching(id);
  }
}
