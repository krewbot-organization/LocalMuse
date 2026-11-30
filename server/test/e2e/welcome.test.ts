// A server without a Mac (the container, a VPS) is off the relay (the cloud's D155, D176): its first start asks
// for no email and doesn't link to the relay even with relay.url set; with no tailnet it prints no code (one would
// work on the home network only, 2026-11-21) and says to set up Tailscale.
import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { serverWelcome } from "../../src/cli/welcome.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { standInRelay } from "../support/stand-in-relay.ts";

const relay = await standInRelay();
let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ onMac: false, configureModel: false, pairingLocalOnly: false });
  const file = join(t.dirs.dataDir, "settings.json");
  const own = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
  writeFileSync(file, JSON.stringify({ ...own, relay: { url: relay.url } }, null, 2));
  for (let i = 0; i < 100 && !(await t.host.call("relay.status", {})).url; i++) await Bun.sleep(50);
}, 30_000);
afterAll(async () => {
  await t?.stop();
  relay.stop();
}, 30_000);

async function welcome(): Promise<string> {
  const out: string[] = [];
  const spy = spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => (out.push(String(s)), true));
  try {
    await serverWelcome(t.app.services, { dataDir: t.dirs.dataDir, containerDataDir: t.dirs.dataDir, sleep: async () => {} });
  } finally {
    spy.mockRestore();
  }
  return out.join("");
}

describe("a server off the relay", () => {
  test("first start: no email step, no home-only code; it points at Tailscale", async () => {
    const out = await welcome();
    expect(out).not.toContain("email");
    expect(out).not.toContain("relay register");
    expect(out).toContain("Only assistants in the KrewBot Mac app are reachable through the KrewBot relay");
    expect(out).not.toContain("krewbot://pair");
    await expect(t.host.call("pairing.create", {})).rejects.toThrow("set up Tailscale");
  });

  test("D176: with relay.url set it never links to the relay", async () => {
    await Bun.sleep(300);
    expect(relay.refused).toEqual([]);
    expect(relay.linked).toEqual([]);
    expect(await t.host.call("relay.status", {})).toMatchObject({ link: "off" });
  });
});
