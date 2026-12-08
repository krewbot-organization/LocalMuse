// Timer wakes on a hosted assistant (Cost 3, decided 2026-11-12): its own check-ins come a stable 0–60 min
// after each slot (user schedules stay on time), and every scheduled run tells the wake clock it finished,
// so a machine nobody has used lately sleeps a minute later. Only a person's actions count, not an app
// reconnecting and syncing. Real servers: one hosted (gateway.url set by
// its policy), one not; the wake clock records what it's told.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkInOffsetMs, HOSTED_CHECK_IN_SPREAD_MS } from "../../src/checkin/check-in.ts";
import { InProcessClock } from "../../src/core/wake-clock.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { cli } from "../support/cli.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone; // the check-in uses the server's own time zone
const at = (local: string) => localToInstant(local, TZ);
let now = at("2026-11-12T06:00");

class RecordingClock extends InProcessClock {
  runsDone = 0;
  userActions = 0;
  override scheduledRunDone(): void {
    this.runsDone++;
  }
  override userAction(): void {
    this.userActions++;
  }
}

let hosted: TestServer;
let plain: TestServer;
const clock = (t: TestServer) => t.app.services.clock as RecordingClock;

beforeAll(async () => {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-policy-"));
  const policyFile = join(dir, "policy.json");
  writeFileSync(policyFile, JSON.stringify({ enforced: { gateway: { url: "http://127.0.0.1:9/" } } }));
  const common = {
    onMac: false,
    clock: () => now,
    interfaces: { wakeClock: () => new RecordingClock() },
  };
  [hosted, plain] = await Promise.all([startTestServer({ ...common, policyFile }), startTestServer(common)]);
}, 60_000);
afterAll(async () => {
  await Promise.all([hosted?.stop(), plain?.stop()]);
}, 30_000);
beforeEach(async () => {
  now = at("2026-11-12T06:00");
  for (const t of [hosted, plain]) {
    t.fake.reset();
    await t.host.call("settings.setCheckIn", { enabled: true, startHour: 8, endHour: 20, everyHours: 4 });
  }
});

test("hosted, the check-in comes the assistant's stable offset after its slot; elsewhere on the slot", async () => {
  const { aid } = await hosted.host.call("relay.status", {});
  const offset = checkInOffsetMs(aid!);
  expect(plain.app.services.checkIn.nextDueAt()).toBe(at("2026-11-12T08:00"));
  expect(hosted.app.services.checkIn.nextDueAt()).toBe(at("2026-11-12T08:00") + offset);
  expect(clock(hosted).nextDue()).toEqual({ at: at("2026-11-12T08:00") + offset, owner: "check-in" });
});

test("a user's schedule fires on time, hosted too", () => {
  const s = hosted.app.services.schedules.create({
    kind: "reminder",
    title: "Call Sam",
    chatId: hosted.mainChatId,
    timeZone: TZ,
    when: { at: "2026-11-12T07:00" },
  });
  expect(s.nextRunAt).toBe(at("2026-11-12T07:00"));
  expect(clock(hosted).nextDue()).toEqual({ at: at("2026-11-12T07:00"), owner: "schedules" });
  hosted.app.services.schedules.delete(s.id);
});

test("a scheduled task's run and a check-in each tell the clock they finished", async () => {
  const c = clock(hosted);
  hosted.app.services.schedules.create({
    kind: "task",
    title: "Brief",
    prompt: "Summarize",
    chatId: hosted.mainChatId,
    timeZone: TZ,
    when: { at: "2026-11-12T07:00" },
  });
  now = at("2026-11-12T07:00");
  hosted.fake.enqueue(() => ({ text: "Done." }));
  let before = c.runsDone;
  await hosted.app.services.schedules.tick();
  expect(c.runsDone).toBe(before + 1);

  now = at("2026-11-12T08:00") + HOSTED_CHECK_IN_SPREAD_MS; // past any offset
  hosted.fake.enqueue(() => ({ text: "Nothing urgent." }));
  before = c.runsDone;
  const outcome = await hosted.app.services.checkIn.tick();
  expect(outcome.ran).toBe(true);
  expect(c.runsDone).toBe(before + 1);
  // Nothing due: no run, nothing told.
  before = c.runsDone;
  await hosted.app.services.schedules.tick();
  expect(c.runsDone).toBe(before);
}, 60_000);

test("an app reconnecting and syncing isn't a user action, nor is marking a chat read; sending a message is", async () => {
  const c = clock(hosted);
  // A hosted server takes no pairing codes (devices come through the gateway): add the Mac's device directly.
  const devices = hosted.app.services.devices as unknown as {
    addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string }>;
  };
  const { token } = await devices.addDevice("Alex's Mac", "mac", false);
  const chatId = hosted.mainChatId;
  hosted.app.services.chats.markRead(chatId); // earlier tests' runs left replies unread
  const before = c.userActions;
  const mac = await hosted.connect(hosted.baseUrl, token);
  try {
    // What the apps send by themselves on (re)connect (LocalMuseCore Session.synchronize and open screens).
    await mac.call("server.info", {});
    await mac.call("sync.since", { seq: 0 });
    await mac.call("chats.list", { includeArchived: true });
    await mac.call("approvals.list", {});
    await mac.call("devices.list", {});
    await mac.call("schedules.list", {});
    await mac.call("tracking.list", {});
    await mac.call("feed.list", {});
    await mac.call("relay.status", {});
    await mac.call("library.list", {});
    await mac.call("skills.list", {});
    await mac.call("vault.list", {});
    await mac.call("memory.get", { page: "memory" });
    await mac.call("messages.list", { chatId });
    await mac.call("chats.markRead", { chatId }); // an open chat with nothing unread
    expect(c.userActions).toBe(before);

    // A message arrives (a check-in's): an open chat marking it read on reconnect isn't a person either.
    hosted.app.services.chats.addMessage(chatId, "agent", [{ type: "text", text: "Heads up" }]);
    await mac.call("chats.markRead", { chatId });
    expect(c.userActions).toBe(before);

    hosted.fake.enqueue(() => ({ text: "Sure." }));
    await mac.call("messages.send", { chatId, text: "Thanks" });
    expect(c.userActions).toBe(before + 1);
  } finally {
    mac.close();
  }
}, 30_000);

