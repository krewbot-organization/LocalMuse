// Which of the user's Chrome profiles a site opens in (design §14, decisions of 2026-11-15). People keep
// several profiles (personal, work, a client), each signed in to different sites, so each new tab opens in
// the profile that's signed in to its site. Only cookie names, sites and times are read (never values: no
// Keychain prompt), on this Mac; logs name the chosen profile, never the sites a profile has.
import { getDomain } from "tldts";
import { constants, Database } from "bun:sqlite";
import { closeSync, existsSync, openSync, readSync } from "node:fs";
import { join } from "node:path";
import { logger } from "../core/log.ts";
import type { SettingsFile } from "../settings/settings-file.ts";
import type { ChromeProfile } from "../protocol/models.ts";
import { chromeProfiles } from "./profile-import.ts";

const log = logger("browser");

/** The cookie that means "signed in" on sites people use most, by site. */
export const LOGIN_COOKIES: Record<string, string[]> = {
  "linkedin.com": ["li_at"],
  "google.com": ["SID", "__Secure-1PSID"],
  "youtube.com": ["SID", "__Secure-1PSID"],
  "github.com": ["user_session"],
  "x.com": ["auth_token"],
  "twitter.com": ["auth_token"],
  "facebook.com": ["c_user"],
  "instagram.com": ["sessionid"],
  "reddit.com": ["reddit_session"],
  "amazon.com": ["at-main", "sess-at-main"],
  "notion.so": ["token_v2"],
  "slack.com": ["d"],
};
/** Elsewhere: a long-lived cookie named like a session. */
const SESSION_NAME = /sess|auth|login|token|^sid$|user/i;
const WEEK_US = 7 * 24 * 3600 * 1e6;

/** Chrome's cookie times: microseconds since 1601. */
const chromeNow = (ms = Date.now()) => (ms + 11_644_473_600_000) * 1000;

/**
 * The site a URL belongs to, as cookies and remembered choices key it ("www.linkedin.com" → "linkedin.com"): its
 * registrable domain under the Public Suffix List, private suffixes included, so "x.github.io" is its own site.
 * Nothing for a public suffix itself ("co.uk", "github.io"), an address or localhost: a sign-in keyed by one
 * would bring every site under it (security review of 2026-11-21).
 */
export function siteOf(url: string): string | undefined {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return undefined;
  }
  return isRegistrable(host) ? getDomain(host, { allowPrivateDomains: true })! : undefined;
}

/** A registrable domain itself ("amazon.co.uk"), not a public suffix ("co.uk") or an address. */
export function isRegistrable(site: string): boolean {
  if (!site.includes(".") || /^[\d.]+$/.test(site) || site.startsWith("[")) return false;
  return !!getDomain(site, { allowPrivateDomains: true });
}

export interface ProfilePick {
  profile: ChromeProfile;
  /**
   * remembered: the user chose it for this site; signed-in: its login cookie (or a session-like one);
   * default: browser.chromeProfile; recent: the latest cookies for the site.
   */
  reason: "remembered" | "signed-in" | "default" | "recent";
}

/** How signed in each profile looks for a site: 2 its login cookie, 1 a session-like cookie, 0 any cookie. */
function score(root: string, dir: string, site: string, now: number): { rank: number; last: number } | undefined {
  const file = join(root, dir, "Cookies");
  if (!existsSync(file)) return undefined;
  let db: Database | undefined;
  try {
    // Chrome keeps it open and locked: read as a snapshot. SQLITE_OPEN_URI because not every SQLite build reads
    // a "file:" name as a URI by itself (Bun's own on Linux doesn't).
    db = new Database(`file:${file}?immutable=1`, constants.SQLITE_OPEN_READONLY | constants.SQLITE_OPEN_URI);
    const rows = db
      .query<{ name: string; last: number; expires: number; persistent: number }, [string, string]>(
        "SELECT name, last_access_utc AS last, expires_utc AS expires, has_expires AS persistent FROM cookies WHERE host_key = ?1 OR host_key LIKE ?2",
      )
      .all(`.${site}`, `%${site}`)
      .filter((r) => !r.persistent || r.expires > now);
    if (!rows.length) return undefined;
    const known = LOGIN_COOKIES[site];
    const rank = rows.some((r) => known?.includes(r.name))
      ? 2
      : rows.some((r) => SESSION_NAME.test(r.name) && r.persistent && r.expires - now > WEEK_US)
        ? 1
        : 0;
    return { rank, last: Math.max(...rows.map((r) => r.last)) };
  } catch (err) {
    log.warn("couldn't read a Chrome profile's cookies", { profile: dir, error: String(err).slice(0, 200) });
    return undefined;
  } finally {
    db?.close();
  }
}

export class ProfilePicker {
  private cache = new Map<string, { at: number; pick: ProfilePick | undefined }>();

  constructor(
    private readonly d: {
      settings: SettingsFile;
      /** Chrome's data folder. */
      root: string;
      /** The profile the assistant works in otherwise (browser.chromeProfile); absent: Chrome's own. */
      fallback?: () => string | undefined;
      now?: () => number;
    },
  ) {}

