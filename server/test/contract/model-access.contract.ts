// The contract every ModelAccess passes (AGENTS.md, "Platforms and extension points").
import { expect, test } from "bun:test";
import type { ModelAccess } from "../../src/runtime/model-access.ts";
import type { ModelStatus } from "../../src/protocol/models.ts";

export interface ModelAccessFixture {
  access: ModelAccess;
  /** The secret the account itself holds (the person's token or key, or the gateway's master key). */
  secret: string;
  /** What the provider received: how many model calls, and whether the last one carried a credential it accepts. */
  provider(): { calls: number; lastAccepted: boolean };
  /** The provider refuses the account's credential from now on (revoked, expired). */
  revoke(): void;
  /** What devices are told about the model now. */
  status(): ModelStatus;
}

const call = (base: string, credential: string) =>
  fetch(`${base}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": credential, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: "claude-sonnet-5-5", max_tokens: 16, messages: [{ role: "user", content: "ping" }] }),
  });

export function modelAccessContract(name: string, setup: () => Promise<ModelAccessFixture>): void {
  test(`${name}: a call to the endpoint with its credential reaches the model, authenticated`, async () => {
    const f = await setup();
    const { baseUrl, token } = f.access.endpoint();
    const before = f.provider().calls;
    const res = await call(baseUrl, token);
    expect(res.status).toBe(200);
    expect(((await res.json()) as { type: string }).type).toBe("message");
    expect(f.provider()).toEqual({ calls: before + 1, lastAccepted: true });
  });

  test(`${name}: the engines never hold the account's own secret`, async () => {
    const f = await setup();
    const { baseUrl, token } = f.access.endpoint();
    expect(token).not.toBe(f.secret);
    expect(token).not.toContain(f.secret);
    expect(baseUrl).not.toContain(f.secret);
  });

  test(`${name}: any other credential is refused before it reaches the model`, async () => {
    const f = await setup();
    const { baseUrl, token } = f.access.endpoint();
    const before = f.provider().calls;
    for (const c of ["", "wrong", `${token}x`]) {
      const res = await call(baseUrl, c);
      expect(res.status === 401 || res.status === 403).toBe(true);
    }
    expect(f.provider().calls).toBe(before);
  });

  test(`${name}: a credential the provider stops accepting shows as needing replacing`, async () => {
    const f = await setup();
    const { baseUrl, token } = f.access.endpoint();
    expect((await call(baseUrl, token)).status).toBe(200);
    expect(f.status()).toBe("ok");
    f.revoke();
    expect((await call(baseUrl, token)).status).toBe(401);
    expect(f.status()).toBe("needs_replacing");
  });
}
