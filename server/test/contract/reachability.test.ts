// Every Reachability in this repo against the shared contract, each in a real server.
import { afterAll, describe } from "bun:test";
import { join } from "node:path";
import { DirectReach } from "../../src/net/direct-reach.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { reachabilityContract } from "./reachability.contract.ts";

const servers: TestServer[] = [];
afterAll(async () => {
  await Promise.all(servers.map((s) => s.stop().catch(() => {})));
}, 30_000);

/** One server per test (the last test stops it). */
// With the scripted Tailscale node, so there's a node to start and stop (it stays signed out: no ts.net address).
const fresh =
  (opts: Parameters<typeof startTestServer>[0] = {}) =>
  async () => {
    const t = await startTestServer({
      tailscaleHelper: join(import.meta.dir, "../support/fake-tailscale"),
      tailscaleEnabled: true,
      ...opts,
    });
    servers.push(t);
    return t;
  };

describe("Reachability", () => {
  reachabilityContract("direct (home network, Tailscale, pairing codes)", fresh());
  // The core's side of a Reachability that takes no codes (as a gateway's won't): nothing pairs anywhere.
  reachabilityContract(
    "direct, with pairing turned off",
    fresh({ interfaces: { reachability: (d) => Object.assign(new DirectReach(d), { pairing: false }) } }),
  );
});
