// KrewBot's own browser signed in site by site from the user's browser profiles (design §14, decisions of
// 2026-11-20): when it asks, what it proposes, what comes over, and what Always allow and Not now remember.
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browsers } from "../../src/browser/browsers.ts";
import { BOT_COOKIE, PASSED_CHECK, type ProfileCookies, signedIn, SiteLogins } from "../../src/browser/site-logins.ts";
import { ChatStore } from "../../src/chats/chat-store.ts";
import { declineCard, type CardPart } from "../../src/chats/cards.ts";
import { EventHub } from "../../src/core/events.ts";
import { openDatabase } from "../../src/db/database.ts";
import { MacAccess } from "../../src/mac/mac-access.ts";
import { MacBridge } from "../../src/mac/mac-bridge.ts";
import type { Cookie } from "../../src/protocol/models.ts";
import { SettingsFile } from "../../src/settings/settings-file.ts";

const NOW = Date.UTC(2026, 10, 20);
const chrome = (ms: number) => (ms + 11_644_473_600_000) * 1000;
const DAY = 24 * 3600 * 1e6;
const name = (n: string, o: { httpOnly?: boolean; days?: number; lastDays?: number } = {}) => ({
  name: n,
  last: chrome(NOW) - (o.lastDays ?? 1) * DAY,
  expires: chrome(NOW) + (o.days ?? 300) * DAY,
  persistent: true,
  httpOnly: o.httpOnly ?? true,
});
const cookie = (n: string): Cookie => ({
  name: n,
  value: "v",
  domain: ".amazon.com",
  path: "/",
  expires: NOW / 1000 + 3600,
  httpOnly: true,
  secure: true,
  sameSite: "Lax",
});

function setup(
  o: {
    profiles?: ProfileCookies[];
    jar?: string[];
    discovery?: boolean;
    signedOut?: string;
    borrowFrom?: { browser: string; profile: string }[];
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "site-logins-"));
  const db = openDatabase(":memory:");
  const chats = new ChatStore(db, new EventHub(db));
  const settings = new SettingsFile(join(dir, "settings.json"), join(dir, "no-policy.json"));
  if (o.discovery !== undefined) settings.update((s) => void (s.browser = { discovery: o.discovery }));
  if (o.borrowFrom) settings.update((s) => void (s.browser = { ...s.browser, borrowFrom: o.borrowFrom }));
  const added: Cookie[][] = [];
  const browsers = {
    cookieNames: async () => (o.jar ?? []).map((n) => name(n)),
    addCookies: async (c: Cookie[]) => (added.push(c), c.length),
  } as unknown as Browsers;
  const mac = new MacBridge(5_000);
  const reads: Record<string, unknown>[] = [];
  mac.register("mac1", ["mac_cookies_read"], (e) => {
    const call = e as unknown as { callId: string; args: Record<string, unknown> };
    reads.push(call.args);
    const jar = [cookie("at-main"), cookie("session-id"), cookie("_px3"), cookie("_abck"), cookie("cf_clearance"), cookie("datadome")];
    queueMicrotask(() => mac.result("mac1", call.callId, { text: JSON.stringify(jar) }));
  });
  const told: string[] = [];
  const profiles = o.profiles ?? [];
  const carried = new Map<string, number>();
  const challenged = new Set<string>();
  const macAccess = new MacAccess({ chats, db, events: new EventHub(db), bridge: mac, tellAgent: (_c, t) => told.push(t) });
  const logins = new SiteLogins({
    macAccess,
    chats,
    settings,
    browsers,
    mac,
    active: () => true,
    tellAgent: (_c, t) => told.push(t),
    readLocal: (site) => (site === o.signedOut ? [] : profiles),
    carried: { get: (site) => carried.get(site), set: (site, at) => void carried.set(site, at) },
    challenged: { has: (site) => challenged.has(site), add: (site) => void challenged.add(site) },
    allProfiles: () => ["Default", "Profile 1", "Profile 2", "Profile 3"].map((dir) => ({ browser: "chrome" as const, dir, name: dir })),
    now: () => NOW,
  });
  const chat = chats.create("x");
  const card = () =>
    chats
      .listMessages(chat.id)
      .messages.flatMap((m) => m.parts.map((p) => ({ m, p })))
      .filter((x): x is { m: typeof x.m; p: CardPart } => x.p.type === "card" && x.p.card === "site_login")
      .at(-1);
  const notices = () =>
    chats
      .listMessages(chat.id)
      .messages.flatMap((m) => m.parts)
      .flatMap((p) => (p.type === "text" ? [p.text] : []));
  return { macAccess, mac, logins, settings, chat, card, added, reads, told, chats, profiles, notices };
}