  /** The profiles KrewBot may use: the ones the user ticked, or (having declined) all, by name only. */
  profiles(): ChromeProfile[] {
    const all = chromeProfiles(this.d.root);
    const b = this.d.settings.value.browser;
    return b?.autoProfile ? all.filter((p) => b.profiles?.includes(p.dir)) : all;
  }

  /**
   * The profile a page opens in: the one the user chose for its site, else the one signed in to it, else
   * browser.chromeProfile, else the one with its latest cookies; undefined: the one Chrome opened with.
   */
  pick(url?: string): ProfilePick | undefined {
    const profiles = this.profiles();
    const fallback = this.d.fallback?.();
    const byDefault = fallback ? profiles.find((p) => p.dir === fallback) : undefined;
    const cookies = url ? this.fromCookies(url) : undefined;
    if (cookies && (cookies.reason !== "recent" || !byDefault)) return cookies;
    return byDefault && { profile: byDefault, reason: "default" };
  }

  /** The profile folder for a page, for the connection to Chrome. */
  dirFor(url?: string): string | undefined {
    return this.pick(url)?.profile.dir;
  }

  private fromCookies(url: string): ProfilePick | undefined {
    const site = siteOf(url);
    if (!site) return undefined;
    const auto = this.d.settings.value.browser?.autoProfile === true;
    const profiles = this.profiles();
    const remembered = this.d.settings.value.browser?.siteProfiles?.[site];
    const chosen = remembered && profiles.find((p) => p.dir === remembered);
    if (chosen) return { profile: chosen, reason: "remembered" };
    // Cookie lists are read only with the user's yes, and only the ticked profiles'.
    if (!auto || profiles.length < 2) return undefined;
    const ms = this.d.now?.() ?? Date.now();
    const cached = this.cache.get(site);
    if (cached && ms - cached.at < 30_000) return cached.pick;
    const now = chromeNow(ms);
    let best: { p: ChromeProfile; rank: number; last: number } | undefined;
    // Ties keep the earlier profile: the one Chrome opens with, then the most recently used.
    for (const p of profiles) {
      const s = score(this.d.root, p.dir, site, now);
      if (s && (!best || s.rank > best.rank || (s.rank === best.rank && s.last > best.last))) best = { p, ...s };
    }
    const pick: ProfilePick | undefined = best && { profile: best.p, reason: best.rank > 0 ? "signed-in" : "recent" };
    this.cache.set(site, { at: ms, pick });
    if (pick) log.info("chose a Chrome profile", { profile: pick.profile.dir, reason: pick.reason });
    return pick;
  }

  /** A profile by its name or folder (what the user or agent calls it). */
  find(nameOrDir: string): ChromeProfile | undefined {
    const q = nameOrDir.trim().toLowerCase();
    const all = this.profiles();
    return all.find((p) => p.dir.toLowerCase() === q) ?? all.find((p) => p.name.toLowerCase() === q);
  }

  /** For the agent, after opening a page: which profile it's in, and the others it could use. */
  describe(url: string): string | undefined {
    const all = this.profiles();
    const pick = this.pick(url);
    if (all.length < 2 || !pick) return undefined;
    const site = siteOf(url);
    const why = {
      remembered: `the one they chose for ${site}`,
      "signed-in": `signed in to ${site} there`,
      default: "the one you work in",
      recent: `where they last used ${site}`,
    }[pick.reason];
    const others = all.filter((p) => p.dir !== pick.profile.dir).map((p) => `“${p.name}”`);
    return `In their Chrome profile “${pick.profile.name}” (${why}). Their other profiles: ${others.join(", ")}; if they want another one for this site, browser_open again with profile.`;
  }

  /** The user chose a profile for a site: every new tab on it opens there from now on. */
  remember(url: string, profile: ChromeProfile): void {
    const site = siteOf(url);
    if (!site) return;
    this.d.settings.update((s) => {
      s.browser = { ...s.browser, siteProfiles: { ...s.browser?.siteProfiles, [site]: profile.dir } };
    });
    this.cache.delete(site);
  }
}

/**
 * What this process may read of Chrome's data, for the log at startup (macOS can guard Chrome's folder
 * from the server while letting the Mac app in). Counts and yes/no only: no profile names, no sites.
 */
export function chromeAccess(root: string): { localState: boolean; profiles: number; cookies: number; savedLogins: number } {
  // Opened and read: macOS's privacy checks act on open, which a permission check alone wouldn't show.
  const readable = (path: string) => {
    try {
      const fd = openSync(path, "r");
      try {
        return readSync(fd, Buffer.alloc(1), 0, 1, 0) === 1;
      } finally {
        closeSync(fd);
      }
    } catch {
      return false;
    }
  };
  const profiles = chromeProfiles(root);
  const count = (file: string) => profiles.filter((p) => readable(join(root, p.dir, file))).length;
  return {
    localState: readable(join(root, "Local State")),
    profiles: profiles.length,
    cookies: count("Cookies"),
    savedLogins: count("Login Data For Account"),
  };
}
