// Reaching the server away from home (design §4): the addresses a phone learns, in the QR code and on
// every connect, include the server's ts.net name only while its Tailscale node runs. The helper here is
// scripted (test/support/fake-tailscale); the real one is tailscale-helper/.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { decodePairingLink, pairDevice } from "../../src/client/client.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const TS_ADDRESS = "wss://krewbot1.tail-test.ts.net";
let t: TestServer;
let say: (line: string) => void;

async function until<T>(what: string, f: () => Promise<T | undefined>, timeoutMs = 10_000): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const v = await f();
    if (v !== undefined) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await Bun.sleep(50);
  }
}

beforeAll(async () => {
  t = await startTestServer({ tailscaleHelper: join(import.meta.dir, "../support/fake-tailscale"), tailscaleEnabled: true });
  const script = join(t.dirs.dataDir, "tailscale/script");
  say = (line) => appendFileSync(script, `${line}\n`);
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

describe("Tailscale addresses", () => {
  test("not signed in: the QR code and server info carry no ts.net address", async () => {
    say(JSON.stringify({ state: "starting" }));
    say(JSON.stringify({ state: "needs_login", loginUrl: "https://login.tailscale.com/a/test" }));
    await until("needs_login", async () => ((await t.host.call("tailscale.status", {})).state === "needs_login" ? true : undefined));
    const info = await t.host.call("server.info", {});
    expect(info.addresses.some((a) => a.includes(".ts.net"))).toBe(false);
    const { link } = await t.host.call("pairing.create", {});
    expect(decodePairingLink(link).addresses.some((a) => a.includes(".ts.net"))).toBe(false);
  });

  test("once the node runs, connected devices are told, and new QR codes and connects include it", async () => {
    // A phone paired over the LAN before Tailscale was signed in.
    const { link } = await t.host.call("pairing.create", {});
    const paired = await pairDevice(t.lanUrl, decodePairingLink(link).code, "iPhone", "iphone", { insecureTls: true });
    const phone = await t.connect(t.lanUrl, paired.token, { insecureTls: true });

    say(JSON.stringify({ state: "running", dnsName: "krewbot1.tail-test.ts.net", peers: ["laptop"] }));
    // Already connected: the change is pushed (the app should take the new address list from it).
    const updated = await phone.waitFor((e) => e.type === "server.updated" && e.info.addresses.includes(TS_ADDRESS), 10_000);
    if (updated.type === "server.updated")
      expect(updated.info.tailscale).toEqual({ state: "running", dnsName: "krewbot1.tail-test.ts.net", via: "bundled", enabled: true });
    // On the next connect (design §4: clients refresh the address list on every connect).
    expect((await phone.call("server.info", {})).addresses).toContain(TS_ADDRESS);
    const again = await t.host.call("pairing.create", {});
    expect(decodePairingLink(again.link).addresses).toContain(TS_ADDRESS);
  });

  test("restarting the node (a login with an auth key) never tells devices it's off", async () => {
    const seen = t.host.events.length;
    const login = t.host.call("tailscale.login", { authKey: "tskey-auth-test" });
    await until("the restarted helper", async () => (t.app.services.tailscale.state().state === "starting" ? true : undefined));
    say(JSON.stringify({ state: "running", dnsName: "krewbot1.tail-test.ts.net", peers: ["laptop"] }));
    expect((await login).state).toBe("running");
    const states = t.host.events.slice(seen).flatMap((e) => (e.type === "server.updated" ? [e.info.tailscale?.state] : []));
    expect(states).not.toContain("off");
  });

  test("a helper that can't serve HTTPS keeps its reason after it exits, and the ts.net address goes", async () => {
    const reason = "listen: tsnet: you must enable HTTPS in the admin panel to proceed. See https://tailscale.com/s/https";
    say(JSON.stringify({ state: "error", error: reason }));
    say("exit 1");
    await until("the error", async () => ((await t.host.call("tailscale.status", {})).error === reason ? true : undefined));
    // The exit comes right after; the reason must survive it (not "Tailscale stopped (exit 1)"). The server's
    // own exit handler was attached first, so it has run once this resolves.
    const helper = (t.app.services.tailscale as unknown as { bundled: { proc?: { exited: Promise<number> } } }).bundled;
    expect(await helper.proc?.exited).toBe(1);
    expect(await t.host.call("tailscale.status", {})).toEqual({ state: "error", error: reason, via: "bundled", enabled: true });
    expect((await t.host.call("server.info", {})).addresses).not.toContain(TS_ADDRESS);
  });
});
