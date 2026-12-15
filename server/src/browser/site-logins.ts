// KrewBot's own browser, signed in where the user is (design §14, decisions of 2026-11-20 and 2026-11-22).
// Before a site opens, KrewBot looks for the user's browser profiles signed in to it (cookie names only,
// never values) and asks once per site: one profile signed in, a card proposes it; two or more, the user
// picks. The answer is Allow (this time) or Always allow (this site from this profile, re-imported when the
// site signs out). Where no profile is signed in, a bot-protected site's anonymous cookies are borrowed from
// the profiles the user allowed once, for every site (browser.borrowFrom), with a line in the chat.
import { constants, Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { actOnCard, completeCard, findCard } from "../chats/cards.ts";
import type { ChatStore } from "../chats/chat-store.ts";
import { logger } from "../core/log.ts";
import type { MacAccess } from "../mac/mac-access.ts";
import type { MacBridge } from "../mac/mac-bridge.ts";
import type { Cookie, CookieBrowser, Message, SiteLoginProfile } from "../protocol/models.ts";
import { RpcError } from "../core/errors.ts";
import type { SettingsFile } from "../settings/settings-file.ts";
import type { Browsers } from "./browsers.ts";
import { chromeProfiles } from "./profile-import.ts";
import { isRegistrable, LOGIN_COOKIES, siteOf } from "./profile-pick.ts";

const log = logger("browser");
/** The key of the card that asks which profiles may be borrowed from (one per chat, whatever the site). */
const BORROW = "\u0000borrow";

/**
 * Bot-check vendors' cookies (PerimeterX, DataDome, Cloudflare, Akamai, Imperva, Kasada, AWS WAF): the site's
 * trust in the user's browser. A brand-new browser has none, and these sites challenge every browser that has
 * none, the user's own Chrome in Incognito too (measured on 2026-11-22). KrewBot's browser runs on the same Mac,
 * Chrome and network, so the trust holds there once it comes over.
 */
/**
 * The cookies a bot check leaves once a browser passed it (HUMAN's token, DataDome's, Cloudflare's clearance,
 * Akamai's, Imperva's, Kasada's, AWS WAF's), not the ones every visit gets: where a profile has one, KrewBot's
 * browser borrows the site's cookies before opening it.
 */
export const PASSED_CHECK = /^(_px3|_pxhd|pxcts|datadome|cf_clearance|_abck|reese84|x-kpsdk-ct|KP_UIDz\w*|aws-waf-token)$/i;

export const BOT_COOKIE =
  /^(_px\w*|pxcts|datadome|cf_clearance|__cf_bm|_cfuvid|cf_chl_\w+|__cflb|_abck|bm_\w+|ak_bmsc|reese84|incap_ses_\w+|visid_incap_\w+|nlbi_\w+|x-kpsdk-\w+|KP_UIDz\w*|aws-waf-token|x-amzn-captcha-\w+)$/i;

/** A cookie's name and how long it lives, as a profile's cookie list has it (no value). */
export interface CookieName {
  name: string;
  /** Chrome's times: microseconds since 1601. */
  last: number;
  expires: number;
  persistent: boolean;
  httpOnly: boolean;
}

/** One browser profile with the site's cookie names, from the Mac app (mac_cookie_profiles) or read here. */
export interface ProfileCookies extends SiteLoginProfile {
  cookies: CookieName[];
}

const SESSION_NAME = /sess|auth|login|token|^sid$|user/i;
const WEEK_US = 7 * 24 * 3600 * 1e6;
const chromeNow = (ms = Date.now()) => (ms + 11_644_473_600_000) * 1000;

/**
 * Whether these cookies mean signed in: a known site's login cookie; elsewhere a long-lived HttpOnly cookie
 * named like a session (tracking cookies named "user…" or "…history" aren't HttpOnly, measured on 2026-11-20).
 */
export function signedIn(
  site: string,
  cookies: Pick<CookieName, "name" | "expires" | "persistent" | "httpOnly">[],
  now = chromeNow(),
): boolean {
  const live = cookies.filter((c) => !c.persistent || c.expires > now);
  const known = LOGIN_COOKIES[site];
  if (known) return live.some((c) => known.includes(c.name));
  return live.some((c) => SESSION_NAME.test(c.name) && c.httpOnly && c.persistent && c.expires - now > WEEK_US);
}

/** The Chromium browsers whose profiles are looked in, by their data folder under Application Support. */
const CHROMIUM: { browser: SiteLoginProfile["browser"]; dir: string }[] = [
  { browser: "chrome", dir: "Google/Chrome" },
  { browser: "brave", dir: "BraveSoftware/Brave-Browser" },
  { browser: "edge", dir: "Microsoft Edge" },
  { browser: "arc", dir: "Arc/User Data" },
];

/**
 * The site's cookie names in every profile of every Chromium browser on this machine, read here (the server
 * reads them itself when macOS lets it; the Mac app does otherwise). Names, times and flags only.
 */
export function localProfileCookies(site: string, home = homedir()): ProfileCookies[] {
  const out: ProfileCookies[] = [];
  for (const b of CHROMIUM) {
    const root = join(home, "Library", "Application Support", b.dir);
    for (const p of chromeProfiles(root)) {
      const file = [join(root, p.dir, "Cookies"), join(root, p.dir, "Network", "Cookies")].find((f) => existsSync(f));
      if (!file) continue;
      let db: Database | undefined;
      try {
        db = new Database(`file:${file}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
        const rows = db
          .query<{ name: string; last: number; expires: number; persistent: number; httpOnly: number }, [string, string, string]>(
            "SELECT name, last_access_utc AS last, expires_utc AS expires, has_expires AS persistent, is_httponly AS httpOnly FROM cookies WHERE host_key IN (?1, ?2) OR host_key LIKE ?3",
          )
          .all(site, `.${site}`, `%.${site}`);
        if (rows.length)
          out.push({
            browser: b.browser,
            ...p,
            cookies: rows.map((r) => ({ ...r, persistent: !!r.persistent, httpOnly: !!r.httpOnly })),
          });
      } catch (err) {
        log.warn("couldn't read a profile's cookie list", { browser: b.browser, profile: p.dir, error: String(err).slice(0, 200) });
      } finally {
        db?.close();
      }
    }
  }
  return out;
}

/** Every profile of every Chromium browser on this machine (names only), for the card about borrowing. */
export function allLocalProfiles(home = homedir()): SiteLoginProfile[] {
  return CHROMIUM.flatMap((b) =>
    chromeProfiles(join(home, "Library", "Application Support", b.dir)).map((p) => ({ browser: b.browser, ...p })),
  );
}

/** The profiles signed in to the site, the most recently used first. */
export function signedInProfiles(site: string, all: ProfileCookies[], now = chromeNow()): SiteLoginProfile[] {
  return all
    .filter((p) => signedIn(site, p.cookies, now))
    .map((p) => ({ p, last: Math.max(...p.cookies.map((c) => c.last)) }))
    .sort((a, b) => b.last - a.last)
    .map(({ p: { cookies: _c, ...profile } }) => profile);
}

export interface SiteLoginsDeps {
  chats: ChatStore;
  settings: SettingsFile;
  browsers: Browsers;
  mac: MacBridge;
  macAccess: Pick<MacAccess, "offerProfileAccess">;
  /** KrewBot's own browser on this Mac (not the user's own Chrome, not a server's browser). */
  active: () => boolean;
  tellAgent: (chatId: string, text: string, asker?: string, questionId?: string) => void;
  /** The site's cookie names in the user's browser profiles, when the Mac app can't say (tests; a Mac that lets the server read them). */
  readLocal?: (site: string) => ProfileCookies[];
  /** When KrewBot last borrowed each site's cookies (ms), kept across restarts. */
  carried?: { get(site: string): number | undefined; set(site: string, at: number): void };
  /** Sites that showed KrewBot's browser a captcha: their cookies are borrowed before they open, too. Kept. */
  challenged?: { has(site: string): boolean; add(site: string): void };
  /** All the user's browser profiles, for the card that asks which ones may be borrowed from. */
  allProfiles?: () => SiteLoginProfile[];
  now?: () => number;
}

export class SiteLogins {
  /** The open card per chat and site ("" for the question about looking), so asking twice shows one card. */
  private asked = new Map<string, string>();
  /** Sites the user said "not now" to, per chat: not asked again in that chat. */
  private declined = new Set<string>();
  /** The last cookie lists read per site (names only), for borrowing its cookies when no profile is signed in. */
  private lastListed = new Map<string, ProfileCookies[]>();
  /** Chats already told where a site's cookies came from (once per site per chat). */
  private told = new Set<string>();

  constructor(private readonly d: SiteLoginsDeps) {}

  /**
   * Before the agent opens a URL: nothing to do (undefined: open it), or what to tell the agent while a card
   * asks the user. Best effort: anything that fails opens the page without logins.
   */
  async before(chatId: string, url: string): Promise<string | undefined> {
    if (!this.d.active()) return undefined;
    const site = siteOf(url);
    if (!site || this.declined.has(`${chatId} ${site}`)) return undefined;
    const waiting = this.openCard(chatId, site) ?? this.openCard(chatId, "") ?? this.openCard(chatId, BORROW);
    if (waiting) return waiting.text;
    try {
      // Already signed in in KrewBot's browser: its own session goes on (it keeps its own state).
      if (signedIn(site, await this.d.browsers.cookieNames(site), chromeNow(this.now()))) return undefined;
      const b = this.d.settings.value.browser;
      const always = b?.siteLogins?.[site];
      if (always) {
        const n = await this.importFrom(site, always);
        log.info("signed in from the user's browser (always allowed)", { site, browser: always.browser, cookies: n });
        return undefined;
      }
      if (b?.discovery === false) return undefined;
      if (b?.discovery !== true) return this.ask(chatId, "", { site });
      const profiles = await this.discover(chatId, site);
      if (!profiles) return undefined;
      if (!profiles.length) return (await this.borrow(chatId, site)).wait;
      return this.ask(chatId, site, { site, profiles });
    } catch (err) {
      log.warn("couldn't bring a site's login over", { site, error: String(err).slice(0, 300) });
      return undefined;
    }
  }

  /** The profiles signed in to the site: from the Mac app, else read here. */
  private async discover(chatId: string, site: string): Promise<SiteLoginProfile[] | undefined> {
    let all: ProfileCookies[] | undefined;
    const onMac = this.d.mac.has("mac_cookie_profiles");
    if (onMac) {
      const r = await this.d.mac.call("mac_cookie_profiles", { site });
      if (r.needs === "full-disk-access") {
        this.d.macAccess.offerProfileAccess(chatId);
        return undefined;
      }
      if (r.isError) log.info("the Mac couldn't list its browser profiles", { why: r.text.slice(0, 200) });
      else all = JSON.parse(r.text) as ProfileCookies[];
    }
    const fromMac = all;
    // The Mac app found none (it may not be allowed to read the browsers' folders): look here too, if this can.
    if (!all?.length) all = this.d.readLocal?.(site) ?? [];
    this.lastListed.set(site, all);
    const found = signedInProfiles(site, all, chromeNow(this.now()));
    log.info("profiles signed in to a site", { site, count: found.length, listed: all.length, fromMac: fromMac?.length ?? "n/a" });
    if (!onMac || fromMac || all.length) return found;
    const key = `unavailable ${chatId} ${site}`;
    if (!this.told.has(key) && this.d.chats.exists(chatId)) {
      this.told.add(key);
      this.d.chats.addMessage(this.d.chats.parentOf(chatId) ?? chatId, "system", [
        {
          type: "text",
          text: `I couldn’t check your Mac’s browser profiles for ${site}. I’ll continue without importing a sign-in. If the site requires one, you can sign in directly in KrewBot.`,
        },
      ]);
    }
    return undefined;
  }

  /**
   * A captcha in KrewBot's browser (decisions of 2026-11-22): the site's cookies are borrowed from an allowed
   * profile and it's remembered, so they're borrowed before it opens next time. "borrowed": reload the page;
   * a string: a card asks the user (the agent is told to wait); undefined: nothing to borrow, the user solves it.
   */
  async afterChallenge(chatId: string, url: string): Promise<"borrowed" | string | undefined> {
    if (!this.d.active() || this.d.settings.value.browser?.discovery !== true) return undefined;
    const site = siteOf(url);
    if (!site) return undefined;
    try {
      // KrewBot's browser is signed in there: its session isn't replaced by an anonymous one.
      if (signedIn(site, await this.d.browsers.cookieNames(site), chromeNow(this.now()))) return undefined;
      this.d.challenged?.add(site);
      const profiles = await this.discover(chatId, site);
      if (!profiles || profiles.length) return undefined;
      const r = await this.borrow(chatId, site);
      if (r.wait) this.d.tellAgent(chatId, r.wait);
      return r.wait ?? (r.imported ? "borrowed" : undefined);
    } catch (err) {
      log.warn("couldn't borrow a site's cookies after a bot check", { site, error: String(err).slice(0, 300) });
      return undefined;
    }
  }

  /**
   * No profile signed in to the site: its cookies are borrowed from the allowed profile that used it last,
   * where one passed its bot check (or the site challenged KrewBot's browser before). The first time, one card
   * asks which profiles may be borrowed from, for every site. Only the bot-check vendors' cookies (security audit
   * 2026-12-03, #20): all of a site's would bring a login the heuristic missed (a short session, a cookie named
   * otherwise) with no card, and logins come over only through the login card. Again only once the user
   * has used the site since: a bot check's token is good for one visit (HUMAN's is), after which KrewBot's
   * browser keeps its own, and the spent copy would spoil it.
   */
  private async borrow(chatId: string, site: string): Promise<{ wait?: string; imported?: number }> {
    const now = chromeNow(this.now());
    const live = (c: CookieName) => !c.persistent || c.expires > now;
    const lastUsed = (p: ProfileCookies) => Math.max(0, ...p.cookies.map((c) => c.last));
    const known = this.d.challenged?.has(site) ?? false;
    const candidates = (this.lastListed.get(site) ?? [])
      .filter((p) => !signedIn(site, p.cookies, now))
      .filter((p) => p.cookies.some((c) => live(c) && (known || PASSED_CHECK.test(c.name))))
      .sort((a, b) => lastUsed(b) - lastUsed(a));
    if (!candidates.length) return {};
    const allowed = this.d.settings.value.browser?.borrowFrom;
    if (!allowed) {
      const all = this.d.allProfiles?.() ?? [];
      const strip = ({ cookies: _c, ...p }: ProfileCookies): SiteLoginProfile => p;
      const profiles = [
        ...candidates.map(strip),
        ...all.filter((p) => !candidates.some((c) => c.browser === p.browser && c.dir === p.dir)),
      ];
      return { wait: this.ask(chatId, BORROW, { site, borrow: true, profiles: profiles.slice(0, 50) }) };
    }
    const best = candidates.find((p) => allowed.some((a) => a.browser === p.browser && a.profile === p.dir));
    if (!best) return {};
    const before = this.d.carried?.get(site);
    if (before !== undefined && lastUsed(best) <= chromeNow(before)) {
      log.info("the user hasn't used the site since its cookies came over: KrewBot's browser keeps its own", { site });
      return {};
    }
    const imported = await this.importFrom(site, { browser: best.browser, profile: best.dir }, (c) => BOT_COOKIE.test(c.name));
    this.d.carried?.set(site, this.now());
    log.info("borrowed a site's cookies", { site, browser: best.browser, cookies: imported });
    if (imported && !this.told.has(`${chatId} ${site}`)) {
      this.told.add(`${chatId} ${site}`);
      this.d.chats.addMessage(chatId, "system", [{ type: "text", text: `Used ${site} cookies from ${best.name}.` }]);
    }
    return { imported };
  }

  /** The site's cookies from one of the user's profiles into KrewBot's browser (all of them, or those `only` keeps). */
  async importFrom(site: string, from: { browser: string; profile: string }, only?: (c: Cookie) => boolean): Promise<number> {
    // Never a public suffix: its cookies would be every site's under it.
    if (!isRegistrable(site)) throw new Error(`${site} isn't a single site`);
    if (!this.d.mac.has("mac_cookies_read")) throw new Error("KrewBot's Mac app isn't connected");
    // The first read waits on macOS's Keychain prompt, which needs the user: two minutes, not the usual 30 s.
    const r = await this.d.mac.call("mac_cookies_read", { site, browser: from.browser, profile: from.profile }, false, 120_000);
    if (r.isError) throw new Error(r.text.slice(0, 300));
    const cookies = (JSON.parse(r.text) as Cookie[]).filter((c) => only?.(c) ?? true);
    return this.d.browsers.addCookies(cookies);
  }

  /** The user's answer: allow looking at their profiles' cookie lists; or which profile to sign in from, and whether always. */
  async answer(p: {
    messageId: string;
    browser?: CookieBrowser;
    profile?: string;
    always?: boolean;
    borrow?: { browser: CookieBrowser; profile: string }[];
  }): Promise<Message> {
    const found = findCard(this.d.chats, p.messageId, "site_login", { open: true });
    const info = found.card.siteLogin!;
    return actOnCard(found, async () => {
      // Which profiles may be borrowed from, for every site: remembered, then this site's cookies come over.
      if (info.borrow) {
        const ticked = (info.profiles ?? []).filter((x) => p.borrow?.some((b) => b.browser === x.browser && b.profile === x.dir));
        if ((p.borrow?.length ?? 0) !== ticked.length) throw RpcError.conflict("Choose from the profiles on the card");
        this.d.settings.update(
          (s) => void (s.browser = { ...s.browser, borrowFrom: ticked.map((x) => ({ browser: x.browser, profile: x.dir })) }),
        );
        const message = completeCard(this.d.chats, found, (c) => void (c.siteLogin!.borrowed = ticked.map((x) => x.name)));
        this.asked.delete(`${message.chatId} ${BORROW}`);
        const r = ticked.length ? await this.borrow(message.chatId, info.site).catch(() => ({ imported: 0 })) : {};
        this.d.tellAgent(
          message.chatId,
          r.imported
            ? `KrewBot's browser now has ${info.site}'s cookies from the user's browser. Open ${info.site} again and carry on.`
            : `Open ${info.site} again and carry on; if it shows a bot check, the user solves it.`,
          this.d.chats.personOf(message.id),
          message.id,
        );
        return message;
      }
      // The question about looking: yes from now on (no is "Not now", which declines the card).
      if (!info.profiles) {
        this.d.settings.update((s) => void (s.browser = { ...s.browser, discovery: true }));
        const message = completeCard(this.d.chats, found, (c) => void (c.siteLogin!.allowed = true));
        this.asked.delete(`${message.chatId} `);
        this.d.tellAgent(
          message.chatId,
          `The user lets KrewBot check which of their browser profiles are signed in to a site. Open ${info.site} again and carry on.`,
          this.d.chats.personOf(message.id),
          message.id,
        );
        return message;
      }
      const chosen = info.profiles.find((x) => x.browser === p.browser && x.dir === p.profile);
      if (!chosen) throw RpcError.conflict("Choose one of the profiles on the card");
      const imported = await this.importFrom(info.site, { browser: chosen.browser, profile: chosen.dir }).catch((err: unknown) => {
        throw RpcError.conflict(`Couldn't sign in from it: ${err instanceof Error ? err.message : String(err)}`);
      });
      if (p.always)
        this.d.settings.update((s) => {
          s.browser = {
            ...s.browser,
            siteLogins: { ...s.browser?.siteLogins, [info.site]: { browser: chosen.browser, profile: chosen.dir } },
          };
        });
      const message = completeCard(this.d.chats, found, (c) => {
        Object.assign(c.siteLogin!, { chosen: chosen.name, imported, ...(p.always ? { always: true } : {}) });
      });
      this.asked.delete(`${message.chatId} ${info.site}`);
      log.info("signed in from the user's browser", { site: info.site, browser: chosen.browser, cookies: imported, always: !!p.always });
      this.d.tellAgent(
        message.chatId,
        imported
          ? `The user signed KrewBot's browser in to ${info.site} from their profile "${chosen.name}". Open ${info.site} again and carry on.`
          : `Nothing came over from "${chosen.name}" for ${info.site} (it may have signed out). Open it again; if it asks to log in, use browser_login.`,
        this.d.chats.personOf(message.id),
        message.id,
      );
      return message;
    });
  }

  /** "Not now" on a card: that site isn't asked about again in this chat (the question about looking: not again at all). */
  onDeclined(message: Message): void {
    const card = message.parts.find((p) => p.type === "card" && p.card === "site_login");
    const info = card?.type === "card" ? card.siteLogin : undefined;
    if (!info) return;
    if (info.borrow) {
      this.d.settings.update((s) => void (s.browser = { ...s.browser, borrowFrom: [] }));
      this.asked.delete(`${message.chatId} ${BORROW}`);
    } else if (!info.profiles) {
      this.d.settings.update((s) => void (s.browser = { ...s.browser, discovery: false }));
      this.asked.delete(`${message.chatId} `);
    } else {
      this.declined.add(`${message.chatId} ${info.site}`);
      this.asked.delete(`${message.chatId} ${info.site}`);
    }
  }

  private openCard(chatId: string, key: string): { text: string } | undefined {
    const id = this.asked.get(`${chatId} ${key}`);
    if (!id) return undefined;
    const card = this.d.chats.getMessage(id).parts.find((p) => p.type === "card" && p.card === "site_login");
    if (!card || card.type !== "card" || card.done) {
      this.asked.delete(`${chatId} ${key}`);
      return undefined;
    }
    return { text: this.waitText(card.siteLogin!) };
  }

  private ask(chatId: string, key: string, info: { site: string; profiles?: SiteLoginProfile[]; borrow?: true }): string {
    const m = this.d.chats.addMessage(chatId, "system", [{ type: "card", card: "site_login", siteLogin: info }]);
    this.asked.set(`${chatId} ${key}`, m.id);
    return this.waitText(info);
  }

  private waitText(info: { site: string; profiles?: unknown[]; borrow?: boolean }): string {
    const site = info.site;
    if (info.borrow)
      return `${site} hasn't been opened yet. It checks visitors for bots, so before opening it a card asks the user which of their browser profiles KrewBot may borrow sites' cookies from (never logins). Nothing was blocked. Stop here; you'll be told when to open it.`;
    return !info.profiles
      ? `Before opening ${site}, the user is asked whether KrewBot may check which of their browser profiles are signed in to sites (it reads only which sites, never logins). Stop here; you'll be told when to open it.`
      : `The user is signed in to ${site} in their own browser: a card asks whether to sign KrewBot's browser in from there. Stop here; you'll be told when to open it.`;
  }

  private now(): number {
    return this.d.now?.() ?? Date.now();
  }
}
