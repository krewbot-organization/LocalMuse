// A model provider's limit doesn't leave a hosted machine asleep for good. While the limit holds the background passes
// wait, but the check-in still says when it's next due (the first slot once the limit lifts), so the idle hand-over
// carries a wake time; and it still does when the limit holds again at that wake. Off, no model or parked: nothing.
// A real hosted server (gateway.url set by its policy) on a moved clock; the scripted model refuses as Anthropic does.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkInOffsetMs } from "../../src/checkin/check-in.ts";
import { InProcessClock } from "../../src/core/wake-clock.ts";
import { kvSet } from "../../src/db/database.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone; // the check-in uses the server's own time zone
const at = (local: string) => localToInstant(local, TZ);
let now = at("2027-11-12T09:00");
let t: TestServer;
const clock = () => t.app.services.clock as InProcessClock;

/** What Anthropic answers a plan past its limit, lifting at `until`. */
const refusal = (until: number) => {
  const s = String(Math.floor(until / 1000));
  return {
    status: 429,
    headers: {
      "anthropic-ratelimit-unified-status": "rejected",
      "anthropic-ratelimit-unified-reset": s,
      "anthropic-ratelimit-unified-representative-claim": "five_hour",
      "anthropic-ratelimit-unified-5h-status": "rejected",
      "anthropic-ratelimit-unified-5h-reset": s,
    },
    body: { type: "error", error: { type: "rate_limit_error", message: "This request would exceed your account's rate limit." } },
  };
};

/** A message the provider refuses for its limit; resolves once the limit card is shown. */
async function refused(until: number) {
  t.fake.route = () => ({ refuse: refusal(until) });
  const { chat } = await t.host.call("chats.create", { title: "hi" });
  await t.host.call("messages.send", { chatId: chat.id, text: "hi" });
  await t.host.waitFor(
    (e) =>
      e.type === "message.upserted" &&
      e.message.chatId === chat.id &&
      e.message.parts.some((p) => p.type === "card" && p.card === "model_limit"),
    90_000,
  );
  t.fake.route = undefined;
}

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-policy-"));
  const policyFile = join(dir, "policy.json");
  writeFileSync(policyFile, JSON.stringify({ enforced: { gateway: { url: "http://127.0.0.1:9/" } } }));
  t = await startTestServer({ onMac: false, policyFile, clock: () => now, interfaces: { wakeClock: () => new InProcessClock() } });
  await t.host.call("settings.setCheckIn", { enabled: true, startHour: 8, endHour: 20, everyHours: 4 });
}, 60_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

test("refused for a limit, idle: the hand-over carries a due time; and still does when the limit holds at that wake", async () => {
  const { aid } = await t.host.call("relay.status", {});
  const offset = checkInOffsetMs(aid!);
  // 09:00, the 08:00 slot already handled: the next is 12:00.
  kvSet(t.app.services.db, "checkIn.lastSlot", String(at("2027-11-12T08:00")));
  expect(clock().nextDue()?.at).toBe(at("2027-11-12T12:00") + offset);

  // Refused until 14:30: the 12:00 slot is still within its interval then, so the check-in is due when the limit lifts.
  const lifts = at("2027-11-12T14:30");
  await refused(lifts);
  expect(await t.app.services.checkIn.runMissedMorning()).toEqual({ ran: false, reason: "no_model" });
  expect(t.app.services.checkIn.nextDueAt()).toBe(lifts);
  expect(clock().nextDue()).toEqual({ at: lifts, owner: "check-in" });

  // Woken then, refused again until tomorrow 07:00: the next wake is tomorrow's first slot.
  now = lifts;
  await refused(at("2027-11-13T07:00"));
  expect(clock().nextDue()).toEqual({ at: at("2027-11-13T08:00") + offset, owner: "check-in" });

  // Today's ideas pass, not yet run after today's check-in: due when the limit lifts, if that's still today; else the
  // next day's check-in comes first.
  const day = new Intl.DateTimeFormat("en-CA", { timeZone: TZ }).format(now);
  kvSet(t.app.services.db, "checkIn.lastDay", day);
  kvSet(t.app.services.db, "ideas.lastDay", "2027-11-11");
  expect(t.app.services.ideasPass.nextDueAt()).toBeUndefined();
  await refused(at("2027-11-12T18:00"));
  expect(t.app.services.ideasPass.nextDueAt()).toBe(at("2027-11-12T18:00"));

  // The memory pass, refused meanwhile, is tried again once the limit lifts (not at the next message).
  const pass = t.app.services.memoryPass! as unknown as { timer?: ReturnType<typeof setTimeout>; run(): Promise<void> };
  clearTimeout(pass.timer); // the one each turn sets
  pass.timer = undefined;
  await pass.run();
  expect(pass.timer).toBeDefined();

  // Check-ins off: nothing to wake for, limit or not.
  await t.host.call("settings.setCheckIn", { enabled: false, startHour: 8, endHour: 20, everyHours: 4 });
  expect(t.app.services.checkIn.nextDueAt()).toBeUndefined();
  expect(t.app.services.ideasPass.nextDueAt()).toBeUndefined();
}, 240_000);