const profile = (dir: string, cookies: ProfileCookies["cookies"]): ProfileCookies => ({ browser: "chrome", dir, name: dir, cookies });

describe("signedIn", () => {
  test("a known site: its login cookie only", () => {
    expect(signedIn("amazon.com", [name("session-id"), name("session-token")], chrome(NOW))).toBe(false);
    expect(signedIn("amazon.com", [name("at-main")], chrome(NOW))).toBe(true);
    // Measured: these stay in every profile, signed in or not.
    expect(signedIn("linkedin.com", [name("UserMatchHistory"), name("JSESSIONID")], chrome(NOW))).toBe(false);
  });
  test("elsewhere: a long-lived HttpOnly cookie named like a session", () => {
    expect(signedIn("example.org", [name("ajs_user_id", { httpOnly: false })], chrome(NOW))).toBe(false);
    expect(signedIn("example.org", [name("session", { days: 2 })], chrome(NOW))).toBe(false);
    expect(signedIn("example.org", [name("_ex_session")], chrome(NOW))).toBe(true);
  });
  test("an expired login cookie isn't", () => {
    expect(signedIn("amazon.com", [name("at-main", { days: -1 })], chrome(NOW))).toBe(false);
  });
});

test("bot-check cookies are recognised; a site's own aren't", () => {
  for (const n of [
    "_px3",
    "_pxvid",
    "pxcts",
    "datadome",
    "cf_clearance",
    "__cf_bm",
    "_abck",
    "bm_sz",
    "ak_bmsc",
    "reese84",
    "incap_ses_123_4",
  ])
    expect(BOT_COOKIE.test(n)).toBe(true);
  for (const n of ["at-main", "session-id", "li_at", "SID", "user_session", "bm"]) expect(BOT_COOKIE.test(n)).toBe(false);
});

/** What borrowing brings over of the profile's jar: the bot-check vendors' cookies, never the site's own (#20). */
const BORROWED = ["_px3", "_abck", "cf_clearance", "datadome"];

test("passed-check cookies recognised; a visit's own aren't", () => {
  for (const n of ["_px3", "_pxhd", "pxcts", "datadome", "cf_clearance", "_abck", "reese84"]) expect(PASSED_CHECK.test(n)).toBe(true);
  for (const n of ["_pxvid", "__cf_bm", "bm_sz", "ak_bmsc", "session-id"]) expect(PASSED_CHECK.test(n)).toBe(false);
});

