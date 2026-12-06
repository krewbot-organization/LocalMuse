// The passcode is optional (decisions of 2026-11-12): setup finishes without one, the server's own machine
// changes settings as before, and another device is told to set one before a critical change.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { decodePairingLink, pairDevice } from "../../src/client/client.ts";
import { REAL_TOKEN, startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ configureModel: false });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

test("setup finishes without a passcode; another device's critical change is one tap, announced", async () => {
  await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
  t.fake.enqueue({ text: "Hi!" });
  const { info } = await t.host.call("setup.finish", {});
  expect(info.setupDone).toBe(true);
  expect(info.passcode).toEqual({ set: false, version: 0 });

  // The server's own machine: no passcode needed.
  await t.host.call("settings.setFullAccess", { enabled: false });
  const { link } = await t.host.call("pairing.create", {});
  const phone = await t.connect(t.baseUrl, (await pairDevice(t.baseUrl, decodePairingLink(link).code, "Test iPhone", "iphone")).token);
  // Another device: the passcode only locks the app now, so a critical change goes through (decision 12).
  expect((await phone.call("settings.setFullAccess", { enabled: true })).info.fullAccess).toBe(true);
  await phone.call("settings.setFullAccess", { enabled: false });
  phone.close();
}, 60_000);
