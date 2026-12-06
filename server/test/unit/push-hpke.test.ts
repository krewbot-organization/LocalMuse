// HPKE for pushes through the relay (src/push/hpke.ts) against RFC 9180 test vector A.1.1 and the shared
// fixture the apps open (protocol/fixtures/push/hpke.json).
import { describe, expect, test } from "bun:test";
import vectors from "../../../protocol/fixtures/push/hpke.json";
import { generatePushKey, openPush, sealPush, setupBaseR, setupBaseS } from "../../src/push/hpke.ts";

const hex = (h: string) => new Uint8Array(Buffer.from(h, "hex"));
const toHex = (b: Uint8Array) => Buffer.from(b).toString("hex");
const v = vectors.rfc9180A11;

describe("RFC 9180 A.1.1 (DHKEM(X25519, HKDF-SHA256), HKDF-SHA256, AES-128-GCM, base mode)", () => {
  test("the sender derives the vector's enc, shared secret, key and nonce, and seals its ciphertexts in order", async () => {
    const { enc, context } = await setupBaseS(hex(v.pkRm), hex(v.info), hex(v.skEm));
    expect(toHex(enc)).toBe(v.enc);
    expect(toHex(context.sharedSecret)).toBe(v.sharedSecret);
    expect(toHex(context.key)).toBe(v.key);
    expect(toHex(context.baseNonce)).toBe(v.baseNonce);
    for (const e of v.encryptions) expect([e.seq, toHex(await context.seal(hex(e.aad), hex(e.pt)))]).toEqual([e.seq, e.ct]);
  });

  test("the recipient opens them", async () => {
    const context = await setupBaseR(hex(v.enc), hex(v.skRm), hex(v.info));
    expect(toHex(context.sharedSecret)).toBe(v.sharedSecret);
    for (const e of v.encryptions) expect(toHex(await context.open(hex(e.aad), hex(e.ct)))).toBe(e.pt);
  });

  test("a changed ciphertext or aad doesn't open", async () => {
    const e = v.encryptions[0]!;
    const ct = hex(e.ct);
    ct[0]! ^= 1;
    await expect((await setupBaseR(hex(v.enc), hex(v.skRm), hex(v.info))).open(hex(e.aad), ct)).rejects.toThrow();
    await expect((await setupBaseR(hex(v.enc), hex(v.skRm), hex(v.info))).open(hex("00"), hex(e.ct))).rejects.toThrow();
  });
});

describe("sealed pushes", () => {
  const p = vectors.push;
  const b64 = (s: string) => new Uint8Array(Buffer.from(s, "base64url"));

  test("sealing the fixture's payload with its ephemeral key gives its sealed bytes; opening gives the payload", async () => {
    expect(await sealPush(p.pushKey, p.payload, b64(p.ephemeral))).toBe(p.sealed);
    expect(await openPush(b64(p.privateKey), p.sealed)).toEqual(p.payload);
  });

  test("each push has a fresh ephemeral key; only the device's key opens it", async () => {
    const device = await generatePushKey();
    const other = await generatePushKey();
    const [a, b] = [await sealPush(device.pushKey, { title: "t", body: "b" }), await sealPush(device.pushKey, { title: "t", body: "b" })];
    expect(a).not.toBe(b);
    expect(await openPush(device.privateKey, a)).toEqual({ title: "t", body: "b" });
    await expect(openPush(other.privateKey, a)).rejects.toThrow();
  });

  test("a push key that isn't 32 bytes is refused", async () => {
    await expect(sealPush("AAAA", {})).rejects.toThrow("32 bytes");
  });
});
