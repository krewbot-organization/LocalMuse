// settings.json (decisions of 2026-11-08): the one place for the user's choices, which a person or an AI
// agent edits by hand and the server applies live; secrets stay out of it; the CLI covers the rest.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase, kvGet, kvSet } from "../../src/db/database.ts";
import { Settings } from "../../src/settings/settings.ts";
import { checkSettings, SettingsFile, type SettingsData } from "../../src/settings/settings-file.ts";
import { FileSecretStore } from "../../src/secrets/secret-store.ts";
import { cli as runCli } from "../support/cli.ts";
import { REAL_TOKEN, readSecrets, startTestServer, type TestServer } from "../support/harness.ts";
import { stays } from "../support/wait.ts";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";

let t: TestServer;
let file: string;
beforeAll(async () => {
  t = await startTestServer({});
  file = join(t.dirs.dataDir, "settings.json");
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

const read = () => JSON.parse(readFileSync(file, "utf8")) as SettingsData;
const edit = (change: (d: SettingsData) => void) => {
  const d = read();
  change(d);
  writeFileSync(file, JSON.stringify(d, null, 2));
};
const until = async (check: () => Promise<boolean>, ms = 15_000) => {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(50)) if (await check()) return;
  throw new Error("timed out");
};

const cli = (args: string[], stdin?: string) => runCli(t, args, stdin);

describe("settings.json", () => {
  test("what the apps change is in the file, and secrets aren't", async () => {
    await t.host.call("settings.setAssistantName", { name: "Ada" });
    await t.host.call("settings.setCheckIn", { startHour: 8 });
    const d = read();
    expect(d.assistantName).toBe("Ada");
    expect(d.checkIn?.startHour).toBe(8);
    expect(d.model?.provider).toBe("claude-subscription");
    expect(readFileSync(file, "utf8")).not.toContain(REAL_TOKEN);
    expect(readSecrets(t.dirs.dataDir)).toContain(REAL_TOKEN);
  });

  test("the browser engine is a setting the apps and the file share", async () => {
    let { info } = await t.host.call("settings.setBrowser", { engine: "chromium" });
    expect(info.browser).toEqual({ engine: "chromium" });
    expect(read().browser).toEqual({ engine: "chromium" });
    ({ info } = await t.host.call("settings.setBrowser", { engine: "chrome" }));
    expect(info.browser).toEqual({ engine: "chrome" });
    expect(checkSettings(JSON.stringify({ browser: { engine: "firefox" } })).length).toBeGreaterThan(0);
  });

  // Opens a real browser: Linux CI only (no browser windows on a Mac in tests).
  test.skipIf(process.platform === "darwin")(
    "switching the engine stops the old one now: its open browsers close",
    async () => {
      await t.host.call("settings.setBrowser", { engine: "chromium" });
      const { id } = await t.app.services.browsers.openPage(t.mainChatId, "data:text/html,<title>Hi</title>");
      expect(t.app.services.browsers.list().map((b) => b.id)).toEqual([id]);
      await t.host.call("settings.setBrowser", { engine: "chrome" });
      await until(async () => t.app.services.browsers.list().length === 0);
    },
    60_000,
  );

  test("the user's name and the apps' look are settings the apps and the file share", async () => {
    let { info } = await t.host.call("settings.setUserName", { name: "  Alex " });
    expect(info.userName).toBe("Alex");
    ({ info } = await t.host.call("settings.setAppearance", { avatarColor: "ocean" }));
    expect(info.appearance).toEqual({ theme: "system", avatarColor: "ocean" });
    ({ info } = await t.host.call("settings.setAppearance", { theme: "dark" }));
    expect(info.appearance).toEqual({ theme: "dark", avatarColor: "ocean" });
    expect(read().user?.name).toBe("Alex");
    expect(read().appearance).toEqual({ avatarColor: "ocean", theme: "dark" });

    const seen = t.host.waitFor((e) => e.type === "server.updated" && e.info.appearance.avatarColor === "lilac", 15_000);
    edit((d) => void (d.appearance = { ...d.appearance, avatarColor: "lilac" }));
    await seen;
    expect(checkSettings(JSON.stringify({ appearance: { avatarColor: "neon" } })).length).toBeGreaterThan(0);

    ({ info } = await t.host.call("settings.setUserName", { name: "" }));
    expect(info.userName).toBeUndefined();
  });

  test("voice calls' settings: refused and untold while the alpha feature is off, shared once it's on", async () => {
    let { info } = await t.host.call("settings.setAppearance", {});
    expect(info.voice).toBeUndefined();
    await expect(t.host.call("settings.setVoice", { voice: "george" })).rejects.toThrow("Voice calls is an alpha feature");
    expect(read().voice).toBeUndefined();

    const on = t.host.waitFor((e) => e.type === "server.updated" && e.info.voice !== undefined, 15_000);
    edit((d) => void (d.alpha = { ...d.alpha, voiceCalls: true }));
    const updated = await on;
    expect(updated.type === "server.updated" ? updated.info.voice : undefined).toEqual({ voice: "michael", cellularDownload: false });
    ({ info } = await t.host.call("settings.setVoice", { voice: "george" }));
    expect(info.voice).toEqual({ voice: "george", cellularDownload: false });
    ({ info } = await t.host.call("settings.setVoice", { cellularDownload: true }));
    expect(info.voice).toEqual({ voice: "george", cellularDownload: true });
    expect(read().voice).toEqual({ voice: "george", cellularDownload: true });
    expect(checkSettings(JSON.stringify({ voice: { voice: "robot" } })).length).toBeGreaterThan(0);
    await expect(t.host.call("settings.setVoice", { voice: "af_heart" as "george" })).rejects.toThrow();
    // A file still naming a Kokoro voice (before the PocketTTS voice) keeps loading, and calls use the default.
    const old = t.host.waitFor((e) => e.type === "server.updated" && e.info.voice?.voice === "michael", 15_000);
    edit((d) => void (d.voice = { voice: "af_heart", cellularDownload: true }));
    await old;
    expect(checkSettings(JSON.stringify({ voice: { voice: "af_heart" } }))).toEqual([]);
    edit((d) => void delete d.alpha?.voiceCalls);
  });

  test("an edit by hand applies live, and devices hear about it", async () => {
    const seen = t.host.waitFor((e) => e.type === "server.updated" && e.info.assistantName === "Grace", 15_000);
    edit((d) => {
      d.assistantName = "Grace";
      d.checkIn = { ...d.checkIn, enabled: false };
    });
    await seen;
    const info = await t.host.call("server.info", {});
    expect(info.assistantName).toBe("Grace");
    expect(info.checkIn.enabled).toBe(false);
  });

  test("a skill turned off in the file is off", async () => {
    mkdirSync(join(t.dirs.userDir, "skills", "notes"), { recursive: true });
    writeFileSync(join(t.dirs.userDir, "skills", "notes", "SKILL.md"), "---\nname: notes\ndescription: Notes\n---\nTake notes.");
    expect((await t.host.call("skills.list", {})).skills.find((s) => s.name === "notes")?.enabled).toBe(true);
    edit((d) => void (d.skills = { disabled: ["notes"] }));
    await until(async () => (await t.host.call("skills.list", {})).skills.find((s) => s.name === "notes")?.enabled === false);
  });

  test("a bad edit is refused, the last good settings stay, and `settings check` says why", async () => {
    const good = readFileSync(file, "utf8");
    writeFileSync(file, JSON.stringify({ ...read(), assistantName: "", fullAccess: "yes", colour: "blue" }));
    // Past the watcher's 100 ms debounce, the last good settings are still in effect.
    await stays("applied the bad edit", async () => (await t.host.call("server.info", {})).assistantName !== "Grace", 400);
    const check = await cli(["settings", "check"]);
    expect(check.code).toBe(1);
    expect(check.err).toContain("/assistantName");
    expect(check.err).toContain("/fullAccess");
    // The broken text isn't overwritten behind the user's back...
    expect(readFileSync(file, "utf8")).toContain("colour");
    // ...and fixing it applies.
    writeFileSync(file, good.replace('"Grace"', '"Hopper"'));
    await until(async () => (await t.host.call("server.info", {})).assistantName === "Hopper");
    expect((await cli(["settings", "check"])).out).toContain("is valid");
  });

  test("a different model in the file hasn't been tried yet", async () => {
    edit((d) => void (d.model = { ...d.model, model: "claude-sonnet-5-5" }));
    await until(async () => (await t.host.call("server.info", {})).model.model === "claude-sonnet-5-5");
    expect((await t.host.call("server.info", {})).model.status).toBe("unknown");
  });

  test("the LAN listener follows lanBind", async () => {
    edit((d) => void (d.network = { lanBind: "off" }));
    await until(async () => (await t.host.call("server.info", {})).addresses.every((a) => !a.includes(`:${t.app.ports.lan}`)));
    edit((d) => void (d.network = { lanBind: "private" }));
    await until(async () => {
      try {
        await fetch(`${t.lanUrl}/`, { tls: { rejectUnauthorized: false } });
        return true;
      } catch {
        return false;
      }
    });
  });
});

describe("the CLI", () => {
  test("secret set stores the model token for the provider in the file", async () => {
    const r = await cli(["secret", "set", "model-token"], `${REAL_TOKEN}\n`);
    expect(r.err).toBe("");
    expect(r.out).toContain("Saved");
    const tavily = await cli(["secret", "set", "tavily-key"], "tvly-0123456789abcdef");
    expect(tavily.code).toBe(0);
    expect((await t.host.call("server.info", {})).webSearch.tavilyKey).toBe(true);
    expect(readFileSync(file, "utf8")).not.toContain("tvly-");
    expect((await cli(["secret", "set", "github"], "x")).code).toBe(2);
  });

  test("status lists what's done and what's left", async () => {
    const r = await cli(["status"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("model: claude-subscription");
    expect(r.out).toMatch(/todo\s+paired devices: none \(krewbot pair\)/);
    expect(r.out).toContain(file);
  });
});

describe("servers from before settings.json", () => {
  test("their settings move from the database into the file once", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lm-settings-"));
    try {
      const db = openDatabase(join(dir, "db.sqlite"));
      kvSet(db, "assistant.name", "Old");
      kvSet(db, "model.provider", "anthropic");
      kvSet(db, "model.model", "claude-opus-5-5");
      kvSet(db, "permissions.fullAccess", "1");
      kvSet(db, "checkIn", JSON.stringify({ enabled: true, startHour: 6, endHour: 20, everyHours: 3 }));
      kvSet(db, "skills.disabled", JSON.stringify(["a"]));
      kvSet(db, "google.client-id", "g.apps.googleusercontent.com");
      const path = join(dir, "settings.json");
      const s = new Settings(db, new FileSecretStore(join(dir, "secrets.json"), Buffer.alloc(32, 1)), new SettingsFile(path));
      expect(existsSync(path)).toBe(true);
      expect(s.assistantName).toBe("Old");
      expect(s.fullAccess).toBe(true);
      expect(s.model.model).toBe("claude-opus-5-5");
      expect(s.checkIn.everyHours).toBe(3);
      expect(s.setupDone).toBe(true);
      const d = JSON.parse(readFileSync(path, "utf8")) as SettingsData;
      expect(d.skills?.disabled).toEqual(["a"]);
      // The Google client is a setting that's gone (its apps come through Composio): dropped, not moved.
      expect("google" in d).toBe(false);
      expect(kvGet(db, "google.client-id")).toBeUndefined();
      expect(kvGet(db, "assistant.name")).toBeUndefined();
      expect(checkSettings(readFileSync(path, "utf8"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a file from before Composio apps with the Google and Microsoft clients still loads; the old keys are dropped", () => {
    const dir = mkdtempSync(join(tmpdir(), "lm-settings-"));
    try {
      const path = join(dir, "settings.json");
      writeFileSync(
        path,
        JSON.stringify({
          assistantName: "Kept",
          google: { clientId: "g.apps.googleusercontent.com" },
          microsoft: { clientId: "11111111-2222-3333-4444-555555555555" },
          connections: { permissions: { gmail: { send: "deny" }, imap: { drafts: "ask" } } },
        }),
      );
      const f = new SettingsFile(path);
      expect(f.value.assistantName).toBe("Kept");
      expect(f.value.connections?.permissions).toEqual({ imap: { drafts: "ask" } });
      const d = JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>;
      expect("google" in d || "microsoft" in d).toBe(false);
      expect(checkSettings(readFileSync(path, "utf8"))).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
