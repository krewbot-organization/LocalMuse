// A friend session on a ChatGPT plan (friends.md): its OpenCode keeps its own data folder, where OpenCode keeps
// sign-ins, so it gets the owner's sign-in handed over: the access token, never the refresh token (only the
// owner's process renews it). With the real opencode binary; no model is called.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { handOverSignIns, OpenCodeEngine } from "../../src/runtime/opencode/opencode-engine.ts";

const root = mkdtempSync(join(tmpdir(), "krewbot-friend-signin-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

type Helper = { helper<T>(use: (client: any, stop: () => void) => Promise<T>): Promise<T> };
const inside = <T>(engine: OpenCodeEngine, use: (client: any) => Promise<T>) =>
  (engine as unknown as Helper).helper(async (client, stop) => {
    try {
      return await use(client);
    } finally {
      stop();
    }
  });

test("a separate OpenCode gets the owner's ChatGPT sign-in without its refresh token", async () => {
  const owner = new OpenCodeEngine({
    stateDir: join(root, "owner"),
    runDir: join(root, "owner-run"),
    pluginDir: join(root, "plugin"),
    configDir: join(root, "opencode-config"),
    provider: () => "chatgpt-subscription",
    fastModel: () => undefined,
    mcpCatalogToken: "x",
  });
  // As OpenCode's "Sign in with ChatGPT" stores it.
  await inside(owner, async (client) => {
    await client.credential.create({
      integrationID: "openai",
      label: "ChatGPT",
      value: { type: "oauth", methodID: "chatgpt-token-sharing", access: "access-1", refresh: "refresh-1", expires: Date.now() + 3600_000 },
    });
  });
  const friend = owner.apartFor(join(root, "friends"));
  const signIns = await owner.signIns();
  expect(signIns.map((c) => c.value.access)).toEqual(["access-1"]);

  await inside(friend, (client) => handOverSignIns(signIns, client));
  const there: any[] = await inside(friend, (client) => client.credential.list());
  expect(there).toHaveLength(1);
  expect(there[0]).toMatchObject({ integrationID: "openai", value: { type: "oauth", access: "access-1", refresh: "" } });
  // The owner's own sign-in is untouched.
  const own: any[] = await inside(owner, (client) => client.credential.list());
  expect(own[0].value.refresh).toBe("refresh-1");

  // Signed out on the owner's side: gone from the separate one too.
  await inside(friend, (client) => handOverSignIns([], client));
  expect(await inside(friend, (client) => client.credential.list())).toEqual([]);
}, 60_000);

test("API keys and the free models have nothing to hand over", async () => {
  for (const provider of ["anthropic", "opencode-free"] as const) {
    const e = new OpenCodeEngine({
      stateDir: join(root, provider),
      runDir: join(root, `${provider}-run`),
      pluginDir: join(root, "plugin"),
      configDir: join(root, "opencode-config"),
      provider: () => provider,
      fastModel: () => undefined,
      mcpCatalogToken: "x",
    });
    expect(await e.signIns()).toEqual([]);
  }
});
