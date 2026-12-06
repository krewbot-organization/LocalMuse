// A hosted assistant's scheduled run waits a moment for a Mac watching the relay (decision of 2026-11-12,
// "relay watch"): only when it's hosted and a recent Mac isn't connected, and no longer than the wait.
import { describe, expect, test } from "bun:test";
import { MacArrival, MAC_RECENT_MS } from "../../src/mac/mac-arrival.ts";
import { MacBridge } from "../../src/mac/mac-bridge.ts";
import type { Device } from "../../src/protocol/models.ts";

const NOW = 1_800_000_000_000;
const mac = (o: Partial<Device> = {}): Device => ({
  id: "mac1",
  name: "Alex's Mac",
  platform: "mac",
  isHost: false,
  pairedAt: NOW - 30 * 86_400_000,
  connected: false,
  lastSeenAt: NOW - 3600_000,
  ...o,
});

function arrival(o: { hosted?: boolean; devices?: Device[]; waitMs?: number } = {}) {
  const bridge = new MacBridge();
  const a = new MacArrival({
    hosted: () => o.hosted ?? true,
    devices: () => o.devices ?? [mac()],
    mac: bridge,
    waitMs: o.waitMs ?? 300,
    now: () => NOW,
  });
  return { a, bridge };
}

describe("waiting for the Mac before a scheduled run", () => {
  test("hosted, with a recent Mac away: the run starts as soon as its tools register", async () => {
    const { a, bridge } = arrival({ waitMs: 5000 });
    const started = Date.now();
    const waiting = a.before("task");
    setTimeout(() => bridge.register("c1", ["mac_calendar_events"], () => {}), 50);
    expect(await waiting).toBe("arrived");
    expect(Date.now() - started).toBeLessThan(1000);
  });

  test("no Mac comes: the run starts after the wait", async () => {
    const { a } = arrival({ waitMs: 200 });
    const started = Date.now();
    expect(await a.before("task")).toBe("timed_out");
    expect(Date.now() - started).toBeGreaterThanOrEqual(190);
  });

  test("runs starting together share one wait", async () => {
    const { a, bridge } = arrival({ waitMs: 5000 });
    const one = a.before("task 1");
    const two = a.before("task 2");
    bridge.register("c1", [], () => {});
    expect(await Promise.all([one, two])).toEqual(["arrived", "arrived"]);
  });

  test("no wait: not hosted, the Mac is here, no Mac, a Mac long gone, a host Mac", async () => {
    expect(await arrival({ hosted: false }).a.before("task")).toBe("no_wait");
    const here = arrival();
    here.bridge.register("c1", [], () => {});
    expect(await here.a.before("task")).toBe("no_wait");
    expect(await arrival({ devices: [mac({ platform: "iphone" })] }).a.before("task")).toBe("no_wait");
    expect(await arrival({ devices: [mac({ lastSeenAt: NOW - MAC_RECENT_MS - 1 })] }).a.before("task")).toBe("no_wait");
    expect(await arrival({ devices: [mac({ lastSeenAt: undefined })] }).a.before("task")).toBe("no_wait");
    expect(await arrival({ devices: [mac({ isHost: true })] }).a.before("task")).toBe("no_wait");
  });

  test("a Mac connected but not registered yet is waited for", async () => {
    const { a } = arrival({ devices: [mac({ connected: true, lastSeenAt: undefined })], waitMs: 50 });
    expect(await a.before("task")).toBe("timed_out");
  });
});
