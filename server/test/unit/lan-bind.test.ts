// Where the LAN listener binds (decision of 2026-11-08): private-range addresses and loopback by default,
// following the machine's addresses as they change.
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { NetworkInterfaceInfo } from "node:os";
import { HttpServers } from "../../src/http/server.ts";
import type { RpcRouter } from "../../src/rpc/router.ts";
import type { Services } from "../../src/app.ts";
import { ensureLanCertificate, isPrivateIPv4, lanBindAddresses, tailnetAddresses } from "../../src/net/tls.ts";

const iface = (address: string, internal = false): NetworkInterfaceInfo =>
  ({ address, family: "IPv4", internal, netmask: "255.255.255.0", mac: "00:00:00:00:00:00", cidr: null }) as NetworkInterfaceInfo;

describe("which addresses count as private", () => {
  test("the RFC 1918 ranges only", () => {
    for (const a of ["10.0.0.1", "10.255.255.255", "172.16.0.1", "172.31.255.1", "192.168.1.20"]) expect(isPrivateIPv4(a)).toBe(true);
    // Tailscale's range, public addresses, the edges of 172.16/12, and junk.
    for (const a of [
      "100.101.102.103",
      "8.8.8.8",
      "172.15.0.1",
      "172.32.0.1",
      "192.169.0.1",
      "11.0.0.1",
      "10.0.0",
      "10.0.0.256",
      "10.a.0.1",
      "fe80::1",
    ])
      expect(isPrivateIPv4(a)).toBe(false);
  });

  test("each mode", () => {
    const ifaces = {
      lo0: [iface("127.0.0.1", true)],
      en0: [iface("192.168.1.20"), iface("203.0.113.7")],
      utun3: [iface("100.101.102.103")],
    };
    // The system Tailscale's address too (only the user's tailnet reaches it); never the public one.
    expect(lanBindAddresses("private", ifaces)).toEqual(["127.0.0.1", "192.168.1.20", "100.101.102.103"]);
    expect(tailnetAddresses(ifaces)).toEqual(["100.101.102.103"]);
    expect(tailnetAddresses({ en0: [iface("100.63.0.1"), iface("100.128.0.1")] })).toEqual([]);
    expect(lanBindAddresses("private", { lo0: [iface("127.0.0.1", true)], eth0: [iface("203.0.113.7")] })).toEqual(["127.0.0.1"]);
    expect(lanBindAddresses("all", ifaces)).toEqual(["0.0.0.0"]);
    expect(lanBindAddresses("off", ifaces)).toEqual([]);
  });
});

describe("the LAN listener follows the addresses", () => {
  const dir = mkdtempSync(join(tmpdir(), "lm-lan-"));
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  // The listener's own routes aren't under test: only that it answers on an address, as the server would
  // (an unauthenticated request is refused with 401, not a 500 from a stand-in that doesn't fit).
  const answers = async (url: string) => {
    try {
      const res = await fetch(url, { tls: { rejectUnauthorized: false } });
      expect(res.status).toBe(401);
      return true;
    } catch (e) {
      if (e instanceof Error && e.message.includes("expect(")) throw e;
      return false;
    }
  };

  test("adds and drops addresses on one port", async () => {
    const cert = await ensureLanCertificate(dir);
    const services = {
      devices: { onRemoved() {} },
      auth: { authenticate: async () => ({ error: "unauthorized" }) },
      reach: { pairing: true },
    } as unknown as Services;
    const http = new HttpServers(services, {} as RpcRouter);
    let addresses = ["127.0.0.1", "::1"];
    http.start({ internalPort: 0 });
    http.openDeviceListeners({ lanPort: 0, lanCert: cert, lanAddresses: () => addresses });
    clearInterval((http as unknown as { lanTimer: ReturnType<typeof setInterval> }).lanTimer); // driven by hand here
    const port = http.ports.lan!;
    expect(http.lanBound.sort()).toEqual(["127.0.0.1", "::1"]);
    expect(await answers(`https://127.0.0.1:${port}/`)).toBe(true);
    expect(await answers(`https://[::1]:${port}/`)).toBe(true);

    addresses = ["::1"]; // e.g. the Wi-Fi went away
    await http.bindLan(addresses, port, cert);
    expect(http.lanBound).toEqual(["::1"]);
    expect(await answers(`https://127.0.0.1:${port}/`)).toBe(false);
    expect(await answers(`https://[::1]:${port}/`)).toBe(true);

    await http.bindLan(["127.0.0.1", "::1"], port, cert); // and came back: same port
    expect(http.ports.lan).toBe(port);
    expect(await answers(`https://127.0.0.1:${port}/`)).toBe(true);
    await http.stop();
  });
});
