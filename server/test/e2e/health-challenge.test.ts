// The Mac app checks the server on its port is KrewBot's for this Mac (one started by the app or from the terminal
// alike) before giving it the host token: /health answers its nonce with an HMAC keyed by the host token, which
// only a process that can read the data folder has.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ configureModel: false });
}, 60_000);
afterAll(() => t?.stop(), 30_000);

test("the nonce is answered with HMAC(host token, nonce), never the token", async () => {
  const token = readFileSync(t.app.hostTokenPath, "utf8").trim();
  const nonce = "4f1c0e2a9b7d6c5e3f2a1b0c9d8e7f6a";
  const body = (await (await fetch(`${t.baseUrl}/health?challenge=${nonce}`)).json()) as { proof?: string; serverId?: string };
  expect(body.serverId).toBeString();
  expect(body.proof).toBe(createHmac("sha256", token).update(nonce).digest("hex"));
  expect(JSON.stringify(body)).not.toContain(token);
  const plain = (await (await fetch(`${t.baseUrl}/health`)).json()) as { proof?: string };
  expect(plain.proof).toBeUndefined();
});
