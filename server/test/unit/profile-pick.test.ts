// Which Chrome profile a site opens in (design §14, decisions of 2026-11-15): the one signed in to it,
// read from each profile's cookie names and times; a choice the user made for the site wins.
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProfilePicker, siteOf } from "../../src/browser/profile-pick.ts";
import { SettingsFile } from "../../src/settings/settings-file.ts";

const dir = mkdtempSync(join(tmpdir(), "profile-pick-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const NOW = Date.UTC(2026, 10, 15);
const chrome = (ms: number) => (ms + 11_644_473_600_000) * 1000;
const DAY = 24 * 3600_000;

type Cookie = { host: string; name: string; ago?: number; expiresIn?: number };

/** A Chrome data folder with these profiles and their cookies (the columns the picker reads). */
function chromeData(profiles: Record<string, { name: string; cookies: Cookie[] }>, lastUsed?: string) {
  const root = mkdtempSync(join(dir, "chrome-"));
  const info: Record<string, { name: string; active_time: number }> = {};
  for (const [folder, p] of Object.entries(profiles)) {
    mkdirSync(join(root, folder));
    writeFileSync(join(root, folder, "Preferences"), "{}");
    info[folder] = { name: p.name, active_time: 0 };
    const db = new Database(join(root, folder, "Cookies"));
    db.run("CREATE TABLE cookies (host_key TEXT, name TEXT, last_access_utc INTEGER, expires_utc INTEGER, has_expires INTEGER)");
    for (const c of p.cookies)
      db.run("INSERT INTO cookies VALUES (?, ?, ?, ?, ?)", [
        c.host,
        c.name,
        chrome(NOW - (c.ago ?? 0)),
        c.expiresIn === undefined ? 0 : chrome(NOW + c.expiresIn),
        c.expiresIn === undefined ? 0 : 1,
      ]);
    db.close();
  }
  writeFileSync(join(root, "Local State"), JSON.stringify({ profile: { info_cache: info, last_used: lastUsed } }));
  return root;
}

/** With the user's yes (all profiles ticked) unless told otherwise. */
function picker(root: string, fallback?: string, consent: { autoProfile?: boolean; profiles?: string[] } = { autoProfile: true }) {
  const settings = new SettingsFile(join(mkdtempSync(join(dir, "s-")), "settings.json"), join(dir, "no-policy.json"));
  settings.update((s) => {
    s.browser = {
      engine: "your-chrome",
      ...consent,
      ...(consent.autoProfile && !consent.profiles ? { profiles: ["Default", "Profile 1"] } : {}),
    };
  });
  return { p: new ProfilePicker({ settings, root, fallback: () => fallback, now: () => NOW }), settings };
}

test("a URL's site", () => {
  expect(siteOf("https://www.linkedin.com/feed/")).toBe("linkedin.com");
  expect(siteOf("https://mail.google.co.uk/x")).toBe("google.co.uk");
  expect(siteOf("http://127.0.0.1:3000/")).toBeUndefined();
  expect(siteOf("about:blank")).toBeUndefined();
  // The Public Suffix List, private suffixes included: a suffix itself is no site.
  expect(siteOf("https://www.amazon.co.uk/")).toBe("amazon.co.uk");
  expect(siteOf("https://me.github.io/x")).toBe("me.github.io");
  expect(siteOf("https://co.uk/")).toBeUndefined();
  expect(siteOf("https://github.io/")).toBeUndefined();
  expect(siteOf("https://vercel.app/")).toBeUndefined();
});

describe("choosing", () => {
  // Two profiles that both visited LinkedIn minutes apart; only Work is signed in (what a real Mac showed).
  const root = chromeData(
    {
      Default: {
        name: "Personal",
        cookies: [
          { host: ".linkedin.com", name: "bcookie", ago: 60_000, expiresIn: 300 * DAY },
          { host: ".github.com", name: "user_session", ago: DAY, expiresIn: 14 * DAY },
          { host: ".news.example", name: "visit", ago: 1000 },
        ],
      },
      "Profile 1": {
        name: "Work",
        cookies: [
          { host: ".linkedin.com", name: "li_at", ago: 3 * 60_000, expiresIn: 300 * DAY },
          { host: "www.linkedin.com", name: "lang", ago: 3 * 60_000 },
          { host: ".shop.example", name: "session_id", ago: 5 * DAY, expiresIn: 30 * DAY },
          { host: ".news.example", name: "visit", ago: 5000 },
          { host: ".old.example", name: "li_at", ago: DAY, expiresIn: -DAY },
        ],
      },
    },
    "Default",
  );

  test("the profile signed in to the site, even when another one used it more recently", () => {
    const { p } = picker(root);
    expect(p.pick("https://www.linkedin.com/in/someone")).toMatchObject({ profile: { dir: "Profile 1" }, reason: "signed-in" });
    expect(p.pick("https://github.com/")).toMatchObject({ profile: { dir: "Default" }, reason: "signed-in" });
    // A long-lived session-like cookie on a site with no known login cookie.
    expect(p.pick("https://shop.example/cart")).toMatchObject({ profile: { dir: "Profile 1" }, reason: "signed-in" });
  });

  test("signed in nowhere: the profile the assistant works in, else the latest cookies, else Chrome's own", () => {
    expect(picker(root, "Profile 1").p.pick("https://news.example/")).toMatchObject({ profile: { dir: "Profile 1" }, reason: "default" });
    expect(picker(root).p.pick("https://news.example/")).toMatchObject({ profile: { dir: "Default" }, reason: "recent" });
    expect(picker(root).p.pick("https://never-visited.example/")).toBeUndefined();
    // Expired cookies don't count.
    expect(picker(root).p.pick("https://old.example/")).toBeUndefined();
  });

  test("a profile the user chose for the site wins, and is kept in settings", () => {
    const { p, settings } = picker(root);
    p.remember("https://www.linkedin.com/", p.find("personal")!);
    expect(settings.value.browser?.siteProfiles).toEqual({ "linkedin.com": "Default" });
    expect(p.pick("https://linkedin.com/jobs")).toMatchObject({ profile: { dir: "Default" }, reason: "remembered" });
    expect(p.describe("https://linkedin.com/jobs")).toContain("“Personal” (the one they chose for linkedin.com)");
  });

  test("no cookie lists read without the user's yes, and only the ticked profiles'", () => {
    // Not asked yet, or declined: the profile the assistant works in, else Chrome's own.
    expect(picker(root, undefined, {}).p.pick("https://linkedin.com/")).toBeUndefined();
    expect(picker(root, "Default", { autoProfile: false }).p.pick("https://linkedin.com/")).toMatchObject({ reason: "default" });
    // Work not ticked: never chosen, never offered.
    const { p } = picker(root, undefined, { autoProfile: true, profiles: ["Default"] });
    expect(p.pick("https://linkedin.com/")).toBeUndefined();
    expect(p.find("Work")).toBeUndefined();
    // Declined, the user can still name a profile for a site.
    const declined = picker(root, undefined, { autoProfile: false });
    declined.p.remember("https://linkedin.com/", declined.p.find("Work")!);
    expect(declined.p.pick("https://linkedin.com/")).toMatchObject({ profile: { dir: "Profile 1" }, reason: "remembered" });
  });

  test("the agent is told which profile, and of the others", () => {
    expect(picker(root).p.describe("https://www.linkedin.com/")).toBe(
      "In their Chrome profile “Work” (signed in to linkedin.com there). Their other profiles: “Personal”; if they want another one for this site, browser_open again with profile.",
    );
  });

  test("one profile: nothing to choose", () => {
    const one = chromeData({ Default: { name: "Me", cookies: [{ host: ".linkedin.com", name: "li_at", expiresIn: DAY }] } });
    expect(picker(one).p.pick("https://linkedin.com/")).toBeUndefined();
    expect(picker(one).p.describe("https://linkedin.com/")).toBeUndefined();
  });
});
