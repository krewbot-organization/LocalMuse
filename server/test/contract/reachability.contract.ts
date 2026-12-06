// The contract every Reachability passes (AGENTS.md, "Platforms and extension points"), run in a real server.
import { expect, test } from "bun:test";
import { connect } from "node:tls";
import { pairDevice } from "../../src/client/client.ts";
import { decodePairingLink } from "../../src/protocol/http.ts";
import type { TestServer } from "../support/harness.ts";

/** The server's id and the SHA-256 of the certificate it presents at a wss:// address. */
async function reach(address: string): Promise<{ serverId: string; fingerprint: string }> {
  const u = new URL(address.replace(/^wss:/, "https:"));
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const fingerprint = await new Promise<string>((resolve, reject) => {
    const s = connect(
      { host, port: Number(u.port || 443), servername: /[a-z]/i.test(host) ? host : undefined, rejectUnauthorized: false },
      () => {
        const der = s.getPeerCertificate().raw;
        s.end();
        resolve(new Bun.CryptoHasher("sha256").update(der).digest("hex"));
      },
    );
    s.on("error", reject);
  });
  const res = await fetch(`${u.origin}/health`, { tls: { rejectUnauthorized: false } } as RequestInit);
  return { serverId: ((await res.json()) as { serverId: string }).serverId, fingerprint };
}

export function reachabilityContract(name: string, setup: () => Promise<TestServer>): void {
  test(`${name}: every address it lists reaches this server, with its pinned certificate`, async () => {
    const t = await setup();
    const info = await t.host.call("server.info", {});
    expect(info.addresses).toEqual(t.app.services.reach.addresses());
    for (const a of info.addresses) {
      const r = await reach(a);
      expect(r.serverId).toBe(info.serverId);
      expect(r.fingerprint).toBe(info.certFingerprint);
    }
  });

  test(`${name}: pairing works at its addresses when it takes codes, and is refused everywhere when it doesn't`, async () => {
    const t = await setup();
    const addresses = t.app.services.reach.addresses();
    if (t.app.services.reach.pairing) {
      const { link } = await t.host.call("pairing.create", {});
      const decoded = decodePairingLink(link);
      expect(decoded.addresses).toEqual(addresses);
      const base = addresses[0] ? addresses[0].replace(/^wss:/, "https:") : t.baseUrl;
      process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0";
      try {
        const { token } = await pairDevice(base, decoded.code, "Contract iPhone", "iphone");
        expect("device" in (await t.app.services.auth.authenticate(token))).toBe(true);
      } finally {
        delete process.env.NODE_TLS_REJECT_UNAUTHORIZED;
      }
    } else {
      await expect(t.host.call("pairing.create", {})).rejects.toThrow();
      // Nor through any other path (migration's hand-off makes and takes codes directly).
      await expect(t.app.services.devices.createPairingCode()).rejects.toThrow("sign in through your organization");
      await expect(t.app.services.devices.pair("123456", "x", "iphone")).rejects.toThrow("sign in through your organization");
      for (const base of [t.baseUrl, ...addresses.map((a) => a.replace(/^wss:/, "https:"))]) {
        const res = await fetch(`${base}/pair`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ code: "123456", name: "x", platform: "iphone" }),
          tls: { rejectUnauthorized: false },
        } as RequestInit);
        expect(res.status).toBe(404);
      }
    }
  });

  test(`${name}: stopped, what it started is down, and with the server stopped nothing answers at its addresses`, async () => {
    const t = await setup();
    const addresses = t.app.services.reach.addresses();
    await t.app.services.reach.stop();
    expect(t.app.services.reach.tailscale.state().state).toBe("off");
    await t.stop();
    for (const a of addresses) await expect(reach(a)).rejects.toThrow();
  });
}
