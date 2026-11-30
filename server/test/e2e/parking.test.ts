// Parking on a real server (the cloud's D117–D121, D126, core/parking.ts), the clock moved by the test and the model a
// scripted fake: parked, the morning pass doesn't run; the person's first message runs the missed one and clears
// the park; the day-before notice reaches the devices as an alert (the normal push path), once.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { PARK_NOTICE } from "../../src/core/parking.ts";
import type { EventEnvelope } from "../../src/protocol/events.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
const at = (local: string) => localToInstant(local, tz);
let now = at("2026-11-09T07:05");

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ clock: () => now });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

test("D121: parked, the morning pass waits; the first message runs it and clears the park", async () => {
  const { parking, checkIn } = t.app.services;
  parking.upReported({ devices: 1, parkedSince: Math.floor(now / 1000) - 3600 });
  expect(parking.parked()).toBe(true);
  expect(await checkIn.tick()).toEqual({ ran: false, reason: "parked" });
  expect(t.fake.mainRequests).toHaveLength(0);

  now = at("2026-11-09T23:30"); // past the day's last slot: the missed pass runs anyway
  t.fake.enqueue({ text: "Here." }, { text: "Nothing urgent." });
  await t.host.call("messages.send", { chatId: t.mainChatId, text: "Hi, I'm back" });
  await until("the missed morning pass", () => t.fake.mainRequests.some((r) => r.lastUser.includes("This is the morning pass")), 30_000);
  expect(parking.parked()).toBe(false);
  expect(parking.lastUseAt()).toBe(Math.floor(now / 1000));
}, 60_000);

test("D120: the day-before notice goes to the devices as an alert, once per park date", async () => {
  const { parking } = t.app.services;
  const parksAt = Math.floor(now / 1000) + 86_400;
  parking.idleAnswered({ state: "suspending", parksAt, parkNoticeAt: parksAt - 86_400 });
  const alert = t.host.waitFor((e) => e.type === "alert" && e.title === PARK_NOTICE.title, 10_000);
  expect(parking.tick()).toBe(true);
  const a = (await alert) as Extract<EventEnvelope, { type: "alert" }>;
  expect(a).toMatchObject({ chatId: t.mainChatId, body: "Open KrewBot to keep them." });
  expect(parking.tick()).toBe(false);
});

test("D126: an app coming to the front (devices.opened) is a use; a reconnect's reads aren't", async () => {
  const { parking } = t.app.services;
  now += 3600_000;
  await t.host.call("server.info", {});
  await t.host.call("chats.list", {});
  expect(parking.lastUseAt()).not.toBe(Math.floor(now / 1000));
  parking.upReported({ devices: 1, parkedSince: Math.floor(now / 1000) - 60 });
  expect(parking.parked()).toBe(true);
  t.fake.enqueue({ text: "Morning." }, { text: "Nothing urgent." });
  expect(await t.host.call("devices.opened", {})).toEqual({ ok: true });
  expect(parking.lastUseAt()).toBe(Math.floor(now / 1000));
  expect(parking.parked()).toBe(false);
});
