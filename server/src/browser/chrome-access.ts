// The user's own Chrome as the assistant's browser (design §14): getting it set up, and the cards when it
// can't be used. Decisions of 2026-11-14: everything Chrome needs is asked together, in one card, the first
// time a task needs a browser (never before); the task waits, with no search meanwhile; "Open Mac Settings"
// walks through what's missing and the task carries on by itself once it's all there; "Don't approve"
// switches to KrewBot's own browser. Once set up, every browser task runs in the user's Chrome.
import type { ChatStore } from "../chats/chat-store.ts";
import { actOnCard, completeCard, findCard, type CardPart } from "../chats/cards.ts";
import type { EventHub } from "../core/events.ts";
import { logger } from "../core/log.ts";
import type { Message } from "../protocol/models.ts";
import type { SettingsFile } from "../settings/settings-file.ts";
import type { ChromeAccessError } from "./user-chrome.ts";
import { systemBin } from "../core/system-bin.ts";

const log = logger("browser");

/** What the user's Chrome can need: its remote debugging switch, and Accessibility to click its Allow prompt. */
export type SetupItem = "debugging" | "accessibility";
const ORDER: SetupItem[] = ["debugging", "accessibility"];

const TITLES: Record<ChromeAccessError["problem"] | "setup", string> = {
  setup: "Use your Chrome",
  "not-installed": "Google Chrome isn't installed",
  "blocked-by-macos": "Let KrewBot reach Chrome",
  "debugging-off": "Turn on Chrome access",
  "not-allowed": "Chrome didn't allow KrewBot",
  "profile-closed": "Your Chrome profile isn't open",
};

/** Shows the card (and an alert) in this chat; returns what to tell the agent. */
export function askForChromeAccess(d: { chats: ChatStore; events: EventHub }, chatId: string, err: ChromeAccessError): string {
  const m = d.chats.addMessage(chatId, "system", [{ type: "card", card: "browser_access", chrome: { problem: err.problem } }]);
  d.events.publish({ type: "alert", chatId, messageId: m.id, title: TITLES[err.problem], body: err.message });
  return `Stopped: ${err.message} The user has been shown how to fix it. Don't retry; you'll be told when to open the browser again.`;
}

/** Opens Chrome's remote-debugging page for the user (Chrome asks once whether KrewBot may control it). */
export async function openChromeInspect(): Promise<void> {
  const p = Bun.spawn(
    [
      systemBin("osascript"),
      "-e",
      'tell application "Google Chrome" to activate',
      "-e",
      'tell application "Google Chrome" to open location "chrome://inspect/#remote-debugging"',
    ],
    { stdout: "ignore", stderr: "pipe" },
  );
  if ((await p.exited) !== 0) {
    const error = (await new Response(p.stderr).text()).trim().slice(0, 200);
    log.warn("couldn't open chrome://inspect", { error });
    throw new Error("Couldn't open Chrome's settings page. Open Chrome and go to chrome://inspect/#remote-debugging.");
  }
}

/** Opens System Settings at a Privacy & Security pane. */
async function openPrivacyPane(pane: "Privacy_AllFiles" | "Privacy_Accessibility", what: string): Promise<void> {
  const p = Bun.spawn([systemBin("open"), `x-apple.systempreferences:com.apple.preference.security?${pane}`], {
    stdout: "ignore",
    stderr: "pipe",
  });
  if ((await p.exited) !== 0) {
    log.warn("couldn't open System Settings", { pane, error: (await new Response(p.stderr).text()).trim().slice(0, 200) });
    throw new Error(`Couldn't open System Settings. Open it, go to Privacy & Security → ${what} and turn on KrewBot.`);
  }
}

export const openFullDiskAccess = () => openPrivacyPane("Privacy_AllFiles", "Full Disk Access");
export const openAccessibilitySettings = () => openPrivacyPane("Privacy_Accessibility", "Accessibility");

