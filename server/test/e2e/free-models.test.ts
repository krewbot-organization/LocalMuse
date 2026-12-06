// OpenCode's free models: a provider with no key. Choosing it needs no token, OpenCode reaches its own
// service (no address or key of ours in its config), and the other providers still need their token.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { opencodeProviderConfig } from "../../src/runtime/opencode/opencode-engine.ts";
import { PROVIDERS } from "../../src/runtime/providers.ts";
import { REAL_TOKEN, startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer();
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

test("free models need no token; the other providers still do", async () => {
  const { info } = await t.host.call("settings.setModel", { provider: "opencode-free" });
  expect(info.model).toMatchObject({ provider: "opencode-free" });
  await expect(t.host.call("settings.setModel", { provider: "anthropic" })).rejects.toThrow("Paste the token or key for Anthropic API");
  // Back to a provider with a key: the token stored before free models is still there to use.
  await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
  expect(await t.app.services.settings.modelToken()).toBe(REAL_TOKEN);
});

test("OpenCode reaches the free models itself; keyed providers go through our proxy with the dummy key", () => {
  const endpoint = { baseUrl: "http://127.0.0.1:1/model", token: "dummy" };
  expect(opencodeProviderConfig(PROVIDERS["opencode-free"], endpoint)).toEqual({});
  expect(PROVIDERS["opencode-free"]).toMatchObject({ opencodeProvider: "opencode", defaultModel: "deepseek-v4.1-flash-free" });
  expect(opencodeProviderConfig(PROVIDERS.anthropic, endpoint)).toEqual({
    anthropic: { settings: { baseURL: "http://127.0.0.1:1/model/v1", apiKey: "dummy" } },
  });
});
