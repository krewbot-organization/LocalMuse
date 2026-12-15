import { cpSync, existsSync, readFileSync, renameSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import type { ChatStore } from "../chats/chat-store.ts";
import { actOnCard, completeCard, findCard } from "../chats/cards.ts";
import { RpcError } from "../core/errors.ts";
import { logger } from "../core/log.ts";
import type { ChromeProfile, Message } from "../protocol/models.ts";
import type { SettingsFile } from "../settings/settings-file.ts";
import type { BrowserEngine, Browsers } from "./browsers.ts";

const log = logger("browser");

/** Where Chrome keeps its profiles on a Mac. */
export const CHROME_DATA = join(homedir(), "Library", "Application Support", "Google", "Chrome");

/** The user's Chrome profiles on this machine: the last used first, then by recent activity. None without Chrome. */
export function chromeProfiles(root = CHROME_DATA): ChromeProfile[] {
  let state: {
    profile?: { last_used?: string; info_cache?: Record<string, { name?: string; user_name?: string; active_time?: number }> };
  };
  try {
    state = JSON.parse(readFileSync(join(root, "Local State"), "utf8"));
  } catch {
    return [];
  }
  return (
    Object.entries(state.profile?.info_cache ?? {})
      .filter(([dir]) => existsSync(join(root, dir, "Preferences")))
      // The one Chrome opens with first, then the most recently active.
      .sort(([da, a], [db, b]) => {
        const last = state.profile?.last_used;
        if (da === last || db === last) return da === last ? -1 : 1;
        return (b.active_time ?? 0) - (a.active_time ?? 0);
      })
      .map(([dir, i]) => ({ dir, name: i.name || dir, ...(i.user_name ? { email: i.user_name } : {}) }))
  );
}

/** The profiles open in Chrome right now (Chrome keeps the list in Local State). */
export function openChromeProfiles(root = CHROME_DATA): ChromeProfile[] {
  let open: string[] = [];
  try {
    open = JSON.parse(readFileSync(join(root, "Local State"), "utf8")).profile?.last_active_profiles ?? [];
  } catch {
    return [];
  }
  return chromeProfiles(root).filter((p) => open.includes(p.dir));
}

/**
 * Not copied: caches (rebuilt on their own, and most of a profile's size), and the open tabs, which
 * Chrome would otherwise reopen in the assistant's browser.
 */
const SKIP = new Set([
  "Cache",
  "Code Cache",
  "GPUCache",
  "DawnGraphiteCache",
  "DawnWebGPUCache",
  "Sessions",
  "Current Session",
  "Current Tabs",
  "Last Session",
  "Last Tabs",
  join("Service Worker", "CacheStorage"),
  join("Service Worker", "ScriptCache"),
]);

/**
 * Makes `profileDir` (the assistant's browser data) a copy of one of the user's Chrome profiles: its
 * cookies and logins, history, extensions and settings. Chrome on the same Mac reads the copied cookies
 * with the same Keychain key. Whatever the assistant's browser had before is replaced.
 */
export function copyChromeProfile(root: string, dir: string, profileDir: string): void {
  const from = join(root, dir);
  const next = `${profileDir}.importing`;
  rmSync(next, { recursive: true, force: true });
  cpSync(from, join(next, "Default"), {
    recursive: true,
    // Sockets and other special files in a live profile can't be copied.
    filter: (src) => {
      const rel = relative(from, src);
      return !SKIP.has(rel) && !rel.split(sep).includes("LOCK");
    },
  });
  rmSync(profileDir, { recursive: true, force: true });
  renameSync(next, profileDir);
}

export interface ProfileChoiceDeps {
  chats: ChatStore;
  browsers: Browsers;
  settings: SettingsFile;
  /** The assistant's browser data (Browsers' profileDir). */
  profileDir: string;
  engine: () => BrowserEngine;
  tellAgent: (chatId: string, text: string, asker?: string, messageId?: string) => void;
  /** Chrome's data on this machine; tests pass their own. */
  chromeData?: string;
}

/**
 * Before the assistant's first browser (design §14): import one of the user's Chrome profiles, so it
 * starts out logged in and with a real browsing history, or start fresh. Asked once, in a card; only
 * with the Chrome engine on a machine that has Chrome profiles.
 */
export class ProfileChoice {
  /** The open card per chat, so the agent asking twice shows one card. */
  private asked = new Map<string, string>();

  constructor(private readonly d: ProfileChoiceDeps) {}

  private get root() {
    return this.d.chromeData ?? CHROME_DATA;
  }

  /**
   * Whether the user still has to choose: with KrewBot's own Chrome, import a profile or start fresh;
   * with their own Chrome, never (browser-harness style: the profile Chrome is showing).
   */
  pending(): boolean {
    const b = this.d.settings.value.browser;
    // The user's own Chrome with several profiles: which ones KrewBot may use, each site opening in the
    // ticked one signed in to it (decisions of 2026-11-15: its own question, since it reads their cookie lists).
    if (this.d.engine() === "your-chrome") return b?.autoProfile === undefined && chromeProfiles(this.root).length > 1;
    // KrewBot's own Chrome starts fresh and is signed in site by site (site-logins.ts): nothing to ask here.
    return false;
  }

  /** Shows the card in this chat (once) and returns what to tell the agent. */
  ask(chatId: string): string {
    const open = this.asked.get(chatId);
    const shown = open && this.d.chats.getMessage(open).parts.some((p) => p.type === "card" && p.card === "browser_profile" && !p.done);
    const use = this.d.engine() === "your-chrome";
    if (!shown) {
      const profiles = chromeProfiles(this.root);
      const m = this.d.chats.addMessage(chatId, "system", [
        { type: "card", card: "browser_profile", profile: { profiles, ...(use ? { use: true, pick: true } : {}) } },
      ]);
      this.asked.set(chatId, m.id);
    }
    return use
      ? "Before the first browser, the user is choosing which of their Chrome profiles you may use (each site then opens in the one signed in to it). Stop here; you'll be told when to open the browser."
      : "Before the first browser, the user is choosing whether to import one of their Chrome profiles (logins, history) or start fresh. Stop here; you'll be told when to open the browser.";
  }

  /** With the user's own Chrome: work in this open profile from now on. */
  private use(found: ReturnType<typeof findCard>, dir: string | undefined): Promise<Message> {
    return actOnCard(found, async () => {
      const profile = chromeProfiles(this.root).find((x) => x.dir === dir);
      if (!profile) throw RpcError.conflict("Choose one of your Chrome profiles");
      this.d.settings.update((s) => {
        s.browser = { ...s.browser, engine: s.browser?.engine ?? this.d.engine(), chromeProfile: profile.dir };
      });
      const message = completeCard(this.d.chats, found, (c) => void (c.profile!.chosen = profile.name));
      this.asked.delete(message.chatId);
      this.d.tellAgent(
        message.chatId,
        `The user chose their Chrome profile "${profile.name}". Open the browser now and carry on.`,
        this.d.chats.personOf(message.id),
        message.id,
      );
      return message;
    });
  }

  /** With the user's own Chrome: the profiles KrewBot may use; none declines (one profile, nothing read). */
  private pick(found: ReturnType<typeof findCard>, dirs: string[]): Promise<Message> {
    return actOnCard(found, async () => {
      const all = chromeProfiles(this.root);
      const ticked = all.filter((x) => dirs.includes(x.dir));
      if (ticked.length !== new Set(dirs).size) throw RpcError.conflict("Tick only your Chrome profiles");
      this.d.settings.update((s) => {
        const { profiles: _old, ...rest } = s.browser ?? { engine: this.d.engine() };
        s.browser = {
          ...rest,
          engine: s.browser?.engine ?? this.d.engine(),
          autoProfile: ticked.length > 0,
          ...(ticked.length ? { profiles: ticked.map((x) => x.dir) } : {}),
        };
      });
      const names = ticked.map((x) => x.name);
      const message = completeCard(this.d.chats, found, (c) => void (c.profile!.chosen = names.length ? names.join(", ") : "none"));
      this.asked.delete(message.chatId);
      log.info("the user chose which Chrome profiles to use", { count: ticked.length });
      this.d.tellAgent(
        message.chatId,
        ticked.length
          ? `The user lets you use their Chrome profiles ${names.map((n) => `"${n}"`).join(", ")}: each site opens in the one signed in to it. Open the browser now and carry on.`
          : "The user prefers you work in one Chrome profile (the one Chrome is in; they can name another). Open the browser now and carry on.",
        this.d.chats.personOf(message.id),
        message.id,
      );
      return message;
    });
  }

  /** The user's answer on the card: a Chrome profile's folder, or none to start fresh; a pick card: the ticked ones. */
  async choose(p: { messageId: string; profile?: string; profiles?: string[] }): Promise<Message> {
    const found = findCard(this.d.chats, p.messageId, "browser_profile", { open: true });
    if (found.card.profile?.pick) return this.pick(found, p.profiles ?? []);
    if (found.card.profile?.use) return this.use(found, p.profile);
    return actOnCard(found, async () => {
      let chosen = "fresh";
      if (p.profile !== undefined) {
        const profile = chromeProfiles(this.root).find((x) => x.dir === p.profile);
        if (!profile) throw RpcError.conflict("That Chrome profile isn't there anymore");
        await this.d.browsers
          .withEngineStopped(() => copyChromeProfile(this.root, profile.dir, this.d.profileDir))
          .catch((err: unknown) => {
            throw RpcError.conflict(`Couldn't import it: ${err instanceof Error ? err.message : String(err)}`);
          });
        chosen = profile.name;
        log.info("imported a Chrome profile", { dir: profile.dir });
      }
      this.d.settings.update((s) => {
        s.browser = {
          ...s.browser,
          engine: s.browser?.engine ?? this.d.engine(),
          profile: p.profile === undefined ? "fresh" : "imported",
          ...(p.profile === undefined ? {} : { importedFrom: chosen }),
        };
      });
      const message = completeCard(this.d.chats, found, (c) => void (c.profile!.chosen = chosen));
      this.asked.delete(message.chatId);
      this.d.tellAgent(
        message.chatId,
        p.profile === undefined
          ? "The user chose to start the browser fresh. Open it now and carry on."
          : `The user imported their Chrome profile "${chosen}": the browser has their logins and history. Open it now and carry on.`,
        this.d.chats.personOf(message.id),
        message.id,
      );
      return message;
    });
  }
}