export interface ChromeSetupDeps {
  chats: ChatStore;
  events: EventHub;
  settings: SettingsFile;
  tellAgent: (chatId: string, text: string, asker?: string, messageId?: string) => void;
  /** Whether the assistant's browser is the user's own Chrome (the only one that needs setting up). */
  usesUserChrome: () => boolean;
  /** Chrome is running with its remote debugging switch on. */
  debuggingOn: () => Promise<boolean>;
  /** KrewBot may click Chrome's "Allow remote debugging?" itself (macOS Accessibility). */
  accessibilityOn: () => Promise<boolean>;
  openInspect?: () => Promise<void>;
  /** Asks macOS for Accessibility (the Mac app adds KrewBot to the list) and opens its settings. */
  openAccessibility?: () => Promise<void>;
  /** How often to look while the user is in the settings, and for how long. */
  pollMs?: number;
  watchMs?: number;
}

/** Why each item is needed, as the agent is told (the card says the same in the user's words). */
const WHY: Record<SetupItem, string> = {
  debugging: "Chrome's remote debugging switch (Chrome lets no app use it until it's on)",
  accessibility: 'Accessibility for KrewBot (so it can click Chrome\'s "Allow remote debugging?" itself)',
};

export class ChromeSetup {
  /** Cards whose guided sequence is running: card message id → stop. */
  private watching = new Map<string, () => void>();

  constructor(private readonly d: ChromeSetupDeps) {}

  /** What the user's Chrome still needs, in the order the user is walked through it; [] when ready or not used. */
  async missing(): Promise<SetupItem[]> {
    if (!this.d.usesUserChrome()) return [];
    const [debugging, accessibility] = await Promise.all([
      this.d.debuggingOn().catch(() => false),
      this.d.accessibilityOn().catch(() => false),
    ]);
    return ORDER.filter((i) => (i === "debugging" ? !debugging : !accessibility));
  }

  /**
   * Before a browser opens: when the user's Chrome isn't set up, one card asks for everything missing and
   * the agent is told to wait. Returns what to tell the agent, or undefined when the browser can open.
   */
  async check(chatId: string): Promise<string | undefined> {
    const missing = await this.missing();
    if (!missing.length) return undefined;
    if (!this.openCard(chatId)) {
      const m = this.d.chats.addMessage(chatId, "system", [
        { type: "card", card: "browser_access", chrome: { problem: "setup", missing } },
      ]);
      this.d.events.publish({
        type: "alert",
        chatId,
        messageId: m.id,
        title: TITLES.setup,
        body: "Your assistant needs a browser for this. Let it use your Chrome: open the card to set it up.",
      });
    }
    return (
      `Stopped: this needs a browser, and the user's Chrome isn't set up for you yet. Missing: ${missing.map((i) => WHY[i]).join("; ")}. ` +
      "A card asks the user for all of it. Don't use web search, web fetch or any other tool for this request in the meantime, " +
      "and don't answer it another way: say in one short line that you'll carry on once Chrome is set up, then stop. You'll be told when to open the browser."
    );
  }

  /** The chat's open setup card, if there is one. */
  private openCard(chatId: string): { message: Message; card: CardPart } | undefined {
    for (const message of this.d.chats.listMessages(chatId, { limit: 50 }).messages.toReversed()) {
      if (message.author !== "system") continue;
      const card = message.parts.find(
        (p): p is CardPart => p.type === "card" && p.card === "browser_access" && p.chrome?.problem === "setup",
      );
      if (card) return card.done ? undefined : { message, card };
    }
    return undefined;
  }

  /** The user sent another message: the open setup card goes away (the agent asks again if it still needs a browser). */
  dismiss(chatId: string): void {
    const open = this.openCard(chatId);
    if (!open) return;
    this.stopWatching(open.message.id);
    completeCard(this.d.chats, open, (c) => void (c.chrome!.outcome = "dismissed"));
  }

