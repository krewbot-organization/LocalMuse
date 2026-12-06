// Tailscale is optional (decisions of 2026-11-12): the built-in node is off for new installs (devices reach the
// server away from home through the relay) and starts when settings.json tailscale.enabled turns it on, or when
// someone signs in; an install that was already signed in keeps it on.
import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serverWelcome } from "../../src/cli/welcome.ts";
import { kvSet } from "../../src/db/database.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

const helper = join(import.meta.dir, "../support/fake-tailscale");
const servers: TestServer[] = [];
afterEach(async () => {
  for (const t of servers.splice(0)) await t.stop();
});
const settingsOf = (t: TestServer) => JSON.parse(readFileSync(join(t.dirs.dataDir, "settings.json"), "utf8"));

describe("the built-in Tailscale", () => {
  test("a new install: off, nothing started, no ts.net address; turned on in Settings it starts, and off again it stops", async () => {
    const t = await startTestServer({ tailscaleHelper: helper });
    servers.push(t);
    expect(await t.host.call("tailscale.status", {})).toEqual({ state: "off", enabled: false });
    expect((await t.host.call("server.info", {})).tailscale.enabled).toBe(false);

    const on = await t.host.call("tailscale.setEnabled", { enabled: true });
    expect(on.enabled).toBe(true);
    expect(settingsOf(t).tailscale).toEqual({ enabled: true });
    await until("the node to start", async () => (await t.host.call("tailscale.status", {})).state !== "off");

    const off = await t.host.call("tailscale.setEnabled", { enabled: false });
    expect(off).toEqual({ state: "off", enabled: false });
    expect(settingsOf(t).tailscale).toEqual({ enabled: false });
  });

  test("signing in (the chat's card, or Settings) turns it on first", async () => {
    const t = await startTestServer({ tailscaleHelper: helper });
    servers.push(t);
    const login = t.host.call("tailscale.login", {});
    await until("turned on", async () => settingsOf(t).tailscale?.enabled === true);
    expect((await t.app.services.tailscale.state()).enabled).toBe(true);
    void login.catch(() => {});
  });

  test("an install that was signed in before keeps it on: written to settings.json at start", async () => {
    const home = realpathSync(mkdtempSync(join(tmpdir(), "krewbot-ts-")));
    const first = await startTestServer({ tailscaleHelper: helper, home });
    kvSet(first.app.services.db, "tailscale.name", "krewbot1"); // its node got a name on a tailnet
    await first.stop();
    const again = await startTestServer({ tailscaleHelper: helper, home, configureModel: false });
    servers.push(again);
    expect(settingsOf(again).tailscale).toEqual({ enabled: true });
    expect((await again.host.call("tailscale.status", {})).enabled).toBe(true);
  });

  test("a server with no built-in node can't turn one on", async () => {
    const t = await startTestServer();
    servers.push(t);
    await expect(t.host.call("tailscale.setEnabled", { enabled: true })).rejects.toThrow("no built-in Tailscale");
  });

  test("the container prints its QR at once: no wait for a Tailscale sign-in, which is only offered when it's on", async () => {
    const welcome = async (t: TestServer) => {
      const out: string[] = [];
      const spy = spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => (out.push(String(s)), true));
      try {
        await serverWelcome(t.app.services, { dataDir: t.dirs.dataDir, containerDataDir: t.dirs.dataDir });
      } finally {
        spy.mockRestore();
      }
      return out.join("");
    };
    const off = await startTestServer({ onMac: false, configureModel: false, tailscaleHelper: helper });
    servers.push(off);
    const quiet = await welcome(off);
    expect(quiet).toMatch(/krewbot:\/\/pair\S+/);
    expect(quiet).not.toContain("Tailscale");

    const on = await startTestServer({ onMac: false, configureModel: false, tailscaleHelper: helper, tailscaleEnabled: true });
    servers.push(on);
    appendFileSync(
      join(on.dirs.dataDir, "tailscale/script"),
      `${JSON.stringify({ state: "needs_login", loginUrl: "https://login.tailscale.com/a/t" })}\n`,
    );
    await until("needs_login", async () => (await on.host.call("tailscale.status", {})).state === "needs_login");
    const started = Date.now();
    const printed = await welcome(on); // never signed in: it must not wait for that
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(printed).toContain("(optional), sign in to Tailscale:");
    expect(printed).toContain("https://login.tailscale.com/a/t");
    expect(printed).toMatch(/krewbot:\/\/pair\S+/);
  }, 30_000);
});
