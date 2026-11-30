// The system Tailscale wins while it's connected (decision of 2026-11-08); the bundled node starts only
// when there's none, and the state follows the machine as Tailscale comes and goes.
import { describe, expect, test } from "bun:test";
import type { TailscaleState } from "../../src/protocol/models.ts";
import { PreferSystemTailscale } from "../../src/tailscale/tailscale.ts";
import { stays, until } from "../support/wait.ts";

function fakeBundled() {
  const listeners = new Set<(s: TailscaleState) => void>();
  return {
    starts: 0,
    current: { state: "needs_login", loginUrl: "https://login.tailscale.com/a/x" } as TailscaleState,
    start() {
      this.starts++;
    },
    state() {
      return this.current;
    },
    async login() {
      return this.current;
    },
    onChange(l: (s: TailscaleState) => void) {
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    async stop() {},
  };
}

describe("PreferSystemTailscale", () => {
  test("uses the system Tailscale while it has an address; starts the bundled node only without one", async () => {
    const bundled = fakeBundled();
    let system = ["100.116.199.4"];
    const ts = new PreferSystemTailscale(bundled, () => system, 20);
    const seen: TailscaleState[] = [];
    ts.onChange((s) => seen.push(s));
    ts.start();
    expect(ts.state()).toEqual({ state: "running", via: "system", address: "100.116.199.4", enabled: true });
    expect(bundled.starts).toBe(0);
    expect(await ts.login()).toEqual({ state: "running", via: "system", address: "100.116.199.4", enabled: true });
    expect(bundled.starts).toBe(0);

    // The Tailscale app disconnects: the bundled node takes over (started once), and listeners hear it.
    system = [];
    await until("the bundled node to start", () => bundled.starts > 0);
    await until("the bundled state to be heard", () => seen.at(-1)?.via === "bundled");
    await stays("started twice", () => bundled.starts > 1, 100); // several checks (every 20 ms) later
    expect(bundled.starts).toBe(1);
    expect(ts.state()).toEqual({ state: "needs_login", loginUrl: "https://login.tailscale.com/a/x", via: "bundled", enabled: true });
    expect(seen.at(-1)?.via).toBe("bundled");

    // It comes back: the system one wins again.
    system = ["100.116.199.4"];
    await until("the system Tailscale to win again", () => seen.at(-1)?.via === "system");
    expect(seen.at(-1)).toEqual({ state: "running", via: "system", address: "100.116.199.4", enabled: true });
    expect(bundled.starts).toBe(1);
    await ts.stop();
  });

  test("turned off (tailscale.enabled false): the bundled node never starts; turned on, it does; off again, it stops", async () => {
    const bundled = { ...fakeBundled(), stops: 0 };
    bundled.stop = async function () {
      this.stops++;
    };
    let enabled = false;
    const ts = new PreferSystemTailscale(
      bundled,
      () => [],
      20,
      () => enabled,
    );
    const seen: TailscaleState[] = [];
    ts.onChange((s) => seen.push(s));
    ts.start();
    await stays("the bundled node to start", () => bundled.starts > 0, 100);
    expect(ts.state()).toEqual({ state: "off", enabled: false });
    expect(seen).toEqual([]);

    enabled = true;
    await ts.enabledChanged();
    expect(bundled.starts).toBe(1);
    expect(seen.at(-1)).toMatchObject({ state: "needs_login", via: "bundled", enabled: true });

    enabled = false;
    await ts.enabledChanged();
    expect(bundled.stops).toBe(1);
    expect(seen.at(-1)).toEqual({ state: "off", enabled: false });
    await stays("started again", () => bundled.starts > 1, 100);
    await ts.stop();
  });
});