  /** The card's buttons. */
  async act(p: { messageId: string; action: "open-settings" | "retry" | "use-own" }): Promise<Message> {
    const found = findCard(this.d.chats, p.messageId, "browser_access", { open: true });
    const setup = found.card.chrome?.problem === "setup";
    return actOnCard(found, async () => {
      if (p.action === "open-settings") {
        if (!setup) {
          // The card stays: the user flips the switch, then presses Try again.
          if (found.card.chrome?.problem === "blocked-by-macos") await openFullDiskAccess();
          else await (this.d.openInspect ?? openChromeInspect)();
          return found.message;
        }
        return this.guide(found);
      }
      if (setup && p.action === "retry") {
        // "Check again": done if it's all there now; otherwise the card shows what's still missing and stays.
        const missing = await this.missing();
        if (!missing.length) return this.ready(found);
        this.update(found, missing);
        return found.message;
      }
      this.stopWatching(found.message.id);
      if (p.action === "use-own") {
        // Don't approve: KrewBot's own browser from now on, started fresh (importing a Chrome profile would
        // need the access the user just declined, so it isn't asked).
        this.d.settings.update((s) => {
          s.browser = { ...s.browser, engine: "chrome", profile: s.browser?.profile ?? "fresh" };
        });
      }
      const message = completeCard(this.d.chats, found, (c) => void (c.chrome!.outcome = p.action as "retry" | "use-own"));
      this.d.tellAgent(
        message.chatId,
        p.action === "retry"
          ? "The user fixed Chrome access. Open the browser again and carry on."
          : "The user chose not to let you use their Chrome: use KrewBot's own browser (no logins; a site that needs one gets a login card). Open the browser again and carry on.",
        this.d.chats.personOf(message.id),
        message.id,
      );
      return message;
    });
  }

  /**
   * "Open Mac Settings": opens the first missing item, then watches. As each is granted the card updates
   * and the next one opens; once nothing is missing, the card is done and the agent carries on.
   */
  private async guide(found: { message: Message; card: CardPart }): Promise<Message> {
    const id = found.message.id;
    const missing = await this.missing();
    if (!missing.length) return this.ready(found);
    this.update(found, missing);
    await this.open(missing[0]!);
    if (this.watching.has(id)) return found.message;
    let opened = missing[0]!;
    const started = Date.now();
    let ticking = false;
    const timer = setInterval(() => {
      if (ticking) return;
      ticking = true;
      void (async () => {
        const now = await this.missing();
        // Read after the check: the card may have closed meanwhile (a new message), and must stay closed.
        const message = this.d.chats.getMessage(id);
        const current = message.parts.find((p): p is CardPart => p.type === "card");
        if (!current || current.done) return this.stopWatching(id);
        const card = { message, card: current };
        if (!now.length) return void this.ready(card);
        if (now.join() !== (current.chrome?.missing ?? []).join()) this.update(card, now);
        // The one it was showing is granted: show the next.
        if (!now.includes(opened)) {
          opened = now[0]!;
          await this.open(opened).catch((err: unknown) => log.warn("couldn't open the next setting", { error: String(err) }));
        }
        // The user walked away: the card stays, showing what's left; its button starts again.
        if (Date.now() - started > (this.d.watchMs ?? 10 * 60_000)) this.stopWatching(id);
      })()
        .catch((err: unknown) => log.warn("checking Chrome's setup failed", { error: String(err) }))
        .finally(() => (ticking = false));
    }, this.d.pollMs ?? 1000);
    this.watching.set(id, () => clearInterval(timer));
    return found.message;
  }

  private async open(item: SetupItem): Promise<void> {
    if (item === "debugging") await (this.d.openInspect ?? openChromeInspect)();
    else await (this.d.openAccessibility ?? openAccessibilitySettings)();
  }

  private update(found: { message: Message; card: CardPart }, missing: SetupItem[]): void {
    found.card.chrome = { ...found.card.chrome!, missing };
    this.d.chats.updateMessage(found.message);
  }

  private ready(found: { message: Message; card: CardPart }): Message {
    this.stopWatching(found.message.id);
    const message = completeCard(this.d.chats, found, (c) => {
      c.chrome = { ...c.chrome!, missing: [], outcome: "ready" };
    });
    log.info("the user's Chrome is set up", { chatId: message.chatId });
    this.d.tellAgent(
      message.chatId,
      "The user set up their Chrome for you. Open the browser now and carry on with their request.",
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
