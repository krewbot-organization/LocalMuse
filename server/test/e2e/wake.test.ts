// What the server tells its WakeClock: when timed work is next due, and whether
// something is running. A server behind a gateway sleeps on exactly this, so each source of timed work is
// checked here in a real server: schedules, the check-in, approvals' reminders, and running turns.
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { InProcessClock } from "../../src/core/wake-clock.ts";
import { localToInstant } from "../../src/schedules/recurrence.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const TZ = Intl.DateTimeFormat().resolvedOptions().timeZone; // the check-in uses the server's own time zone
const at = (local: string) => localToInstant(local, TZ);
let now = at("2026-11-12T09:30");
let t: TestServer;
let noModel: TestServer;
const clock = (s: TestServer) => s.app.services.clock as InProcessClock;

beforeAll(async () => {
  [t, noModel] = await Promise.all([startTestServer({ clock: () => now }), startTestServer({ clock: () => now, configureModel: false })]);
}, 60_000);
afterAll(async () => {
  await Promise.all([t?.stop(), noModel?.stop()]);
}, 30_000);
beforeEach(async () => {
  now = at("2026-11-12T09:30");
  t.fake.reset();
  for (const s of t.app.services.schedules.list()) t.app.services.schedules.delete(s.id);
  await t.host.call("settings.setCheckIn", { enabled: false });
});

describe("the wake clock", () => {
  test("with nothing planned, nothing is due and nothing holds the machine", () => {
    expect(clock(t).nextDue()).toBeUndefined();
    expect(clock(t).busy()).toEqual([]);
  });

  test("a schedule is due at its next run", () => {
    const s = t.app.services.schedules.create({
      kind: "task",
      title: "Brief",
      prompt: "Summarize",
      chatId: t.mainChatId,
      timeZone: TZ,
      when: { at: "2026-11-12T15:00" },
    });
    expect(clock(t).nextDue()).toEqual({ at: s.nextRunAt!, owner: "schedules" });
  });

  test("the morning check-in holds the machine, then the ideas pass is due before the next check-in", async () => {
    await t.host.call("settings.setCheckIn", { enabled: true, startHour: 8, endHour: 20, everyHours: 4 });
    expect(clock(t).nextDue()).toEqual({ at: now, owner: "check-in" }); // the 08:00 slot hasn't run
    let held = false;
    const run = t.app.services.checkIn.tick().finally(() => (done = true));
    let done = false;
    while (!done && !held) {
      held = clock(t)
        .busy()
        .some((r) => r.startsWith("hidden run check-in"));
      await Bun.sleep(1);
    }
    expect(held).toBe(true);
    expect((await run).ran).toBe(true);
    expect(clock(t).busy()).toEqual([]);
    expect(clock(t).nextDue()).toEqual({ at: now, owner: "ideas pass" });
    t.fake.enqueue({ text: "No new ideas today." });
    expect(await t.app.services.ideasPass.tick()).toEqual({ ran: true, ok: true, added: 0 });
    expect(clock(t).nextDue()).toEqual({ at: at("2026-11-12T12:00"), owner: "check-in" });
    now = at("2026-11-12T19:00"); // past the last slot (16:00) … its interval runs to 20:00
    expect(clock(t).nextDue()!.at).toBe(now);
    await t.app.services.checkIn.tick();
    expect(clock(t).nextDue()).toEqual({ at: at("2026-11-13T08:00"), owner: "check-in" }); // tomorrow's first
  }, 60_000);

  test("a check-in that can't run (no model yet) never keeps the machine up", async () => {
    await noModel.host.call("settings.setCheckIn", { enabled: true, startHour: 8, endHour: 20, everyHours: 4 });
    expect(clock(noModel).nextDue()).toBeUndefined();
  });

  test("a waiting approval is due at its 4-hour reminder", () => {
    const a = t.app.services.approvals.queue(t.mainChatId, "mail_send", `wake-${Date.now()}`, "Send the report");
    const due = clock(t).nextDue()!;
    expect(due).toEqual({ at: a.createdAt + 4 * 3600_000, owner: "approvals" });
    t.app.services.approvals.expire("test over", (_tool, key) => key.startsWith("wake-"));
    expect(clock(t).nextDue()).toBeUndefined();
  });

  test("a running turn holds the machine until the chat is idle; its open engine until that closes", async () => {
    t.fake.enqueue({ text: "A slow answer that takes a while to stream out completely.", chunkDelayMs: 40 });
    await t.host.call("messages.send", { chatId: t.mainChatId, text: "hi" });
    expect(clock(t).busy()).toContain(`turn in ${t.mainChatId}`);
    await t.app.services.turns.idle(t.mainChatId);
    expect(clock(t).busy()).toEqual([`chat ${t.mainChatId} open`]);
  }, 60_000);
});

describe("goodnight (a hosted machine about to be suspended)", () => {
  test('every connected device is told {t:"sleeping"}, then its connection ends (WebSockets too)', async () => {
    let goodnight: (() => Promise<void>) | undefined;
    const s = await startTestServer({
      interfaces: {
        wakeClock: (d) => {
          goodnight = d.goodnight;
          return new InProcessClock();
        },
      },
    });
    try {
      await goodnight!();
      for (const end = Date.now() + 5000; s.host.closeCode === undefined && Date.now() < end;) await Bun.sleep(20);
      expect(s.host.sleeping).toBe(true);
      expect(s.host.closeCode).toBe(1000);
    } finally {
      await s.stop();
    }
  }, 60_000);
});