test("borrowing, first time: one card asks which profiles, all listed with the site's first; ticked ones are remembered and used", async () => {
  const s = setup({
    discovery: true,
    profiles: [profile("Profile 1", [name("_px3", { lastDays: 2 })]), profile("Profile 2", [name("_px3", { lastDays: 30 })])],
  });
  expect(await s.logins.afterChallenge(s.chat.id, "https://www.skyscanner.com/flights")).toContain("Stop here");
  const info = s.card()!.p.siteLogin!;
  expect(info.borrow).toBe(true);
  expect(info.profiles!.map((p) => p.dir)).toEqual(["Profile 1", "Profile 2", "Default", "Profile 3"]);
  expect(s.reads).toEqual([]);
  // The outstanding challenge cannot hold up an unrelated page.
  expect(await s.logins.before(s.chat.id, "https://www.g2.com/")).toBeUndefined();

  await s.logins.answer({ messageId: s.card()!.m.id, borrow: [{ browser: "chrome", profile: "Profile 2" }] });
  expect(s.settings.value.browser?.borrowFrom).toEqual([{ browser: "chrome", profile: "Profile 2" }]);
  expect(s.card()!.p).toMatchObject({ done: true, siteLogin: { borrowed: ["Profile 2"] } });
  // Profile 1 used it last but wasn't ticked: Profile 2's.
  expect(s.reads).toEqual([{ site: "skyscanner.com", browser: "chrome", profile: "Profile 2" }]);
  expect(s.added[0]!.map((c) => c.name)).toEqual(BORROWED);
  expect(s.notices()).toEqual(["Used skyscanner.com cookies from Profile 2."]);
  expect(s.told.at(-1)).toContain("Open skyscanner.com again");
});

test("borrowing allowed: silent, from the allowed profile that used the site last; a notice once per site per chat", async () => {
  const s = setup({
    discovery: true,
    borrowFrom: [
      { browser: "chrome", profile: "Default" },
      { browser: "chrome", profile: "Profile 2" },
    ],
    profiles: [
      profile("Default", [name("_px3", { lastDays: 30 }), name("traveller", { lastDays: 30 })]),
      profile("Profile 2", [name("_px3", { lastDays: 2 })]),
      profile("Profile 3", [name("traveller")]),
    ],
  });
  expect(await s.logins.before(s.chat.id, "https://www.skyscanner.com/flights")).toBeUndefined();
  expect(s.card()).toBeUndefined();
  expect(s.reads).toEqual([{ site: "skyscanner.com", browser: "chrome", profile: "Profile 2" }]);
  expect(s.added[0]!.map((c) => c.name)).toEqual(BORROWED);
  // The user uses the site again: borrowed again, no second notice.
  s.profiles.splice(1, 1, profile("Profile 2", [name("_px3", { lastDays: -1 })]));
  await s.logins.before(s.chat.id, "https://www.skyscanner.com/");
  expect(s.reads).toHaveLength(2);
  expect(s.notices()).toEqual(["Used skyscanner.com cookies from Profile 2."]);
});

test("borrowed again only once the user has used the site since: a bot check's token is good for one visit", async () => {
  const s = setup({
    discovery: true,
    borrowFrom: [{ browser: "chrome", profile: "Profile 2" }],
    profiles: [profile("Profile 2", [name("_px3", { lastDays: 2 })])],
  });
  await s.logins.before(s.chat.id, "https://www.skyscanner.com/");
  await s.logins.before(s.chat.id, "https://www.skyscanner.com/");
  expect(s.reads).toHaveLength(1);
});

test("no passed check anywhere: nothing asked or read; a captcha there borrows, and the site is remembered", async () => {
  const s = setup({
    discovery: true,
    borrowFrom: [{ browser: "chrome", profile: "Default" }],
    profiles: [profile("Default", [name("traveller"), name("_pxvid")])],
  });
  expect(await s.logins.before(s.chat.id, "https://www.example-shop.com/")).toBeUndefined();
  expect(s.reads).toEqual([]);
  expect(await s.logins.afterChallenge(s.chat.id, "https://www.example-shop.com/sttc/px/captcha-v2/")).toBe("borrowed");
  expect(s.reads).toEqual([{ site: "example-shop.com", browser: "chrome", profile: "Default" }]);
  // Next time it's borrowed before it opens (once the user has used it again).
  s.profiles.splice(0, 1, profile("Default", [name("traveller", { lastDays: -1 })]));
  await s.logins.before(s.chat.id, "https://www.example-shop.com/");
  expect(s.reads).toHaveLength(2);
});

