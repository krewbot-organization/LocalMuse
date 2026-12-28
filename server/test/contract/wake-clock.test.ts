// Every WakeClock in this repo against the shared contract, and the gateway clock's own hand-over.
import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { DUE_SOON_MS, GatewayClock, handOverLog, InProcessClock, isUserAction } from "../../src/core/wake-clock.ts";
import { luhn, maskSecrets } from "../../src/telemetry/mask.ts";
import { Gateway } from "../../src/relay/gateway.ts";
import { generateIdentity, verify, type Identity, type Kind } from "../../src/relay/signed.ts";
import { until } from "../support/wait.ts";
import { wakeClockContract } from "./wake-clock.contract.ts";

let identity: Identity;
let gateway: ReturnType<typeof Bun.serve>;
let answer = 202;
/** The idle hand-overs the gateway got; heartbeats are counted apart. */
const received: Record<string, unknown>[] = [];
const heartbeats: Record<string, unknown>[] = [];

beforeAll(async () => {
  identity = await generateIdentity();
  gateway = Bun.serve({
    port: 0,
    async fetch(req) {
      const kind = `lm-${new URL(req.url).pathname.split("/").pop()}` as Kind;
      const { jws } = (await req.json()) as { jws: string };
      const { claims } = await verify(kind, jws, { now: Math.floor(Date.now() / 1000), id: identity.id });
      if (kind === "lm-heartbeat") return (heartbeats.push(claims), Response.json({}));
      received.push(claims);
      return new Response(null, { status: answer });
    },
  });
});
afterAll(() => void gateway.stop(true));
// A failed test's clock must not beat into the next one.
const clocks: GatewayClock[] = [];
afterEach(() => clocks.splice(0).forEach((c) => c.stop()));

function gatewayClock(
  idleMs = 60_000,
  extra: Partial<ConstructorParameters<typeof GatewayClock>[0]> = {},
  fetch?: typeof globalThis.fetch,
  generation = 7,
) {
  const link = { up: true, starts: 0, start: () => ((link.up = true), link.starts++), stop: () => (link.up = false) };
  // The tests below that aren't about the empty window set it to the idle window, so nobody connected
  // behaves as before.
  const clock = new GatewayClock({
    gateway: new Gateway({ identity, url: () => `http://localhost:${gateway.port}`, generation, fetch }),
    link,
    idleMs: () => idleMs,
    emptyMs: idleMs,
    flush: async () => {}, // the real sync(2) is flushAll's own test
    ...extra,
  });
  clocks.push(clock);
  return { clock, link };
}

describe("WakeClock", () => {
  wakeClockContract("in-process (the server's own timers)", async () => {
    const clock = new InProcessClock();
    return { clock, observed: () => ({ nextDue: clock.nextDue()?.at, busy: clock.busy().length > 0 }) };
  });
  wakeClockContract("gateway (a hosted machine)", async () => {
    const { clock } = gatewayClock();
    return { clock, observed: () => ({ nextDue: clock.nextDue()?.at, busy: clock.busy().length > 0 }) };
  });
});

