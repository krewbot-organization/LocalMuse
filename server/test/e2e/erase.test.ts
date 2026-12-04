// Erase everything (design §17, data): the danger zone wipes all of the server's data, with the passcode,
// and the server starts again empty. The real server and protocol client.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { existsSync, readdirSync, writeFileSync } from "node:fs";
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
  // D232: on a Mac the storage folder is a plain folder in ~/KrewBot, erased with the rest.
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

  expect(await phone.call("server.erase", { confirm: "erase" })).toEqual({ ok: true });
  // The reply comes first; then the server stops and wipes everything.
  await until(() => readdirSync(dataDir).length === 0 && !existsSync(userDir));

  // Started again on the same folders: a brand-new server, waiting for its first run.
  const fresh = await startApp({
    ...t.dirs,
    onMac: true,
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
