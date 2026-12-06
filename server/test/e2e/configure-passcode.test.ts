// The assistant configures KrewBot, and the passcode guards what's critical (design §17, decisions of
// 2026-11-08). The real server, the real engine, the real protocol client; a scripted model.
// This file: the passcode. The others: configure-settings, configure-tools, configure-manual.
import { describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openDatabase } from "../../src/db/database.ts";
import { Passcode } from "../../src/security/passcode.ts";
import { cli } from "../support/cli.ts";
import { cardOf, lastCard, mainMessages, phone, t, useConfigureServer } from "../support/configure-fixture.ts";
import { until } from "../support/wait.ts";

useConfigureServer();

describe("the passcode", () => {
  test("wrong tries are counted across devices, then wait 1, 5, 15, 60 minutes; a notice reaches every device", () => {
    let now = 1_000_000;
    const p = new Passcode(openDatabase(":memory:"), () => now);
    const misses: number[] = [];
    p.onMiss((m) => misses.push(m.failures));
    return (async () => {
      await p.set("1357", undefined, "Mac");
      for (let i = 1; i <= 4; i++) await expect(p.verify("0000", "iPhone")).rejects.toThrow("Wrong passcode");
      await expect(p.verify("0000", "iPhone")).rejects.toThrow("try again in 1 minute");
      // While waiting, even the right code isn't checked.
      await expect(p.verify("1357", "Mac")).rejects.toThrow("Too many wrong tries");
      now += 61_000;
      await expect(p.verify("0000", "iPhone")).rejects.toThrow("try again in 5 minutes");
      now += 5 * 60_000 + 1000;
      await expect(p.verify("0000", "iPhone")).rejects.toThrow("try again in 15 minutes");
      now += 15 * 60_000 + 1000;
      await expect(p.verify("0000", "iPhone")).rejects.toThrow("try again in 60 minutes");
      now += 60 * 60_000 + 1000;
      await expect(p.verify("0000", "iPhone")).rejects.toThrow("try again in 60 minutes");
      expect(misses).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
      now += 60 * 60_000 + 1000;
      await p.verify("1357", "Mac");
      expect(p.status()).toEqual({ set: true, version: 1, failures: 0 });
    })();
  });

  test("its version goes up when it's set, changed, turned off or reset, never when it's checked", async () => {
    const p = new Passcode(openDatabase(":memory:"));
    let changes = 0;
    p.onChange(() => changes++);
    expect(p.version).toBe(0);
    await p.set("1357", undefined, "Mac");
    expect(p.version).toBe(1);
    await p.verify("1357", "iPhone");
    await expect(p.verify("0000", "iPhone")).rejects.toThrow("Wrong passcode");
    await expect(p.set("2468", "0000", "iPhone")).rejects.toThrow("Wrong passcode");
    expect(p.version).toBe(1);
    await p.set("2468", "1357", "iPhone");
    expect(p.version).toBe(2);
    await p.clear("2468", "iPhone");
    expect(p.status()).toMatchObject({ set: false, version: 3 });
    await p.set("1111", undefined, "Mac");
    p.reset();
    expect(p.status()).toMatchObject({ set: false, version: 5 });
    expect(changes).toBe(5);
  });

  test("a device hears the new version when another changes the passcode", async () => {
    const before = (await phone.call("server.info", {})).passcode.version!;
    await t.host.call("passcode.set", { code: "1357", current: "2468" });
    const e = await phone.waitFor((e) => e.type === "server.updated" && e.info.passcode.version === before + 1);
    expect(e.type === "server.updated" && e.info.passcode).toEqual({ set: true, version: before + 1 });
    await t.host.call("passcode.set", { code: "2468", current: "1357" });
    await phone.waitFor((e) => e.type === "server.updated" && e.info.passcode.version === before + 2);
  });

  test("a wrong try on a real server posts a notice in the main chat; the right one unlocks", async () => {
    await expect(phone.call("passcode.verify", { code: "1111" })).rejects.toThrow("Wrong passcode");
    const notice = cardOf(await lastCard("notice"));
    expect(notice.notice).toMatchObject({ level: "warning" });
    expect(notice.notice!.text).toContain("Wrong passcode on Test iPhone");
    expect(await phone.call("passcode.verify", { code: "2468" })).toEqual({ ok: true });
  });

  test("critical calls are one tap from any device (no passcode) and announced; changing the passcode needs it", async () => {
    // Ask-only (decision of 2026-11-15): the passcode only locks the app, so a device's critical call goes through.
    const before = (await mainMessages()).length;
    await phone.call("settings.setFullAccess", { enabled: true });
    await phone.call("settings.setFullAccess", { enabled: false });
    // Changing the passcode needs the current one.
    await expect(phone.call("passcode.set", { code: "1357" })).rejects.toThrow("needs your passcode");
    await expect(phone.call("passcode.reset", {})).rejects.toThrow("machine running KrewBot");

    // The host: trusted, announced too.
    await t.host.call("settings.setFullAccess", { enabled: true });
    await t.host.call("settings.setFullAccess", { enabled: false });
    // A pairing code from the host's CLI isn't announced: it changes nothing by itself, and one is minted on
    // every QR refresh and every try of a move's handoff (2026-11-13).
    const r = await cli(t, ["pair"]);
    expect(r.code).toBe(0);
    const notices = (await mainMessages()).slice(before).filter((m) => cardOf(m)?.card === "notice");
    expect(notices.map((m) => cardOf(m).notice!.text)).toEqual([
      "Turning full access on, from Test iPhone.",
      "Turning full access on, from the computer KrewBot runs on.",
    ]);
  });

  test("editing settings.json on the server to turn full access on is announced", async () => {
    const file = join(t.dirs.dataDir, "settings.json");
    writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file, "utf8")), fullAccess: true }));
    await until("the notice", async () => (await mainMessages()).some((m) => cardOf(m)?.notice?.text.includes("full access turned on")));
    expect(
      (await mainMessages()).some((m) => cardOf(m)?.notice?.text === "settings.json was edited on the server: full access turned on."),
    ).toBe(true);
    await t.host.call("settings.setFullAccess", { enabled: false });
  });
});
