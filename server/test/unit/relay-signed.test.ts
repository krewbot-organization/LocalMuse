// The server's relay signatures against the relay's own vectors (protocol/fixtures/relay/signed.json, copied
// from localmuse-relay vectors/), and the assistant's identity key.
import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import vectors from "../../../protocol/fixtures/relay/signed.json";
import { IDENTITY_SECRET, loadIdentity } from "../../src/relay/identity.ts";
import { generateIdentity, keyId, sign, verify, type Kind } from "../../src/relay/signed.ts";
import { FileSecretStore } from "../../src/secrets/secret-store.ts";

describe("relay vectors", () => {
  test("each key's ID is the hash of its public key", async () => {
    for (const k of Object.values(vectors.keys)) expect(await keyId(k.publicJwk)).toBe(k.id);
  });

  for (const c of vectors.cases)
    test(c.name, async () => {
      const run = verify(c.kind as Kind, c.jws, c.verify);
      if (c.expect.ok) {
        const v = await run;
        expect(v.keyId).toBe(c.expect.keyId!);
        expect(v.claims).toEqual(c.expect.claims!);
      } else await expect(run).rejects.toMatchObject({ code: c.expect.error });
    });
});

describe("the assistant's identity", () => {
  const store = () => new FileSecretStore(join(mkdtempSync(join(tmpdir(), "lm-id-")), "secrets.json"), Buffer.alloc(32, 7));

  test("is made once and kept: the aid survives a restart", async () => {
    const secrets = store();
    const first = await loadIdentity(secrets, "/nonexistent");
    expect(first.id).toHaveLength(43);
    expect(await secrets.list()).toContain(IDENTITY_SECRET);
    const again = await loadIdentity(secrets, "/nonexistent");
    expect(again.id).toBe(first.id);
  });

  test("signs objects the relay accepts as this aid", async () => {
    const id = await loadIdentity(store());
    const now = 1794470400;
    const jws = await sign("lm-hello", { aid: id.id, nonce: "n", iat: now }, id);
    const v = await verify("lm-hello", jws, { now, id: id.id, maxAgeSeconds: 60 });
    expect(v.claims.aid).toBe(id.id);
  });

  test("a key the gateway delivered as a file wins, and is kept in the secrets so a migration takes it along (R24)", async () => {
    const secrets = store();
    const own = await loadIdentity(secrets, "/nonexistent");
    const given = await generateIdentity();
    const file = join(mkdtempSync(join(tmpdir(), "lm-idf-")), "identity.json");
    writeFileSync(file, JSON.stringify(await crypto.subtle.exportKey("jwk", given.privateKey)));
    const hosted = await loadIdentity(secrets, file);
    expect(hosted.id).toBe(given.id);
    expect(hosted.id).not.toBe(own.id);
    expect((await loadIdentity(secrets, "/nonexistent")).id).toBe(given.id);
  });

  test("a damaged stored key is refused, not replaced (replacing it would cut off every paired device)", async () => {
    const secrets = store();
    await secrets.set(IDENTITY_SECRET, JSON.stringify({ kty: "RSA" }));
    await expect(loadIdentity(secrets)).rejects.toThrow("isn't a P-256 private key");
  });
});
