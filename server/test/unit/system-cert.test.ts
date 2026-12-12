// The machine's Tailscale certificate (design §4): asked for only while that Tailscale carries KrewBot,
// kept when asking fails, and dropped when the machine's Tailscale stops carrying it.
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { splitPem, SystemCert, systemCertSource, type NamedCert } from "../../src/tailscale/system-cert.ts";

const block = (kind: string, body: string) => `-----BEGIN ${kind}-----\n${body}\n-----END ${kind}-----`;

describe("splitPem", () => {
  test("separates the chain (each certificate once) from the key", () => {
    const leaf = block("CERTIFICATE", "leaf");
    const ca = block("CERTIFICATE", "ca");
    const key = block("EC PRIVATE KEY", "key");
    // `tailscale cert` with both files on stdout can print the chain twice.
    expect(splitPem(`${leaf}\n${ca}\n${key}\n${leaf}\n${ca}\n`)).toEqual({ cert: `${leaf}\n${ca}\n`, key: `${key}\n` });
    expect(() => splitPem(leaf)).toThrow();
  });
});

describe("systemCertSource", () => {
  test("runs the Mac app's binary as the CLI, even from a server with no terminal (no TERM)", async () => {
    // Like /Applications/Tailscale.app/Contents/MacOS/Tailscale: without a terminal's environment, or Tailscale's
    // TAILSCALE_BE_CLI, it starts as the app and prints that on stdout.
    const cli = join(mkdtempSync(join(tmpdir(), "ts-cli-")), "Tailscale");
    writeFileSync(
      cli,
      `#!/bin/sh
if [ "$TAILSCALE_BE_CLI" != "1" ]; then echo "The Tailscale GUI failed to start: Another instance is already running"; exit 0; fi
case "$1" in
  status) echo '{"Self":{"DNSName":"mac.tail.ts.net."},"CertDomains":["mac.tail.ts.net"]}' ;;
  cert) printf '%s\n%s\n' "${block("CERTIFICATE", "leaf")}" "${block("EC PRIVATE KEY", "key")}" ;;
esac
`,
    );
    chmodSync(cli, 0o755);
    const term = process.env.TERM;
    delete process.env.TERM;
    try {
      expect(await systemCertSource(cli)()).toEqual({
        name: "mac.tail.ts.net",
        cert: `${block("CERTIFICATE", "leaf")}\n`,
        key: `${block("EC PRIVATE KEY", "key")}\n`,
      });
    } finally {
      if (term !== undefined) process.env.TERM = term;
    }
  });
});

describe("SystemCert", () => {
  test("follows whether the machine's Tailscale is in use, and keeps the certificate when asking fails", async () => {
    const one: NamedCert = { name: "mac.tail.ts.net", cert: "c1", key: "k" };
    let next: NamedCert | Error = one;
    let inUse = false;
    let asks = 0;
    let changes = 0;
    const sc = new SystemCert(
      async () => {
        asks++;
        if (next instanceof Error) throw next;
        return next;
      },
      () => inUse,
    );
    sc.onChange(() => changes++);

    await sc.refresh();
    expect([sc.current, asks, changes]).toEqual([undefined, 0, 0]); // not in use: not asked

    inUse = true;
    await sc.refresh();
    expect([sc.current, changes]).toEqual([one, 1]);
    await sc.refresh();
    expect(changes).toBe(1); // the same certificate: no change

    next = new Error("tailscale is restarting");
    await sc.refresh();
    expect([sc.current, changes]).toEqual([one, 1]);

    next = { ...one, cert: "c2" }; // renewed
    await sc.refresh();
    expect([sc.current?.cert, changes]).toEqual(["c2", 2]);

    inUse = false;
    await sc.refresh();
    expect([sc.current, changes]).toEqual([undefined, 3]);
  });
});
