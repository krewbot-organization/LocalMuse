// Before the first browser the user chooses (design §14): import one of their Chrome profiles, or start
// fresh. The agent is stopped with a card; the copy leaves caches and open tabs behind.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { ProfileChoice } from "../../src/browser/profile-import.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
const site = Bun.serve({
  port: 0,
  fetch: () => new Response("<title>Hi</title><h1>Hi</h1>", { headers: { "content-type": "text/html" } }),
});
let chrome: string;
const put = (path: string, text = "x") => {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
};

beforeAll(async () => {
  t = await startTestServer();
  // The user's Chrome: "Work" used last, "Personal", and one Chrome lists but has no folder for.
  chrome = join(t.home, "Library", "Application Support", "Google", "Chrome");
  put(
    join(chrome, "Local State"),
    JSON.stringify({
      profile: {
        info_cache: {
          Default: { name: "Personal", active_time: 100 },
          "Profile 2": { name: "Work", user_name: "lee@example.com", active_time: 200 },
          "Profile 9": { name: "Gone", active_time: 300 },
        },
      },
    }),
  );
  put(join(chrome, "Default", "Preferences"), "{}");
  const work = join(chrome, "Profile 2");
  put(join(work, "Preferences"), "{}");
  put(join(work, "Bookmarks"), "work bookmarks");
  put(join(work, "Cache", "Cache_Data", "data_0"));
  put(join(work, "Sessions", "Session_1"));
  put(join(work, "Service Worker", "CacheStorage", "big"));
  put(join(work, "Service Worker", "Database", "MANIFEST"));
  put(join(work, "Local Storage", "leveldb", "LOCK"), "");
  // KrewBot's own Chrome (with Chrome installed, a Mac defaults to the user's own).
  await t.host.call("settings.setBrowser", { engine: "chrome" });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  site.stop(true);
}, 30_000);

test("KrewBot's own Chrome never asks to import a whole Chrome profile (decisions of 2026-11-20): it's signed in site by site", () => {
  const s = t.app.services;
  const choice = new ProfileChoice({
    chats: s.chats,
    browsers: s.browsers,
    settings: s.settings.file,
    profileDir: join(t.dirs.dataDir, "browser"),
    engine: () => "chrome",
    chromeData: chrome,
    tellAgent: () => {},
  });
  // Chrome profiles are there, and still nothing to ask before the first browser.
  expect(choice.pending()).toBe(false);
});

test("with the user's own Chrome and several profiles: one card to tick the ones KrewBot may use, which consents to reading their cookie lists", async () => {
  const s = t.app.services;
  const told: string[] = [];
  const settings = s.settings.file;
  const saved = structuredClone(settings.value.browser);
  const choice = new ProfileChoice({
    chats: s.chats,
    browsers: s.browsers,
    settings,
    profileDir: join(t.dirs.dataDir, "browser"),
    engine: () => "your-chrome",
    chromeData: chrome,
    tellAgent: (_chat, text) => told.push(text),
  });
  try {
    settings.update((x) => {
      x.browser = { engine: "your-chrome" };
    });
    expect(choice.pending()).toBe(true);
    expect(choice.ask(t.mainChatId)).toContain("which of their Chrome profiles you may use");
    const card = () =>
      s.chats.listMessages(t.mainChatId).messages.findLast((m) => m.parts.some((p) => p.type === "card" && p.card === "browser_profile"))!;
    const first = card();
    expect(first.parts[0]).toMatchObject({ profile: { use: true, pick: true, profiles: [{ dir: "Profile 2" }, { dir: "Default" }] } });
    await expect(choice.choose({ messageId: first.id, profiles: ["Profile 9"] })).rejects.toThrow("Tick only your Chrome profiles");
    await choice.choose({ messageId: first.id, profiles: ["Profile 2"] });
    expect(settings.value.browser).toMatchObject({ autoProfile: true, profiles: ["Profile 2"] });
    expect(card().parts[0]).toMatchObject({ done: true, profile: { chosen: "Work" } });
    expect(told.at(-1)).toContain('"Work"');
    expect(choice.pending()).toBe(false);

    // Declined: one profile, nothing read; not asked again.
    settings.update((x) => {
      x.browser = { engine: "your-chrome" };
    });
    choice.ask(t.mainChatId);
    await choice.choose({ messageId: card().id, profiles: [] });
    expect(settings.value.browser).toEqual({ engine: "your-chrome", autoProfile: false });
    expect(card().parts[0]).toMatchObject({ done: true, profile: { chosen: "none" } });
    expect(choice.pending()).toBe(false);
  } finally {
    settings.update((x) => {
      x.browser = saved;
    });
  }
});