test("a captcha with nothing to borrow, or not since the last time: handed to the user", async () => {
  const s = setup({
    discovery: true,
    borrowFrom: [{ browser: "chrome", profile: "Default" }],
    profiles: [profile("Default", [name("_px3")])],
  });
  await s.logins.before(s.chat.id, "https://www.skyscanner.com/");
  expect(await s.logins.afterChallenge(s.chat.id, "https://www.skyscanner.com/")).toBeUndefined();
  expect(s.reads).toHaveLength(1);
});

test("Not now on the borrow card: no profile, for every site; nothing is read", async () => {
  const s = setup({ discovery: true, profiles: [profile("Profile 1", [name("_px3")])] });
  await s.logins.afterChallenge(s.chat.id, "https://www.skyscanner.com/");
  s.logins.onDeclined(declineCard(s.chats, s.card()!.m.id).message);
  expect(s.settings.value.browser?.borrowFrom).toEqual([]);
  expect(await s.logins.before(s.chat.id, "https://www.skyscanner.com/")).toBeUndefined();
  expect(await s.logins.afterChallenge(s.chat.id, "https://www.skyscanner.com/")).toBeUndefined();
  expect(s.reads).toEqual([]);
});

test("a signed-in profile is never borrowed from silently: its login is the login card's", async () => {
  const s = setup({
    discovery: true,
    borrowFrom: [{ browser: "chrome", profile: "Profile 4" }],
    profiles: [profile("Profile 4", [name("at-main"), name("_px3")])],
  });
  expect(await s.logins.before(s.chat.id, "https://www.amazon.com/", "login")).toContain("signed in to amazon.com");
  expect(await s.logins.afterChallenge(s.chat.id, "https://www.amazon.com/")).toBeUndefined();
  expect(s.reads).toEqual([]);
});

test("first time: one card asks whether KrewBot may look; no is remembered, and nothing is read", async () => {
  const s = setup({ profiles: [profile("Profile 4", [name("at-main")])] });
  const text = await s.logins.before(s.chat.id, "https://www.amazon.com/s?k=mac+mini", "login");
  expect(text).toContain("Stop here");
  expect(s.card()!.p.siteLogin).toEqual({ site: "amazon.com" });
  // Asking again while the card is open: the same card.
  await s.logins.before(s.chat.id, "https://www.amazon.com/", "login");
  expect(s.chats.listMessages(s.chat.id).messages).toHaveLength(1);
  const { message } = declineCard(s.chats, s.card()!.m.id);
  s.logins.onDeclined(message);
  expect(s.settings.value.browser?.discovery).toBe(false);
  expect(await s.logins.before(s.chat.id, "https://www.amazon.com/", "login")).toBeUndefined();
  expect(s.reads).toEqual([]);
});

test("yes to looking, then one profile signed in: proposed; Allow brings all the site's cookies, its bot-check trust too", async () => {
  const s = setup({
    profiles: [profile("Default", [name("session-id")]), profile("Profile 4", [name("at-main"), name("session-id")])],
  });
  await s.logins.before(s.chat.id, "https://www.amazon.com/", "login");
  await s.logins.answer({ messageId: s.card()!.m.id });
  expect(s.settings.value.browser?.discovery).toBe(true);
  expect(s.told.at(-1)).toContain("Continue with browser_login");

  expect(await s.logins.before(s.chat.id, "https://www.amazon.com/", "login")).toContain("signed in to amazon.com");
  expect(s.card()!.p.siteLogin!.profiles).toEqual([{ browser: "chrome", dir: "Profile 4", name: "Profile 4" }]);
  await s.logins.answer({ messageId: s.card()!.m.id, browser: "chrome", profile: "Profile 4" });
  expect(s.reads).toEqual([{ site: "amazon.com", browser: "chrome", profile: "Profile 4" }]);
  expect(s.added[0]!.map((c) => c.name)).toEqual(["at-main", "session-id", "_px3", "_abck", "cf_clearance", "datadome"]);
  expect(s.card()!.p).toMatchObject({ done: true, siteLogin: { chosen: "Profile 4", imported: 6 } });
  // Allow is this time only: nothing remembered.
  expect(s.settings.value.browser?.siteLogins).toBeUndefined();
});