test("hosted, a repeating schedule runs at most every 15 minutes; self-hosted has no such limit", () => {
  const every = (server: TestServer, cron: string) =>
    server.app.services.schedules.create({
      kind: "reminder",
      title: `Every ${cron}`,
      chatId: server.mainChatId,
      timeZone: "UTC",
      when: { cron },
    });
  expect(() => every(hosted, "*/5 * * * *")).toThrow("at most every 15 minutes");
  const ok = every(hosted, "*/15 * * * *");
  expect(() => hosted.app.services.schedules.update(ok.id, { when: { cron: "*/10 * * * *" } })).toThrow("at most every 15 minutes");
  hosted.app.services.schedules.delete(ok.id);
  plain.app.services.schedules.delete(every(plain, "*/5 * * * *").id);
});

test("hosted, the 15 minutes hold across all the schedules together; self-hosted has no such limit", () => {
  const make = (server: TestServer, title: string, when: { cron: string } | { at: string }) =>
    server.app.services.schedules.create({ kind: "reminder", title, chatId: server.mainChatId, timeZone: "UTC", when });
  const hourly = make(hosted, "Stretch", { cron: "0 * * * *" });
  expect(() => make(hosted, "Water", { cron: "10 * * * *" })).toThrow('10 minutes from "Stretch"');
  expect(() => make(hosted, "Same", { cron: "0 9 * * *" })).toThrow('at the same time as "Stretch"');
  expect(() => make(hosted, "Once", { at: "2026-11-12T09:05" })).toThrow("15 minutes apart, all of them together");
  const half = make(hosted, "Water", { cron: "30 * * * *" });
  expect(() => hosted.app.services.schedules.update(half.id, { when: { cron: "50 * * * *" } })).toThrow('10 minutes from "Stretch"');
  // Paused, it doesn't count; resumed, it's checked again.
  hosted.app.services.schedules.update(hourly.id, { paused: true });
  const close = make(hosted, "Close", { cron: "5 * * * *" });
  expect(() => hosted.app.services.schedules.update(hourly.id, { paused: false })).toThrow('5 minutes from "Close"');
  for (const s of [hourly, half, close]) hosted.app.services.schedules.delete(s.id);
  const a = make(plain, "A", { cron: "0 * * * *" });
  const b = make(plain, "B", { cron: "5 * * * *" });
  for (const s of [a, b]) plain.app.services.schedules.delete(s.id);
});

test("hosted, a repeating task less than 15 minutes after the previous scheduled run waits for the 15, then runs", async () => {
  const sch = hosted.app.services.schedules;
  const task = (title: string, cron: string) =>
    sch.create({ kind: "task", title, prompt: "Do it", chatId: hosted.mainChatId, timeZone: "UTC", when: { cron } });
  const first = task("First", "0 * * * *");
  const second = task("Second", "30 * * * *");
  // Carried over from self-hosting: 5 minutes after the first.
  hosted.app.services.db.query("UPDATE schedules SET spec = ? WHERE id = ?").run(JSON.stringify({ cron: "5 * * * *" }), second.id);
  now = Date.UTC(2026, 10, 12, 7, 0);
  hosted.app.services.db.query("UPDATE schedules SET next_run_at = ? WHERE id = ?").run(now, first.id);
  hosted.app.services.db.query("UPDATE schedules SET next_run_at = ? WHERE id = ?").run(now + 5 * 60_000, second.id);
  hosted.fake.enqueue(() => ({ text: "Done." }));
  await sch.tick();
  expect(sch.get(first.id).lastRunAt).toBe(now);
  now += 5 * 60_000;
  await sch.tick();
  // Delayed, not skipped: due again 15 minutes after the first one's run.
  const delayed = sch.get(second.id);
  expect(delayed.lastRunAt).toBeUndefined();
  expect(delayed.nextRunAt).toBe(Date.UTC(2026, 10, 12, 7, 15));
  now = Date.UTC(2026, 10, 12, 7, 15);
  hosted.fake.enqueue(() => ({ text: "Done." }));
  await sch.tick();
  expect(sch.get(second.id).lastRunAt).toBe(now);
  expect(sch.get(second.id).nextRunAt).toBe(Date.UTC(2026, 10, 12, 8, 5)); // then its own times again
  for (const s of [first, second]) sch.delete(s.id);
}, 30_000);

test("hosted, `krewbot pair` says devices are added from a paired Mac, and status never suggests it", async () => {
  const pair = await cli(hosted, ["pair"]);
  expect(pair.code).toBe(1);
  expect(pair.err.trim()).toBe(
    "On a hosted assistant, sign in with Apple on the new device, or use Devices → Add device on your iPhone or Mac.",
  );
  const status = await cli(hosted, ["status"]);
  expect(status.code).toBe(0);
  expect(status.out).not.toContain("krewbot pair");
}, 30_000);
