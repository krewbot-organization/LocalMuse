// The time zone the check-ins follow (when settings.json names none) is the one the owner's devices last sent. A hosted
// guest writing from another zone doesn't move the owner's check-ins; the owner travelling does. A zone saved from a
// guest's message before this rule is put right by the owner's next message. The real server on a fixed clock.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { kvSet } from "../../src/db/database.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const OWNER_ZONE = "America/New_York";
const AWAY_ZONE = "Europe/Berlin";
// 03:00 UTC: 22:00 the evening before in New York, 04:00 in Berlin. No slot is due in either.
const now = Date.UTC(2027, 2, 10, 3, 0);
let t: TestServer;
let guest: Awaited<ReturnType<TestServer["connect"]>>;
let chatId: string;

/** The one daily slot (08:00–09:00) in a zone, on 2027-03-10. */
const eightIn = (tz: string) => localToInstant("2027-03-10T08:00", tz);
const nextCheckIn = () => t.app.services.checkIn.nextDueAt();

async function say(who: typeof guest, timeZone: string) {
  await who.call("messages.send", { chatId, text: "hello", timeZone });
}

beforeAll(async () => {
  t = await startTestServer({ clock: () => now });
  const devices = t.app.services.devices as unknown as {
    addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string }>;
  };
  guest = await t.connect(t.baseUrl, (await devices.addDevice("Guest's iPhone", "iphone", false)).token);
  const account = t.app.services.account as unknown as {
    roleOf: (d: { name?: string }) => string | undefined;
    macAccount: (d: { name?: string }) => string;
  };
  account.roleOf = (d) => (d.name === "Guest's iPhone" ? "guest" : "owner");
  account.macAccount = (d) => (d.name === "Guest's iPhone" ? "guest-account" : "");
  await t.host.call("settings.setCheckIn", { enabled: true, startHour: 8, endHour: 9, everyHours: 1 });
  chatId = (await t.host.call("chats.create", { title: "zones" })).chat.id;
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

test("a guest's zone doesn't move the owner's check-ins; the owner's own does", async () => {
  await say(t.host, OWNER_ZONE);
  expect(nextCheckIn()).toBe(eightIn(OWNER_ZONE));
  await say(guest, AWAY_ZONE);
  expect(nextCheckIn()).toBe(eightIn(OWNER_ZONE));
  // The owner travels: the check-ins follow.
  await say(t.host, AWAY_ZONE);
  expect(nextCheckIn()).toBe(eightIn(AWAY_ZONE));
  await say(t.host, OWNER_ZONE);
  expect(nextCheckIn()).toBe(eightIn(OWNER_ZONE));
});

test("a zone saved from a guest's message earlier is put right by the owner's next message", async () => {
  kvSet(t.app.services.db, "user.lastTimeZone", AWAY_ZONE);
  expect(nextCheckIn()).toBe(eightIn(AWAY_ZONE));
  await say(t.host, OWNER_ZONE);
  expect(nextCheckIn()).toBe(eightIn(OWNER_ZONE));
});