test("two or more signed in: all listed, the most recently used first; nothing signed in: no card", async () => {
  const s = setup({
    discovery: true,
    signedOut: "skyscanner.net",
    profiles: [
      profile("Default", [name("user_session", { lastDays: 5 })]),
      profile("Profile 2", [name("user_session", { lastDays: 1 })]),
      profile("Profile 3", [name("dotcom_user", { httpOnly: false })]),
    ],
  });
  await s.logins.before(s.chat.id, "https://github.com/notifications", "login");
  expect(s.card()!.p.siteLogin!.profiles!.map((p) => p.dir)).toEqual(["Profile 2", "Default"]);
  expect(await s.logins.before(s.chat.id, "https://www.skyscanner.net/", "login")).toBeUndefined();
});

test("Always allow: remembered, and the next time the site is signed out it comes over without a card", async () => {
  const s = setup({ discovery: true, profiles: [profile("Profile 4", [name("at-main")])] });
  await s.logins.before(s.chat.id, "https://www.amazon.com/", "login");
  await s.logins.answer({ messageId: s.card()!.m.id, browser: "chrome", profile: "Profile 4", always: true });
  expect(s.settings.value.browser?.siteLogins).toEqual({ "amazon.com": { browser: "chrome", profile: "Profile 4" } });
  const cards = s.chats.listMessages(s.chat.id).messages.length;
  expect(await s.logins.before(s.chat.id, "https://www.amazon.com/")).toBeUndefined();
  expect(s.reads).toHaveLength(2);
  expect(s.chats.listMessages(s.chat.id).messages).toHaveLength(cards);
});

test("already signed in in KrewBot's browser: nothing asked or read (it keeps its own session)", async () => {
  const s = setup({ discovery: true, jar: ["at-main"], profiles: [profile("Profile 4", [name("at-main")])] });
  expect(await s.logins.before(s.chat.id, "https://www.amazon.com/", "login")).toBeUndefined();
  expect(s.card()).toBeUndefined();
});

test("Not now on a site: not asked again in this chat", async () => {
  const s = setup({ discovery: true, profiles: [profile("Profile 4", [name("at-main")])] });
  await s.logins.before(s.chat.id, "https://www.amazon.com/", "login");
  s.logins.onDeclined(declineCard(s.chats, s.card()!.m.id).message);
  expect(await s.logins.before(s.chat.id, "https://www.amazon.com/", "login")).toBeUndefined();
  expect(s.settings.value.browser?.discovery).toBe(true);
});

test("a choice that isn't on the card is refused", async () => {
  const s = setup({ discovery: true, profiles: [profile("Profile 4", [name("at-main")])] });
  await s.logins.before(s.chat.id, "https://www.amazon.com/", "login");
  expect(s.logins.answer({ messageId: s.card()!.m.id, browser: "chrome", profile: "Default" })).rejects.toThrow("Choose one");
});

test("a public suffix is never a site: no card, nothing read, and an import of one is refused", async () => {
  const s = setup({ discovery: true, profiles: [profile("Profile 4", [name("_ex_session")])] });
  expect(await s.logins.before(s.chat.id, "https://co.uk/", "login")).toBeUndefined();
  expect(await s.logins.before(s.chat.id, "https://github.io/", "login")).toBeUndefined();
  expect(s.card()).toBeUndefined();
  expect(s.logins.importFrom("co.uk", { browser: "chrome", profile: "Profile 4" })).rejects.toThrow("isn't a single site");
  expect(s.reads).toEqual([]);
});

test("an unreadable profile list explains the fallback once in the original conversation without blocking public pages", async () => {
  const { mac, logins, chats, chat, notices } = setup({ discovery: true });
  const w = chats.createWorker(chat.id, "Groceries");
  mac.register("mac1", ["mac_cookie_profiles"], (event) => {
    const { callId } = event as unknown as { callId: string };
    queueMicrotask(() => mac.result("mac1", callId, { isError: true, text: "Mac access unavailable" }));
  });
  for (const path of ["store", "cart"]) expect(await logins.before(w.id, "https://shop.example/" + path, "login")).toBeUndefined();
  expect(notices()).toHaveLength(1);
  expect(notices()[0]).toContain("couldn’t check");
  expect(notices()[0]).toContain("shop.example");
});

