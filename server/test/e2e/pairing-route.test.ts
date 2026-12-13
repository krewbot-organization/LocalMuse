// No pairing code that works on the home network only (2026-11-21): without a relay route or a tailnet
// address the server refuses pairing.create and says why; `pairing.localOnly` (tests, development) allows it.
import { afterEach, expect, spyOn, test } from "bun:test";
import { serverWelcome } from "../../src/cli/welcome.ts";
import { forbiddenChanges } from "../../src/security/critical.ts";
import { cli } from "../support/cli.ts";
import { DirectReach, type DirectReachDeps } from "../../src/net/direct-reach.ts";
import type { Reachability } from "../../src/net/reachability.ts";
import { kvSet } from "../../src/db/database.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer | undefined;
afterEach(async () => {
  await t?.stop();
  t = undefined;
}, 30_000);

test("relay off and no tailnet: no code, and the refusal says how to get one", async () => {
  t = await startTestServer({ onMac: false, configureModel: false, pairingLocalOnly: false, relayUrl: "" });
  await expect(t.host.call("pairing.create", {})).rejects.toThrow("The KrewBot relay is turned off");
});

test("pairing.localOnly: a code that works on the home network", async () => {
  t = await startTestServer({ onMac: false, configureModel: false, relayUrl: "" });
  const { link } = await t.host.call("pairing.create", {});
  expect(link).toStartWith("krewbot://pair");
});

test("moved off the Mac that joined: its route still works, so codes are made", async () => {
  t = await startTestServer({ onMac: false, configureModel: false, pairingLocalOnly: false, relayUrl: "wss://relay.invalid" });
  kvSet(t.app.services.db, "relay.registeredBy", "device");
  expect(t.app.services.relay.status()).toMatchObject({ registeredBy: "device" });
  const { link } = await t.host.call("pairing.create", {});
  expect(link).toStartWith("krewbot://pair");
});

test("registered but banned by the relay: no code (it would work at home only), and the refusal says so", async () => {
  t = await startTestServer({ onMac: false, configureModel: false, pairingLocalOnly: false, relayUrl: "wss://relay.invalid" });
  kvSet(t.app.services.db, "relay.registeredBy", "device");
  kvSet(
    t.app.services.db,
    "relay.attestRetry",
    JSON.stringify({ at: Math.floor(Date.now() / 1000) + 3600, failures: 1, error: "assistant_banned" }),
  );
  expect(t.app.services.relay.status()).toMatchObject({ registeredBy: "device", retry: { error: "assistant_banned" } });
  await expect(t.host.call("pairing.create", {})).rejects.toThrow("doesn't accept this assistant");
});

test("relay off: the container's welcome prints why there's no code, not a code", async () => {
  t = await startTestServer({ onMac: false, configureModel: false, pairingLocalOnly: false, relayUrl: "" });
  const out: string[] = [];
  const spy = spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => (out.push(String(s)), true));
  try {
    await serverWelcome(t.app.services, { dataDir: t.dirs.dataDir, sleep: async () => {} });
  } finally {
    spy.mockRestore();
  }
  expect(out.join("")).toContain("The KrewBot relay is turned off");
  expect(out.join("")).not.toContain("krewbot://pair");
});

test("krewbot pair with no route: says why and exits 1, no stack trace", async () => {
  t = await startTestServer({ onMac: false, configureModel: false, pairingLocalOnly: false, relayUrl: "" });
  const { out, err, code } = await cli(t, ["pair"]);
  expect(code).toBe(1);
  expect(err + out).toContain("The KrewBot relay is turned off");
  expect(err + out).not.toContain("    at ");
});

test("the agent can't turn on home-only codes (pairing is on the forbidden list, like relay)", () => {
  expect(forbiddenChanges({}, { pairing: { localOnly: true } })).toEqual(['pairing changed to {"localOnly":true}']);
});

test("relay off on a Mac: the refusal points at the app's screens, not settings.json", async () => {
  t = await startTestServer({ onMac: true, configureModel: false, pairingLocalOnly: false, relayUrl: "" });
  const err = await t.host.call("pairing.create", {}).then(
    () => "",
    (e: Error) => e.message,
  );
  expect(err).toContain("away from home is turned off");
  expect(err).toContain("Settings → Advanced");
  expect(err).not.toContain("settings.json");
});

// Only these addresses, as the server lists them for devices.
const listing = (addresses: string[]) => ({
  reachability: (d: DirectReachDeps) => Object.assign(new DirectReach(d), { addresses: () => addresses }) as unknown as Reachability,
});

test("a tailnet IP address alone isn't a way in away from home (an iPhone refuses it): no code", async () => {
  t = await startTestServer({
    onMac: false,
    configureModel: false,
    pairingLocalOnly: false,
    relayUrl: "",
    interfaces: listing(["wss://100.101.102.103:7777"]),
  });
  await expect(t.host.call("pairing.create", {})).rejects.toThrow("relay is turned off");
});

