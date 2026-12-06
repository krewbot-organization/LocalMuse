// The contract every Notifier passes (AGENTS.md, "Platforms and extension points").
import { expect, test } from "bun:test";
import type { PushAddress } from "../../src/devices/device-registry.ts";
import type { Notifier } from "../../src/push/notifier.ts";

export interface NotifierFixture {
  /** Set up to deliver. */
  notifier: Notifier;
  /** The same kind, not set up (no key, no relay). */
  unconfigured: Notifier;
  /** An address that takes alerts, and one whose app is gone. */
  address(kind: "live" | "gone"): PushAddress;
  /** What each device would show, by device token, in order. */
  shown(): Array<{ token: string; title: string; body: string }>;
}

export function notifierContract(name: string, setup: () => Promise<NotifierFixture>): void {
  test(`${name}: set up, it delivers the title and body to that device only`, async () => {
    const f = await setup();
    expect(await f.notifier.ready()).toEqual({ ok: true });
    const live = f.address("live");
    const before = f.shown().length;
    expect(await f.notifier.deliver([live], { title: "Morning brief", body: "3 meetings today", chatId: "c1" })).toEqual([{ ok: true }]);
    expect(f.shown().slice(before)).toEqual([{ token: live.token, title: "Morning brief", body: "3 meetings today" }]);
  });

  test(`${name}: an address that's gone is reported as gone, so it's forgotten`, async () => {
    const f = await setup();
    const [r] = await f.notifier.deliver([f.address("gone")], { title: "t", body: "b" });
    expect(r!.ok).toBe(false);
    expect(!r!.ok && r!.gone).toBe(true);
  });

  test(`${name}: one alert to several devices answers for each, in order`, async () => {
    const f = await setup();
    const before = f.shown().length;
    const live = f.address("live");
    const r = await f.notifier.deliver([live, f.address("gone"), live], { title: "Hi", body: "b" });
    expect(r.map((d) => d.ok)).toEqual([true, false, true]);
    expect(
      f
        .shown()
        .slice(before)
        .filter((s) => s.token === live.token),
    ).toHaveLength(2);
  });

  test(`${name}: not set up, it says what to do and delivers nothing`, async () => {
    const f = await setup();
    const ready = await f.unconfigured.ready();
    expect(ready.ok).toBe(false);
    expect(!ready.ok && ready.reason.length).toBeGreaterThan(10);
    const before = f.shown().length;
    const [r] = await f.unconfigured.deliver([f.address("live")], { title: "t", body: "b" });
    expect(r!.ok === false && !r!.gone).toBe(true); // not the address's fault: it isn't forgotten
    expect(f.shown().length).toBe(before);
  });
}