describe("the gateway clock", () => {
  test("idle for the window: closes the relay link, then asks the gateway to suspend it with its next due time", async () => {
    received.length = 0;
    answer = 202;
    const { clock, link } = gatewayClock(100);
    const due = Date.now() + 3_600_000;
    clock.register("schedules", () => due);
    clock.start();
    await Bun.sleep(300);
    expect(link.up).toBe(false);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ aid: identity.id, generation: 7, nextDueAt: Math.ceil(due / 1000), nextUserDueAt: null });
    expect(received[0]!.nonce).toBeString();
    expect(clock.asleep).toBe(true);
    clock.stop();
  });

  test("before asking, it says goodnight to the connected devices (after closing the link, so none come back meanwhile)", async () => {
    received.length = 0;
    answer = 202;
    const order: string[] = [];
    const { clock, link } = gatewayClock(100, {
      goodnight: async () => {
        order.push(`goodnight (link ${link.up ? "up" : "down"}, asked ${received.length})`);
      },
    });
    clock.start();
    await Bun.sleep(300);
    expect(order).toEqual(["goodnight (link down, asked 0)"]);
    expect(received).toHaveLength(1);
    clock.stop();
  });

  /** A database check that runs until it's stopped, reporting `busy` then (as maintainDatabase does). */
  function stoppableCheck() {
    const seen = { started: 0, stopped: 0, linkUp: [] as boolean[] };
    const report = {
      checkId: crypto.randomUUID(),
      result: "busy" as const,
      sizeBytes: 1,
      availableBytes: 1,
      reusableBytes: 0,
      reclaimedBytes: 0,
      durationMs: 1,
    };
    const maintenance = ({ signal }: { signal: AbortSignal }) =>
      new Promise<typeof report>((resolve) => {
        seen.started++;
        signal.addEventListener("abort", () => (seen.stopped++, resolve(report)), { once: true });
      });
    return { seen, maintenance };
  }

  for (const [what, act] of [
    ["a person's action", (c: GatewayClock) => c.userAction()],
    ["any request from a device", (c: GatewayClock) => c.activity()],
    ["a device connecting", (c: GatewayClock) => c.devicesConnected(1)],
    ["work starting (a due task holds the machine)", (c: GatewayClock) => void c.hold("a scheduled task")],
  ] as const) {
    test(`the database check runs with the relay link still up, and ${what} stops it at once: no hand-over`, async () => {
      received.length = 0;
      answer = 202;
      const { seen, maintenance } = stoppableCheck();
      const { clock, link } = gatewayClock(100, { maintenance });
      clock.start();
      await until("the check", () => seen.started === 1);
      expect(link.up).toBe(true);
      act(clock);
      expect(seen.stopped).toBe(1);
      await Bun.sleep(50);
      expect(received).toHaveLength(0);
      expect(link.up).toBe(true);
      expect(clock.asleep).toBe(false);
      clock.stop();
    });
  }

  test("the gateway asking for the hand-over now stops the check, and the hand-over goes on with its report", async () => {
    received.length = 0;
    answer = 202;
    const { seen, maintenance } = stoppableCheck();
    const { clock, link } = gatewayClock(100, { maintenance });
    clock.start();
    await until("the check", () => seen.started === 1);
    clock.handOverNow();
    await until("the hand-over", () => received.length === 1);
    expect(seen.stopped).toBe(1);
    expect(link.up).toBe(false);
    expect(received[0]!.compaction).toMatchObject({ result: "busy" });
    clock.stop();
  });

  test("no check when work is due within DUE_SOON_MS of the hand-over; otherwise it's told when that work is due", async () => {
    received.length = 0;
    answer = 202;
    const calls: (number | undefined)[] = [];
    const due = Date.now() + 3_600_000;
    const { clock } = gatewayClock(100, {
      maintenance: async ({ until }) => (calls.push(until), undefined),
    });
    clock.register("schedules", () => due);
    clock.start();
    await until("the hand-over", () => received.length === 1);
    expect(calls).toEqual([due - DUE_SOON_MS]);
    clock.stop();
  });

  test("the files are flushed to disk before the hand-over (a suspended Machine may be stopped unwritten)", async () => {
    received.length = 0;
    answer = 202;
    const order: string[] = [];
    const { clock } = gatewayClock(100, {
      goodnight: async () => void order.push("goodnight"),
      flush: async () => void order.push(`flush (asked ${received.length})`),
    });
    clock.start();
    await Bun.sleep(300);
    expect(order).toEqual(["goodnight", "flush (asked 0)"]);
    expect(received).toHaveLength(1);
    clock.stop();
  });

  test("a goodnight that fails doesn't keep it up", async () => {
    received.length = 0;
    answer = 202;
    const { clock } = gatewayClock(100, { goodnight: () => Promise.reject(new Error("a channel broke")) });
    clock.start();
    await Bun.sleep(300);
    expect(received).toHaveLength(1);
    expect(clock.asleep).toBe(true);
    clock.stop();
  });

  test("anything running keeps it up; the window starts again once it's released", async () => {
    received.length = 0;
    answer = 202;
    const { clock, link } = gatewayClock(150);
    clock.start();
    const release = clock.hold("turn");
    await Bun.sleep(300);
    expect(received).toHaveLength(0);
    expect(link.up).toBe(true);
    release();
    await Bun.sleep(100);
    expect(received).toHaveLength(0); // the window restarted at the release
    await Bun.sleep(200);
    expect(received).toHaveLength(1);
    clock.stop();
  });

  test("the gateway not taking it: the link comes back and it tries again after another window", async () => {
    received.length = 0;
    answer = 500;
    const { clock, link } = gatewayClock(100);
    clock.start();
    await Bun.sleep(250);
    expect(received.length).toBeGreaterThanOrEqual(1);
    expect(link.up).toBe(true);
    expect(link.starts).toBeGreaterThanOrEqual(1);
    expect(clock.asleep).toBe(false);
    await Bun.sleep(150);
    expect(received.length).toBeGreaterThanOrEqual(2);
    clock.stop();
  });

  test("resumed after the suspend (the clock jumped): relinks to the relay and starts the idle window again", async () => {
    received.length = 0;
    answer = 202;
    let skew = 0;
    const { clock, link } = gatewayClock(100, { now: () => Date.now() + skew, resumeCheckMs: 20, resumeJumpMs: 500 });
    clock.start();
    await Bun.sleep(250);
    expect(clock.asleep).toBe(true);
    expect(link.up).toBe(false);
    await Bun.sleep(100);
    expect(link.up).toBe(false); // ticking normally: still asleep
    skew = 3_600_000; // frozen for an hour, now running again
    await Bun.sleep(60);
    expect(link.up).toBe(true);
    expect(clock.asleep).toBe(false);
    await Bun.sleep(200);
    expect(received.length).toBeGreaterThanOrEqual(2); // the idle window ran again
    clock.stop();
  });

  test("a short freeze after the hand-over (a knock right after the suspend) is a resume too; while up it isn't", async () => {
    received.length = 0;
    answer = 202;
    let skew = 0;
    const { clock, link } = gatewayClock(100, {
      now: () => Date.now() + skew,
      resumeCheckMs: 20,
      resumeJumpMs: 5000,
      resumeJumpAsleepMs: 500,
    });
    clock.start();
    await Bun.sleep(250);
    expect(clock.asleep).toBe(true);
    skew = 2000; // frozen 2 s: under the jump that counts while up
    await Bun.sleep(60);
    expect(link.up).toBe(true);
    expect(clock.asleep).toBe(false);
    skew = 4000; // 2 s more while up: not a resume
    await Bun.sleep(60);
    expect(link.starts).toBe(1);
    clock.stop();
  });

  test("work starting while it asks: once the gateway took it, the suspend is coming, so it still watches for the resume", async () => {
    received.length = 0;
    answer = 202;
    let skew = 0;
    const ref: { clock?: GatewayClock } = {};
    const { clock, link } = gatewayClock(100, { now: () => Date.now() + skew, resumeCheckMs: 20, resumeJumpMs: 500 }, (async () => {
      ref.clock!.hold("turn"); // a connected phone's turn, mid-hand-over
      return new Response(null, { status: 202 });
    }) as unknown as typeof fetch);
    ref.clock = clock;
    clock.start();
    await Bun.sleep(250);
    expect(link.up).toBe(false); // not relinked: the machine is about to freeze
    expect(link.starts).toBe(0);
    skew = 3_600_000;
    await Bun.sleep(60);
    expect(link.up).toBe(true); // resumed: relinked
    clock.stop();
  });

  test("a freeze while linked (the suspend landing after the still-awake relink): the link is made afresh, not trusted", async () => {
    received.length = 0;
    answer = 202;
    let skew = 0;
    let stops = 0;
    const { clock, link } = gatewayClock(100, { now: () => Date.now() + skew, resumeCheckMs: 20, resumeJumpMs: 5000, stillAwakeMs: 150 });
    clock.start();
    await Bun.sleep(170); // handed over at 100 ms
    expect(clock.asleep).toBe(true);
    clock.hold("turn"); // work that started as the gateway took it
    await Bun.sleep(250); // relinked as never suspended at ~250 ms; the turn keeps it up and linked
    expect(link.starts).toBe(1);
    expect(link.up).toBe(true);
    const starts = link.starts;
    const stop = link.stop;
    link.stop = () => (stops++, stop());
    skew = 3_600_000;
    await Bun.sleep(60);
    expect(stops).toBe(1);
    expect(link.starts).toBe(starts + 1);
    expect(link.up).toBe(true);
    clock.stop();
  });

  test("a stall with no hand-over (the CPU starved, not suspended) keeps the relay link and the devices on it (Dough, 2026-12-03)", async () => {
    received.length = 0;
    answer = 202;
    let skew = 0;
    let stops = 0;
    const { clock, link } = gatewayClock(60_000, { now: () => Date.now() + skew, resumeCheckMs: 20, resumeJumpMs: 500 });
    const stop = link.stop;
    link.stop = () => (stops++, stop());
    clock.start();
    await Bun.sleep(60);
    for (const s of [6_000, 12_000, 30_000]) {
      skew = s; // the server froze s ms, again and again
      await Bun.sleep(60);
    }
    expect(stops).toBe(0);
    expect(link.starts).toBe(0);
    expect(received).toHaveLength(0);
    clock.stop();
  });

  test("never suspended after the hand-over: relinks after stillAwakeMs", async () => {
    received.length = 0;
    answer = 202;
    const { clock, link } = gatewayClock(100, { resumeCheckMs: 20, stillAwakeMs: 200 });
    clock.start();
    await Bun.sleep(180);
    expect(link.up).toBe(false);
    expect(link.starts).toBe(0);
    await Bun.sleep(250);
    expect(link.starts).toBeGreaterThanOrEqual(1); // relinked (then the idle window runs again)
    clock.stop();
  });

  test("after a scheduled run with no recent user action it asks after the short window, not the idle window", async () => {
    received.length = 0;
    answer = 202;
    // Its own generation: an earlier test's clock may still have an ask on its way on a slow machine (CI).
    const { clock } = gatewayClock(60_000, { afterRunMs: 100 }, undefined, 8);
    clock.start();
    const release = clock.hold("hidden run check-in");
    release();
    clock.scheduledRunDone();
    await Bun.sleep(250);
    expect(received.filter((r) => r.generation === 8)).toHaveLength(1);
    expect(clock.asleep).toBe(true);
    clock.stop();
  });

  test("a user action within the idle window before the run ends: the usual idle window", async () => {
    received.length = 0;
    answer = 202;
    const { clock } = gatewayClock(60_000, { afterRunMs: 100 });
    clock.start();
    clock.userAction();
    clock.scheduledRunDone();
    await Bun.sleep(250);
    expect(received).toHaveLength(0);
    clock.stop();
  });

  test("a user action longer ago than the idle window doesn't count: the short window", async () => {
    received.length = 0;
    answer = 202;
    let skew = 0;
    const { clock } = gatewayClock(60_000, { afterRunMs: 100, now: () => Date.now() + skew, resumeJumpMs: 3_600_000 });
    clock.start();
    clock.userAction();
    skew = 61_000;
    clock.scheduledRunDone();
    await Bun.sleep(250);
    expect(received).toHaveLength(1);
    clock.stop();
  });

  test("a user action during the short window brings back the usual window, counted from the action", async () => {
    received.length = 0;
    answer = 202;
    const { clock } = gatewayClock(300, { afterRunMs: 150 });
    clock.start();
    clock.scheduledRunDone();
    await Bun.sleep(80);
    clock.userAction();
    await Bun.sleep(200); // past the short window
    expect(received).toHaveLength(0);
    await Bun.sleep(250); // past the usual window from the action
    expect(received).toHaveLength(1);
    clock.stop();
  });

  test("every user action starts the idle window again, not only after a run", async () => {
    received.length = 0;
    answer = 202;
    const { clock } = gatewayClock(200);
    clock.start();
    for (let i = 0; i < 4; i++) {
      await Bun.sleep(100);
      clock.userAction(); // each one pushes the hand-over back by the whole window
    }
    expect(received).toHaveLength(0);
    await Bun.sleep(300);
    expect(received).toHaveLength(1);
    clock.stop();
  });

  test("Nobody connected and no recent action: the short empty window; a device connected: the idle window", async () => {
    received.length = 0;
    answer = 202;
    const { clock } = gatewayClock(400, { emptyMs: 100 });
    clock.start();
    clock.devicesConnected(1); // a knock: the phone is connected
    await Bun.sleep(200);
    expect(received).toHaveLength(0);
    clock.devicesConnected(0); // it left again at once
    await Bun.sleep(200);
    expect(received).toHaveLength(1);
    clock.stop();
  });

  test("A person's action, then the device goes: the rest of that action's idle window still applies", async () => {
    received.length = 0;
    answer = 202;
    const { clock } = gatewayClock(400, { emptyMs: 100 });
    clock.start();
    clock.devicesConnected(1);
    clock.userAction();
    clock.devicesConnected(0);
    await Bun.sleep(250); // past the empty window, inside the action's
    expect(received).toHaveLength(0);
    await Bun.sleep(300);
    expect(received).toHaveLength(1);
    clock.stop();
  });

  test("Work running keeps it up with nobody connected; the empty window starts once it's released", async () => {
    received.length = 0;
    answer = 202;
    const { clock } = gatewayClock(400, { emptyMs: 100 });
    clock.start();
    const release = clock.hold("turn");
    await Bun.sleep(200);
    expect(received).toHaveLength(0);
    release();
    await Bun.sleep(200);
    expect(received).toHaveLength(1);
    clock.stop();
  });

  test("more work due now after a run (the news pass after the morning check-in): the usual window, so it runs first", async () => {
    received.length = 0;
    answer = 202;
    const { clock } = gatewayClock(60_000, { afterRunMs: 100 });
    clock.register("news pass", () => Date.now() - 1);
    clock.start();
    clock.scheduledRunDone();
    await Bun.sleep(250);
    expect(received).toHaveLength(0);
    clock.stop();
  });

  test("work due within DUE_SOON_MS isn't handed over for (the wake would land mid-suspend); an owner that never runs it, only once", async () => {
    received.length = 0;
    answer = 202;
    const { clock, link } = gatewayClock(100);
    const due = Date.now() + 1000;
    clock.register("check-in", () => due); // never runs its work: the due time stays
    clock.start();
    await Bun.sleep(150);
    expect(received).toHaveLength(0);
    expect(link.up).toBe(true);
    await Bun.sleep(150);
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({ nextDueAt: Math.ceil(due / 1000) });
    clock.stop();
  });

  test("a resume sends a heartbeat at once, not when the beat frozen with the machine comes round", async () => {
    heartbeats.length = 0;
    answer = 202;
    let skew = 0;
    const { clock } = gatewayClock(100, { heartbeatMs: 60_000, now: () => Date.now() + skew, resumeCheckMs: 20, resumeJumpMs: 500 });
    clock.start();
    await Bun.sleep(250);
    expect(clock.asleep).toBe(true); // handed over
    expect(heartbeats).toHaveLength(0);
    skew = 3_600_000;
    await Bun.sleep(100);
    expect(heartbeats).toHaveLength(1);
    clock.stop();
  });

  test("a heartbeat says busy while work holds the machine, and nothing once it's released", async () => {
    heartbeats.length = 0;
    const { clock } = gatewayClock(60_000, { heartbeatMs: 30 });
    const release = clock.hold("a turn");
    clock.start();
    await until("a busy heartbeat", () => heartbeats.at(-1)?.busy === true);
    release();
    // One sent before the release may still be on its way.
    await until("one that says nothing of it", () => heartbeats.at(-1)?.busy === undefined);
    heartbeats.length = 0;
    await until("the next ones", () => heartbeats.length >= 2);
    expect(heartbeats.every((h) => h.busy === undefined)).toBe(true);
    clock.stop();
  });

  test("the short window is for one sleep: after a resume the usual window applies again", async () => {
    received.length = 0;
    answer = 202;
    let skew = 0;
    const { clock } = gatewayClock(300, {
      afterRunMs: 50,
      now: () => Date.now() + skew,
      resumeCheckMs: 20,
      resumeJumpMs: 500,
    });
    clock.start();
    clock.scheduledRunDone();
    await Bun.sleep(150);
    expect(received).toHaveLength(1);
    skew = 3_600_000; // resumed
    await Bun.sleep(150);
    expect(clock.asleep).toBe(false);
    expect(received).toHaveLength(1); // the usual 300 ms window, not 50 ms
    clock.stop();
  });

  test("the hand-over names the next due time of anything, and apart the next of the person's own tasks (nextUserDueAt)", async () => {
    received.length = 0;
    answer = 202;
    const { clock } = gatewayClock(100);
    const checkIn = Date.now() + 600_000;
    const task = Date.now() + 3_600_000;
    clock.register("check-in", () => checkIn);
    clock.register("schedules", () => task, { user: true });
    expect(clock.nextDue()).toEqual({ at: checkIn, owner: "check-in" });
    expect(clock.nextDue({ user: true })).toEqual({ at: task, owner: "schedules" });
    clock.start();
    await Bun.sleep(300);
    expect(received[0]).toMatchObject({ nextDueAt: Math.ceil(checkIn / 1000), nextUserDueAt: Math.ceil(task / 1000) });
    clock.stop();
  });

  test("a heartbeat each interval while up, none while handed over; a resume sends one (no backlog) and the up report", async () => {
    received.length = 0;
    heartbeats.length = 0;
    answer = 202;
    let skew = 0;
    let resumed = 0;
    const { clock } = gatewayClock(250, {
      heartbeatMs: 60,
      now: () => Date.now() + skew,
      resumeCheckMs: 20,
      resumeJumpMs: 5000,
      stillAwakeMs: 60_000,
      resumed: () => resumed++,
    });
    clock.start();
    await Bun.sleep(220);
    const up = heartbeats.length;
    expect(up).toBeGreaterThanOrEqual(2);
    expect(heartbeats[0]).toMatchObject({ aid: identity.id, generation: 7 });
    expect(heartbeats[0]).not.toHaveProperty("nonce");
    const iats = heartbeats.map((h) => h.iat as number);
    expect(iats).toEqual([...new Set(iats)].sort((a, b) => a - b)); // each newer than the last
    await Bun.sleep(200); // handed over at 250 ms
    expect(clock.asleep).toBe(true);
    const atSleep = heartbeats.length;
    await Bun.sleep(200);
    expect(heartbeats.length).toBe(atSleep);
    skew = 3_600_000; // resumed after an hour: the up report, and heartbeats again at their pace
    await Bun.sleep(100);
    expect(resumed).toBe(1);
    expect(heartbeats.length - atSleep).toBeLessThanOrEqual(2);
    clock.stop();
  });

  test("a gateway that refuses this machine (another generation) gets nothing more", async () => {
    received.length = 0;
    const calls: string[] = [];
    const g = new Gateway({
      identity,
      url: () => "http://gateway.internal",
      generation: 3,
      fetch: (async (url: URL) => {
        calls.push(url.pathname);
        return Response.json({ error: "stale_generation" }, { status: 409 });
      }) as unknown as typeof fetch,
    });
    expect(await g.send("lm-heartbeat")).toEqual({ ok: false, error: "stale_generation" });
    expect(await g.send("lm-idle", { nextDueAt: null, nextUserDueAt: null })).toEqual({ ok: false, error: "stale_generation" });
    expect(calls).toEqual(["/v1/vm/heartbeat"]);
  });

  test("a machine another generation replaced stops its relay link and idle clock (Bug 6)", async () => {
    const answers: string[] = [];
    const fetch = (async (url: URL) => {
      answers.push(url.pathname);
      return Response.json({ error: "stale_generation" }, { status: 409 });
    }) as unknown as typeof globalThis.fetch;
    let goodnights = 0;
    // The heartbeat hears it first: no hand-over, no goodnight, no relink afterwards.
    const { clock, link } = gatewayClock(150, { heartbeatMs: 40, goodnight: async () => void goodnights++ }, fetch);
    clock.start();
    await Bun.sleep(400);
    expect(answers).toEqual(["/v1/vm/heartbeat"]);
    expect(link.up).toBe(false);
    expect(link.starts).toBe(0);
    expect(goodnights).toBe(0);
    clock.stop();

    // The hand-over hears it: the link stays closed, and no window starts again.
    answers.length = 0;
    const idle = gatewayClock(60, { heartbeatMs: 60_000, goodnight: async () => void goodnights++ }, fetch);
    idle.clock.start();
    await Bun.sleep(400);
    expect(answers).toEqual(["/v1/vm/idle"]);
    expect(goodnights).toBe(1);
    expect(idle.link.up).toBe(false);
    expect(idle.link.starts).toBe(0);
    idle.clock.stop();
  });

  test("a replayed nonce or a stale signature is sent again at once, fresh; a gateway failure isn't", async () => {
    const answers = [
      Response.json({ error: "replayed" }, { status: 409 }),
      Response.json({ state: "suspending" }, { status: 202 }),
      Response.json({ error: "bad_signature" }, { status: 403 }),
      Response.json({ error: "bad_signature" }, { status: 403 }),
      Response.json({ error: "internal" }, { status: 500 }),
    ];
    const sent: Record<string, unknown>[] = [];
    const g = new Gateway({
      identity,
      url: () => "http://gateway.internal",
      generation: 3,
      fetch: (async (_url: URL, init: RequestInit) => {
        sent.push((await verify("lm-idle", JSON.parse(String(init.body)).jws, { now: Math.floor(Date.now() / 1000) })).claims);
        return answers.shift()!;
      }) as unknown as typeof fetch,
    });
    const idle = { nextDueAt: null, nextUserDueAt: null };
    expect(await g.send("lm-idle", idle)).toEqual({ ok: true, body: { state: "suspending" } });
    expect(sent[1]!.nonce).not.toBe(sent[0]!.nonce);
    expect(sent[1]!.iat as number).toBeGreaterThan(sent[0]!.iat as number);
    expect(await g.send("lm-idle", idle)).toEqual({ ok: false, error: "bad_signature" }); // once more, then up to the caller
    expect(sent).toHaveLength(4);
    expect(await g.send("lm-idle", idle)).toEqual({ ok: false, error: "internal" });
    expect(sent).toHaveLength(5);
  });

  test("hosted without a generation file: nothing is sent", async () => {
    let calls = 0;
    const g = new Gateway({
      identity,
      url: () => "http://gateway.internal",
      generation: undefined,
      fetch: (async () => (calls++, Response.json({}))) as unknown as typeof fetch,
    });
    expect(await g.send("lm-heartbeat")).toEqual({ ok: false, error: "no_generation" });
    expect(calls).toBe(0);
  });
});

