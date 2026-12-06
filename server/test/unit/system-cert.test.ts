// The machine's Tailscale certificate (design §4): asked for only while that Tailscale carries KrewBot,
// kept when asking fails, and dropped when the machine's Tailscale stops carrying it.
import { describe, expect, test } from "bun:test";
import { splitPem, SystemCert, type NamedCert } from "../../src/tailscale/system-cert.ts";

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
