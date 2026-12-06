// `krewbot pair --valid` (2026-11-22): one code, and its relay ticket, that last longer than 5 minutes, for a QR
// left with someone who pairs later (an App Review). Made on the server itself only, at most 30 days, still once.
import { afterEach, expect, test } from "bun:test";
import { decodePairingLink, pairDevice } from "../../src/client/client.ts";
import { parseDuration } from "../../src/cli/welcome.ts";
import { kvSet } from "../../src/db/database.ts";
import { MAX_PAIRING_VALID_MS } from "../../src/devices/device-registry.ts";
import { cli } from "../support/cli.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
}, 30_000);

const HOURS_48 = 48 * 3_600_000;

/** A server with a relay route, so its links carry a ticket (as in pairing-route.test.ts). */
async function withRelay(): Promise<TestServer> {
  const s = await startTestServer({ onMac: false, configureModel: false, pairingLocalOnly: false, relayUrl: "wss://relay.invalid" });
  kvSet(s.app.services.db, "relay.registeredBy", "device");
  return s;
}

function ticketExp(link: string): number {
  const ticket = new URL(link).searchParams.get("t")!;
  return JSON.parse(Buffer.from(ticket.split(".")[1]!, "base64url").toString("utf8")).exp;
}

test("parseDuration: minutes, hours, days; anything else is undefined", () => {
  expect(parseDuration("30m")).toBe(30 * 60_000);
  expect(parseDuration("48h")).toBe(HOURS_48);
  expect(parseDuration("7d")).toBe(7 * 24 * 3_600_000);
  expect(parseDuration("30d")).toBe(MAX_PAIRING_VALID_MS);
  for (const bad of ["48", "h", "2w", "1.5h", "-3h", ""]) expect(parseDuration(bad)).toBeUndefined();
});

test("the host's code lasts what it asked, and so does its relay ticket", async () => {
  t = await withRelay();
  const before = Date.now();
  const { link, expiresAt } = await t.host.call("pairing.create", { validMs: HOURS_48 });
  expect(expiresAt).toBeGreaterThanOrEqual(before + HOURS_48);
  expect(expiresAt).toBeLessThan(before + HOURS_48 + 60_000);
  expect(ticketExp(link)).toBe(Math.floor(expiresAt / 1000));
  // Without it: 5 minutes, and the ticket 10.
  const short = await t.host.call("pairing.create", {});
  expect(short.expiresAt).toBeLessThan(Date.now() + 6 * 60_000);
});

test("it still works once", async () => {
  t = await startTestServer({ onMac: false, configureModel: false, relayUrl: "" });
  const { link } = await t.host.call("pairing.create", { validMs: HOURS_48 });
  const { code } = decodePairingLink(link);
  await pairDevice(t.baseUrl, code, "Review iPhone", "iphone");
  await expect(pairDevice(t.baseUrl, code, "Second iPhone", "iphone")).rejects.toThrow();
});

test("a paired Mac can't make one: only the server itself", async () => {
  t = await startTestServer({ onMac: false, configureModel: false, relayUrl: "" });
  const { link } = await t.host.call("pairing.create", {});
  const mac = await t.connect(t.baseUrl, (await pairDevice(t.baseUrl, decodePairingLink(link).code, "A Mac", "mac")).token);
  await expect(mac.call("pairing.create", { validMs: HOURS_48 })).rejects.toThrow("krewbot pair --valid");
  // Its ordinary codes still work.
  expect((await mac.call("pairing.create", {})).link).toStartWith("krewbot://pair");
});

test("at most 30 days", async () => {
  t = await startTestServer({ onMac: false, configureModel: false, relayUrl: "" });
  await expect(t.host.call("pairing.create", { validMs: MAX_PAIRING_VALID_MS + 1 })).rejects.toThrow("at most 30 days");
});

test("krewbot pair --valid prints one code until then and returns; a bad time is refused", async () => {
  t = await startTestServer({ onMac: false, configureModel: false, relayUrl: "" });
  const ok = await cli(t, ["pair", "--valid", "48h"]);
  expect(ok.code).toBe(0);
  expect(ok.out).toContain("krewbot://pair");
  expect(ok.out).toContain("It works once, until");
  expect(ok.out).toContain("ends it");
  // `--valid=48h` is the same: a code stored for 48 hours.
  t.app.services.db.query("DELETE FROM pairing_codes").run();
  const eq = await cli(t, ["pair", "--valid=48h"]);
  expect(eq.code).toBe(0);
  const row = t.app.services.db.query("SELECT MAX(expires_at) AS at FROM pairing_codes").get() as { at: number };
  expect(row.at).toBeGreaterThan(Date.now() + HOURS_48 - 60_000);
  // Never a quiet 5-minute code: a bare flag, a bad time, out of range (review of PR #9).
  for (const bad of [
    ["--valid"],
    ["--valid="],
    ["--valid", "2w"],
    ["--valid", "0m"],
    ["--valid", "31d"],
    ["--valid", "9".repeat(400) + "h"],
  ]) {
    const r = await cli(t, ["pair", ...bad]);
    expect(r.code).not.toBe(0);
    expect(r.err + r.out).toContain("--valid takes a time from 1m to 30d");
    expect(r.out).not.toContain("krewbot://pair");
  }
}, 60_000);