test("optional Mac access asks once across workers, keeps public pages open and respects dismissal", async () => {
  const { macAccess, mac, logins, chats, chat, notices, told } = setup({ discovery: true });
  const a = chats.createWorker(chat.id, "A");
  const b = chats.createWorker(chat.id, "B");
  mac.register("mac1", ["mac_cookie_profiles"], (event) => {
    const { callId } = event as unknown as { callId: string };
    queueMicrotask(() => mac.result("mac1", callId, { isError: true, needs: "full-disk-access", text: "localized" }));
  });
  const visit = () => Promise.all([logins.before(a.id, "https://a.example/", "login"), logins.before(b.id, "https://b.example/", "login")]);
  expect(await visit()).toEqual([undefined, undefined]);
  const cards = chats.openCardsIn(chat.id, ["mac_access"]);
  expect(cards).toHaveLength(1);
  expect(cards[0]!.card.access?.kind).toBe("full-disk-access");
  expect(declineCard(chats, cards[0]!.message.id).note).toBeUndefined();
  macAccess.close();
  expect(notices()).toEqual([]);
  for (let i = 0; i < 55; i++) chats.addMessage(chat.id, "agent", [{ type: "text", text: "…" }]);
  await visit();
  expect(chats.openCards("mac_access")).toHaveLength(0);
  expect(notices().every((text) => text === "…")).toBe(true);
  expect(told).toEqual([]);
});

test("public navigation never waits for optional setup, including simultaneous visits", async () => {
  for (const discovery of [undefined, false, true]) {
    const s = setup({ discovery, profiles: [profile("Default", [name("at-main")])] });
    const results = await Promise.all(["/s?k=books", "/"].map((path) => s.logins.before(s.chat.id, "https://amazon.com" + path)));
    expect(results).toEqual([undefined, undefined]);
    expect(s.chats.openCardsIn(s.chat.id, ["site_login", "mac_access"])).toHaveLength(0);
    expect(s.reads).toEqual([]);
  }
});

test("late profile replies cannot publish after Stop", async () => {
  const { macAccess, mac, chats, logins, chat } = setup({ discovery: true });
  const w = chats.createWorker(chat.id, "Public page");
  mac.register("mac1", ["mac_cookie_profiles"], (event) => {
    const { callId } = event as unknown as { callId: string };
    chats.endWorker(w.id);
    queueMicrotask(() => mac.result("mac1", callId, { isError: true, needs: "full-disk-access", text: "unavailable" }));
  });
  await logins.before(w.id, "https://shop.example/", "login");
  expect(chats.worker(w.id).endedAt).toBeDefined();
  expect(chats.openCards("mac_access")).toHaveLength(0);
  macAccess.close();
});

test("concurrent first login requests share one discovery card without holding public navigation", async () => {
  const { logins, chats, chat } = setup();
  const url = "https://shop.example/";
  await Promise.all([logins.before(chat.id, url, "login"), logins.before(chat.id, url, "login")]);
  expect(chats.openCards("site_login")).toHaveLength(1);
  expect(await logins.before(chat.id, url)).toBeUndefined();
});

for (const discovery of [undefined, true]) {
  test("a retry in flight respects dismissal of " + (discovery ? "the site" : "discovery"), async () => {
    const s = setup({ discovery, profiles: [profile("Default", [name("at-main")])] });
    const retry = () => s.logins.before(s.chat.id, "https://amazon.com/", "login");
    await retry();
    const pending = retry();
    s.logins.onDeclined(declineCard(s.chats, s.card()!.m.id).message);
    await pending;
    expect(s.chats.openCardsIn(s.chat.id, ["site_login"])).toHaveLength(0);
  });
}