test("the desktop card's status and preview polling never keeps a hosted machine awake; its controls do", () => {
  // Regression: an open chat polled cua.control status every 2 s, each poll a person's action, so the idle hand-over never came.
  expect(isUserAction("cua.control", { action: "status" })).toBe(false);
  expect(isUserAction("cua.control", { action: "preview", deviceId: "d", task: "t" })).toBe(false);
  for (const action of ["stop", "resume", "choose", "focus"]) expect(isUserAction("cua.control", { action })).toBe(true);
  expect(isUserAction("cua.control")).toBe(true);
});

test("user actions: everything but the apps' own reconnect, sync and screen reloads; reading a chat never counts by itself", () => {
  for (const m of ["server.info", "sync.since", "chats.list", "messages.list", "mac.register", "devices.setPushToken"]) {
    expect(isUserAction(m)).toBe(false);
  }
  // Settings pages reloading on reconnect, and marking a chat read (unread or not).
  // The Feed marking itself seen.
  for (const m of ["skills.list", "vault.list", "memory.get", "chats.markRead", "feed.markSeen"]) expect(isUserAction(m)).toBe(false);
  for (const m of ["messages.send", "approvals.decide", "schedules.runNow", "settings.setModel", "memory.set", "a.newMethod"]) {
    expect(isUserAction(m)).toBe(true);
  }
});

test("the hand-over's log line keeps its due times through the log mask and names what they're for", () => {
  // A millisecond due time whose 13 digits pass the card check: logged as a number, the mask took it for a card.
  let at = Date.UTC(2027, 0, 5, 7, 58, 25);
  while (!luhn(String(at))) at += 1000;
  expect(maskSecrets(JSON.stringify({ nextDueAt: at }))).toContain("[CARD]");
  const line = maskSecrets(JSON.stringify(handOverLog({ at, owner: "check-in" }, { at: at + 3_600_000, owner: "schedules" })));
  expect(JSON.parse(line)).toEqual({
    nextDueAt: new Date(at).toISOString(),
    nextDueFor: "check-in",
    nextUserDueAt: new Date(at + 3_600_000).toISOString(),
    nextUserDueFor: "schedules",
  });
  expect(handOverLog(undefined, undefined)).toEqual({ nextDueAt: null, nextDueFor: null, nextUserDueAt: null, nextUserDueFor: null });
  expect(handOverLog({ at: Number.NaN, owner: "park notice" }, undefined).nextDueAt).toBeNull();
});
