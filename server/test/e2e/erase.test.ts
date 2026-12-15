// Erase everything (design §17, data): the danger zone wipes all of the server's data, with the passcode,
// and the server starts again empty. The real server and protocol client.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp } from "../../src/app.ts";
import { decodePairingLink, pairDevice, type LocalMuseClient } from "../../src/client/client.ts";
import { readSecrets, startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
let phone: LocalMuseClient;
beforeAll(async () => {
  t = await startTestServer({});
  await t.host.call("passcode.set", { code: "2468" });
  const { link } = await t.host.call("pairing.create", { passcode: "2468" });
  phone = await t.connect(t.baseUrl, (await pairDevice(t.baseUrl, decodePairingLink(link).code, "Test iPhone", "iphone")).token);
  t.app.services.settings.finishSetup();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

async function until(cond: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error("timed out");
    await Bun.sleep(50);
  }
}

test("erasing everything needs the typed word (or an older app's passcode), then wipes the server's data and it starts again empty", async () => {
  const { dataDir, userDir } = t.dirs;
  // Things to erase: a chat, a secret, a setting, a file in the workspace and the wiki.
  await t.host.call("chats.create", { title: "Trip" });
  await t.host.call("settings.setSearchKey", { service: "tavily", key: "tvly-secret-to-erase" });
  await t.host.call("settings.setUserName", { name: "Alex" });
  writeFileSync(join(userDir, "workspace", "notes.md"), "keep me?");
  // On a Mac the storage folder is a plain folder in ~/KrewBot, erased with the rest.
  writeFileSync(join(userDir, "storage", "video.mp4"), "big");
  expect(readSecrets(dataDir)).toContain("tvly-secret-to-erase");
  expect(existsSync(join(dataDir, "settings.json"))).toBe(true);

  await expect(phone.call("server.erase", {})).rejects.toThrow('Type "erase" to confirm');
  await expect(phone.call("server.erase", { confirm: "eras" })).rejects.toThrow('Type "erase" to confirm');
  await expect(t.host.call("server.erase", { confirm: "yes" })).rejects.toThrow('Type "erase" to confirm');
  // The host too: no word, no erase.
  await expect(t.host.call("server.erase", {})).rejects.toThrow('Type "erase" to confirm');
  await expect(phone.call("server.erase", { passcode: "1111" })).rejects.toThrow("Wrong passcode");
  expect(existsSync(join(dataDir, "krewbot.sqlite"))).toBe(true);
  expect(existsSync(join(userDir, "workspace", "notes.md"))).toBe(true);

  // The erasing marker is in the data folder, with this process's PID, before the server stops (the Mac app then
  // neither stops it nor starts another), and gone once everything is erased.
  const marker = join(dataDir, "erasing");
  let duringStop: string | undefined;
  const turns = t.app.services.turns;
  const shutdown = turns.shutdown.bind(turns);
  turns.shutdown = async () => {
    duringStop = existsSync(marker) ? readFileSync(marker, "utf8") : undefined;
    return shutdown();
  };
  expect(await phone.call("server.erase", { confirm: "erase" })).toEqual({ ok: true });
  // The reply comes first; then the server stops and wipes everything.
  await until(() => readdirSync(dataDir).length === 0 && !existsSync(userDir));
  expect(duringStop).toBe(String(process.pid));
  expect(existsSync(marker)).toBe(false);

  // Started again on the same folders: a brand-new server, waiting for its first run.
  const fresh = await startApp({
    ...t.dirs,
    onMac: true,
    defaultRelayUrl: null,
    secrets: "file",
    home: t.home,
    ports: { internal: 0, lan: null, tailnet: null },
    tailscaleHelper: null,
    sandbox: false,
    autoSchedules: false,
    autoCheckIn: false,
  });
  try {
    const s = fresh.services;
    const info = s.info();
    expect(info.setupDone).toBe(false);
    expect(info.passcode).toEqual({ set: false, version: 0 });
    expect(info.userName).toBeUndefined();
    expect(info.webSearch.tavilyKey).toBe(false);
    expect(s.devices.list().map((d) => d.isHost)).toEqual([true]); // only the host's own device: the phone is unpaired
    expect(s.chats.list(true).map((c) => c.kind)).toEqual(["main"]);
    expect(existsSync(join(userDir, "workspace", "notes.md"))).toBe(false);
    expect(readSecrets(dataDir)).not.toContain("tvly-secret-to-erase");
  } finally {
    await fresh.stop();
  }
}, 60_000);

test("a server that stopped mid-erase (its marker left) finishes the erase when it starts, then removes the marker", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-test-")));
  try {
    const old = await startTestServer({ home });
    const { dataDir, userDir } = old.dirs;
    await old.host.call("settings.setSearchKey", { service: "tavily", key: "tvly-secret-to-erase" });
    await old.host.call("settings.setUserName", { name: "Alex" });
    writeFileSync(join(userDir, "workspace", "notes.md"), "half-erased");
    await old.stop();
    // Crashed partway: its marker (a PID no longer running) is left, and the database already gone.
    writeFileSync(join(dataDir, "erasing"), "999999");
    rmSync(join(dataDir, "krewbot.sqlite"));
    const fresh = await startApp({
      ...old.dirs,
      onMac: true,
      defaultRelayUrl: null,
      secrets: "file",
      home,
      ports: { internal: 0, lan: null, tailnet: null },
      tailscaleHelper: null,
      sandbox: false,
      autoSchedules: false,
      autoCheckIn: false,
    });
    try {
      expect(existsSync(join(dataDir, "erasing"))).toBe(false);
      expect(existsSync(join(userDir, "workspace", "notes.md"))).toBe(false);
      expect(readSecrets(dataDir)).not.toContain("tvly-secret-to-erase");
      expect(fresh.services.info().setupDone).toBe(false);
    } finally {
      await fresh.stop();
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 60_000);

test("a stop step that never ends doesn't hold the erase: past the time limit it erases anyway, removes the marker and restarts", async () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-test-")));
  try {
    const old = await startTestServer({ home });
    const dirs = old.dirs;
    await old.stop();
    let restarted = false;
    const app = await startApp({
      ...dirs,
      onMac: true,
      defaultRelayUrl: null,
      secrets: "file",
      home,
      ports: { internal: 0, lan: null, tailnet: null },
      tailscaleHelper: null,
      sandbox: false,
      autoSchedules: false,
      autoCheckIn: false,
      restart: () => (restarted = true),
      eraseStopMs: 1_000,
    });
    writeFileSync(join(dirs.userDir, "workspace", "notes.md"), "erase me");
    // The browsers have their own stop (on the Mac Chrome isn't a child of the server); no Chrome here.
    // A late relay disconnect reads the database. Even a forced stop must disarm it before closing SQLite.
    const link = app.services.relayLink;
    const stopLink = link.stop.bind(link);
    let relayStopped = false;
    link.stop = () => {
      stopLink();
      relayStopped = true;
    };
    let browsersStopped = false;
    app.services.browsers.stop = async () => void (browsersStopped = true);
    // A turn that never finishes: the turns' step of the stop waits forever (after the stop's own browsers step).
    app.services.turns.shutdown = () => new Promise<void>(() => void (browsersStopped = false));
    // A child of the server still running (an engine's reply in flight): it writes into the data folder after the wipe.
    const late = join(dirs.dataDir, "engines", "opencode", "late.txt");
    const child = Bun.spawn(["bun", "-e", `await Bun.sleep(2500); await Bun.write(${JSON.stringify(late)}, "late")`], {
      stdout: "ignore",
      stderr: "ignore",
    });
    const started = Date.now();
    await Promise.race([app.services.erase(), Bun.sleep(5_000)]);
    expect(Date.now() - started).toBeLessThan(5_000);
    // The child was stopped before the wipe: nothing comes back into the erased folder, and it's gone.
    await Bun.sleep(Math.max(0, started + 3_000 - Date.now()));
    expect(existsSync(late)).toBe(false);
    expect(child.exitCode === null && child.signalCode === null).toBe(false);
    expect(browsersStopped).toBe(true);
    expect(relayStopped).toBe(true);
    expect(existsSync(join(dirs.dataDir, "erasing"))).toBe(false);
    expect(existsSync(join(dirs.dataDir, "krewbot.sqlite"))).toBe(false);
    expect(existsSync(join(dirs.userDir, "workspace", "notes.md"))).toBe(false);
    expect(restarted).toBe(true);
    // The process's own shutdown after the restart (SIGTERM) doesn't wait on the stuck stop again: it exits.
    expect(await Promise.race([app.stop().then(() => "stopped"), Bun.sleep(2_000).then(() => "stuck")])).toBe("stopped");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}, 30_000);
