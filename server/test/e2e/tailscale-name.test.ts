// The machine's own Tailscale name (design §4): while the Mac's Tailscale app carries KrewBot, the LAN
// listener also serves that name's real certificate (chosen by SNI), and pairing links list the name first,
// so the iPhone connects without an exception to App Transport Security. Tailscale itself is faked here: the
// certificate source is a function, and the bundled node is the scripted test/support/fake-tailscale.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { connect } from "node:tls";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { decodePairingLink } from "../../src/client/client.ts";
import { ensureLanCertificate, pemFingerprint, type LanCertificate } from "../../src/net/tls.ts";
import type { NamedCert } from "../../src/tailscale/system-cert.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { until } from "../support/wait.ts";

const NAME = "dough.tail-test.ts.net";
let t: TestServer;
let named: LanCertificate;
let certDir: string;
let current: NamedCert;

/** The fingerprint of the certificate the LAN listener presents for this name (none: no SNI). */
function presented(port: number, servername?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect({ host: "127.0.0.1", port, servername, rejectUnauthorized: false }, () => {
      const der = s.getPeerCertificate().raw;
      s.end();
      resolve(new Bun.CryptoHasher("sha256").update(der).digest("hex"));
    });
    s.on("error", reject);
  });
}

beforeAll(async () => {
  certDir = mkdtempSync(join(tmpdir(), "krewbot-named-"));
  named = await ensureLanCertificate(certDir); // any certificate other than the server's own will do
  current = { name: NAME, cert: named.cert, key: named.key };
  t = await startTestServer({
    tailscaleHelper: join(import.meta.dir, "../support/fake-tailscale"),
    tailscaleEnabled: true,
    systemTailnet: ["100.64.0.9"],
    systemCert: async () => {
      return current;
    },
  });
}, 30_000);
afterAll(async () => {
  await t?.stop();
  rmSync(certDir, { recursive: true, force: true });
}, 30_000);

describe("the machine's Tailscale name", () => {
  test("the LAN listener serves the name's certificate to clients asking for it, the pinned one otherwise", async () => {
    const port = Number(new URL(t.lanUrl).port);
    const own = (await t.host.call("server.info", {})).certFingerprint;
    await until("the named certificate to be served", async () => (await presented(port, NAME)) === named.fingerprint);
    expect(await presented(port)).toBe(own);
    expect(await presented(port, "other.example")).toBe(own);
    expect(named.fingerprint).toBe(await pemFingerprint(named.cert));
  });

  test("pairing links and server info list the name first", async () => {
    const { link } = await t.host.call("pairing.create", {});
    const addresses = decodePairingLink(link).addresses;
    expect(addresses[0]).toBe(`wss://${NAME}:${new URL(t.lanUrl).port}`);
    expect((await t.host.call("server.info", {})).addresses[0]).toBe(addresses[0]);
  });
});
