// The hosted assistant's messages to the cloud against the cloud's own vectors
// (protocol/fixtures/cloud/assistant-messages.json, copied from localmuse-cloud vectors/): the fake gateway's
// envelope check (test/support/fake-gateway.ts) decides every case as the gateway does, and the server's own
// messages, signed with the test key, carry exactly the vectors' claims and headers and pass that check.
import { describe, expect, test } from "bun:test";
import { decodeProtectedHeader } from "jose";
import vectors from "../../../protocol/fixtures/cloud/assistant-messages.json";
import { Gateway, type GatewayKind } from "../../src/relay/gateway.ts";
import { fromPrivateJwk } from "../../src/relay/identity.ts";
import { keyId, type Claims } from "../../src/relay/signed.ts";
import { checkEnvelope, type MessageKind } from "../support/fake-gateway.ts";

const assistantKey = vectors.keys.assistant;
const hosted = (c: (typeof vectors.cases)[number]) => ({ ...c.assistant, publicJwk: assistantKey.publicJwk });
const claimsOf = (jws: string) => JSON.parse(Buffer.from(jws.split(".")[1]!, "base64url").toString()) as Claims;

describe("cloud vectors", () => {
  test("each key's ID is the hash of its public key", async () => {
    for (const k of Object.values(vectors.keys)) expect(await keyId(k.publicJwk)).toBe(k.id);
  });

  for (const c of vectors.cases)
    test(`the gateway's check: ${c.name}`, async () => {
      const got = await checkEnvelope(c.kind as MessageKind, c.jws, hosted(c), c.now, c.lastHeartbeat ?? undefined);
      if (c.expect.ok) expect(got).toEqual(c.expect.claims!);
      else expect(got).toBe(c.expect.error!);
    });

  for (const c of vectors.cases.filter((c) => c.expect.ok && !c.lastHeartbeat))
    test(`the server signs it the same: ${c.name}`, async () => {
      const want = c.expect.claims! as Claims;
      const { aid: _aid, generation, iat, nonce: _nonce, ...own } = want;
      let jws = "";
      const gateway = new Gateway({
        identity: await fromPrivateJwk(assistantKey.privateJwk),
        url: () => "http://gateway.internal",
        generation: generation as number,
        now: () => iat!,
        fetch: (async (url: URL, init: RequestInit) => {
          expect(url.pathname).toBe(`/v1/vm/${c.kind.slice(3)}`);
          jws = JSON.parse(String(init.body)).jws;
          return Response.json({});
        }) as unknown as typeof fetch,
      });
      expect((await gateway.send(c.kind as GatewayKind, own)).ok).toBe(true);
      // The same header (alg, typ, the signer's public key) and claims; only the nonce is fresh.
      expect(decodeProtectedHeader(jws)).toEqual(decodeProtectedHeader(c.jws));
      const mine = claimsOf(jws);
      if (c.kind === "lm-heartbeat") expect(mine).not.toHaveProperty("nonce");
      else expect(mine.nonce).toMatch(/^.{1,128}$/);
      expect({ ...mine, ...(want.nonce ? { nonce: want.nonce } : {}) }).toEqual(want);
      expect(await checkEnvelope(c.kind as MessageKind, jws, hosted(c), c.now)).toEqual(mine);
    });
});