test("the Tailscale name is: a code", async () => {
  t = await startTestServer({
    onMac: false,
    configureModel: false,
    pairingLocalOnly: false,
    relayUrl: "",
    interfaces: listing(["wss://box.tail1234.ts.net"]),
  });
  expect((await t.host.call("pairing.create", {})).link).toStartWith("krewbot://pair");
});

test("a container whose Tailscale waits for sign-in says to pair once it's signed in, not to set it up", async () => {
  const tailscale = {
    state: () => ({ enabled: true, state: "needs_login", loginUrl: "https://login.tailscale.com/a/test" }),
    login: async () => tailscale.state(),
    onChange: () => () => {},
    stop: async () => {},
  };
  t = await startTestServer({
    onMac: false,
    configureModel: false,
    pairingLocalOnly: false,
    relayUrl: "wss://relay.invalid",
    interfaces: {
      reachability: (d: DirectReachDeps) =>
        Object.defineProperty(new DirectReach(d), "tailscale", { value: tailscale }) as unknown as Reachability,
    },
  });
  const out: string[] = [];
  const spy = spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => (out.push(String(s)), true));
  try {
    await serverWelcome(t.app.services, { dataDir: t.dirs.dataDir, sleep: async () => {} });
  } finally {
    spy.mockRestore();
  }
  const said = out.join("");
  expect(said).toContain("https://login.tailscale.com/a/test");
  expect(said).toContain("Once Tailscale is signed in (the link above), add a device with: krewbot pair");
  expect(said).not.toContain("relay register");
  expect(said).not.toContain("krewbot://pair");
});

test("relay off and Tailscale waiting: its sign-in isn't called optional (it's the only way to a code)", async () => {
  const tailscale = {
    state: () => ({ enabled: true, state: "needs_login", loginUrl: "https://login.tailscale.com/a/test" }),
    login: async () => tailscale.state(),
    onChange: () => () => {},
    stop: async () => {},
  };
  t = await startTestServer({
    onMac: false,
    configureModel: false,
    pairingLocalOnly: false,
    relayUrl: "",
    interfaces: {
      reachability: (d: DirectReachDeps) =>
        Object.defineProperty(new DirectReach(d), "tailscale", { value: tailscale }) as unknown as Reachability,
    },
  });
  const out: string[] = [];
  const spy = spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => (out.push(String(s)), true));
  try {
    await serverWelcome(t.app.services, { dataDir: t.dirs.dataDir, sleep: async () => {} });
  } finally {
    spy.mockRestore();
  }
  expect(out.join("")).toContain("To add devices, sign in to Tailscale");
  expect(out.join("")).not.toContain("(optional)");
});

// A fake built-in Tailscale whose sign-in link comes only after it first says needs_login, as tsnet's does.
function linkComesLate(after: number) {
  let asked = 0;
  const tailscale = {
    state: () =>
      ++asked > after
        ? { enabled: true, state: "needs_login", loginUrl: "https://login.tailscale.com/a/late" }
        : { enabled: true, state: "needs_login" },
    login: async () => tailscale.state(),
    onChange: () => () => {},
    stop: async () => {},
  };
  return (d: DirectReachDeps) => Object.defineProperty(new DirectReach(d), "tailscale", { value: tailscale }) as unknown as Reachability;
}

test("a container's first start waits for Tailscale's sign-in link when it comes after needs_login, and prints it", async () => {
  t = await startTestServer({
    onMac: false,
    configureModel: false,
    pairingLocalOnly: false,
    relayUrl: "",
    interfaces: { reachability: linkComesLate(3) },
  });
  const out: string[] = [];
  const spy = spyOn(process.stdout, "write").mockImplementation((s: string | Uint8Array) => (out.push(String(s)), true));
  try {
    await serverWelcome(t.app.services, { dataDir: t.dirs.dataDir, sleep: async () => {} });
  } finally {
    spy.mockRestore();
  }
  expect(out.join("")).toContain("https://login.tailscale.com/a/late");
  expect(out.join("")).toContain("Once Tailscale is signed in (the link above)");
});

test("krewbot status: Tailscale's sign-in link, and no ok for addresses no device can pair through yet", async () => {
  t = await startTestServer({
    onMac: false,
    configureModel: false,
    pairingLocalOnly: false,
    relayUrl: "wss://relay.invalid",
    interfaces: { reachability: linkComesLate(0) },
  });
  const { out } = await cli(t, ["status"]);
  expect(out).toContain("tailscale: needs_login, sign in at https://login.tailscale.com/a/late");
  expect(out).not.toMatch(/ok\s+reachable at/);
  expect(out).toContain("devices pair and connect over Tailscale");
  expect(out).not.toContain("at home or over Tailscale");
});
