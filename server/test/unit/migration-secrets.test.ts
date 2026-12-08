// Live migration (design §17) sends the server's secrets to the new server, never the Mac app's own items in the
// same Keychain service (its other assistants' credentials, `assistant:*`, and the older `server`): not read, not sent.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Migration } from "../../src/migration/migration.ts";
import type { SecretStore } from "../../src/secrets/secret-store.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 60_000);
afterAll(async () => {
  await t?.stop();
});

test("a move sends the server's secrets but not the Mac app's own Keychain items", async () => {
  const items = new Map([
    ["model-api-key", "sk-test"],
    ["assistant:other-server", "other assistant's token"],
    ["server", "older app credentials"],
  ]);
  const read: string[] = [];
  const keychain: SecretStore = {
    list: async () => [...items.keys()],
    get: async (n) => (read.push(n), items.get(n)),
    set: async () => {},
    delete: async () => {},
  };
  const m = new Migration({ services: t.app.services, secrets: keychain, checked: () => {} });
  const sent: Record<string, unknown> = {};
  // The transfer server's side: what each request carried (streams drained, as the target would).
  (m as unknown as { call: (method: string, path: string, body?: unknown) => Promise<unknown> }).call = async (_m, path, body) => {
    if (body instanceof ReadableStream || body instanceof Blob) await new Response(body).arrayBuffer();
    else sent[path] = body;
    return {};
  };
  const manifest = await (m as unknown as { send(full: boolean): Promise<{ secrets: number }> }).send(true);
  expect(sent["/transfer/secrets"]).toEqual({ "model-api-key": "sk-test" });
  expect(read).toEqual(["model-api-key"]);
  expect(manifest.secrets).toBe(1);
}, 60_000);
