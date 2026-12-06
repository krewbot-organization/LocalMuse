// A server's browser, signed in like the user's Mac (design §14, decisions of 2026-11-09): before it opens
// a site, the connected Mac app reads that site's cookies from the user's Chrome and they go into the
// server's browser. Fresh each time, so logins and bot-check clearance follow the user's own browsing.
import { logger } from "../core/log.ts";
import { type MacBridge, OWNER } from "../mac/mac-bridge.ts";
import type { Cookie } from "../protocol/models.ts";
import type { Browsers } from "./browsers.ts";

const log = logger("browser");

/** The site a URL's cookies belong to, as the Mac's cookie reader matches it ("www." dropped). */
export function siteOf(url: string): string | undefined {
  try {
    const host = new URL(url).hostname.replace(/^www\./, "");
    return host && !/^[\d.]+$|^\[/.test(host) && host !== "localhost" ? host : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Brings the site's cookies over from the Mac, when one is connected. Best effort: without a Mac, or if
 * it doesn't answer, the page opens anyway. Returns how many cookies came over.
 */
export async function loginsFromMac(mac: MacBridge, browsers: Browsers, url: string, account = OWNER): Promise<number> {
  const site = siteOf(url);
  // Only the asker's own Mac (security #15): never another person's logins.
  if (!site || !mac.has("mac_cookies_read", account)) return 0;
  const r = await mac.call("mac_cookies_read", { site }, false, undefined, account);
  if (r.isError) {
    log.info("logins from the Mac: not available", { site, why: r.text.slice(0, 200) });
    return 0;
  }
  let cookies: Cookie[];
  try {
    cookies = JSON.parse(r.text);
  } catch {
    return 0;
  }
  const n = await browsers.addCookies(cookies).catch((err: Error) => {
    log.warn("logins from the Mac: couldn't add them", { site, error: err.message });
    return 0;
  });
  log.info("logins from the Mac", { site, cookies: n });
  return n;
}
