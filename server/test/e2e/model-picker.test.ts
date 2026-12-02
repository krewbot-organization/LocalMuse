// F1 (beta feedback, 2026-11-25): Anthropic's models from a list, for the Claude subscription and the Anthropic API;
// choosing another model with the same provider keeps the saved token, and the next turn uses that model.
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ModelCatalog } from "../../src/runtime/model-catalog.ts";
import { REAL_TOKEN, startTestServer, textOf, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  // Signed in with a Claude subscription (the harness saves REAL_TOKEN), as most beta testers are.
  // models.dev stood in for (never the network in tests): today's newest of each family.
  const modelsDev = {
    anthropic: {
      models: Object.fromEntries(
        [
          ["claude-opus-5-5", "Claude Opus 5.5", "2026-09-22"],
          ["claude-sonnet-5-5", "Claude Sonnet 5.5", "2026-09-28"],
          ["claude-haiku-5-5", "Claude Haiku 5.5", "2026-10-07"],
          ["claude-fable-5-2", "Claude Fable 5.2", "2026-11-09"],
          ["claude-opus-4-8", "Claude Opus 4.8", "2026-05-28"],
        ].map(([id, name, release_date]) => [id, { name, release_date, tool_call: true }]),
      ),
    },
  };
  const fake = (async (url: string) =>
    url === "https://models.dev/api.json"
      ? new Response(JSON.stringify(modelsDev))
      : new Response("no", { status: 404 })) as unknown as typeof fetch;
  // A ChatGPT plan's models: what OpenCode would offer once signed in.
  const chatgpt = async () => [
    { id: "gpt-6.1-terra", name: "GPT-6.1 Terra" },
    { id: "gpt-6.1-sol", name: "GPT-6.1 Sol" },
  ];
  t = await startTestServer({ modelCatalog: new ModelCatalog(fake, Date.now, undefined, chatgpt) });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);
beforeEach(() => t.fake.reset());

test("the Claude subscription and the Anthropic API list Anthropic's models", async () => {
  for (const provider of ["claude-subscription", "anthropic"] as const) {
    const { models } = await t.host.call("settings.listModels", { provider });
    expect(models.map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5", "claude-fable-5-2"]);
    expect(models.every((m) => m.name.startsWith("Claude "))).toBe(true);
  }
});

test("Default names the model Claude Code runs on when none is chosen, learned from its own replies", async () => {
  expect((await t.host.call("server.info", {})).model.engineDefault).toBeUndefined(); // no reply yet: just "Default"
  t.fake.enqueue({ text: "Hi." });
  await t.ask(t.mainChatId, "hello");
  const used = t.fake.mainRequests.at(-1)?.body.model as string;
  expect(used).toMatch(/^claude-/);
  expect((await t.host.call("server.info", {})).model.engineDefault).toBe(used);
}, 60_000);

test("Opus on the subscription: no token to paste again, and the next reply comes from Opus with the saved token", async () => {
  const { info } = await t.host.call("settings.setModel", {
    provider: "claude-subscription",
    model: "claude-opus-5-5",
    fastModel: "claude-haiku-5-5",
  });
  expect(info.model).toMatchObject({ provider: "claude-subscription", model: "claude-opus-5-5", fastModel: "claude-haiku-5-5" });

  t.fake.enqueue({ text: "Hello from Opus." });
  expect(textOf(await t.ask(t.mainChatId, "hi"))).toBe("Hello from Opus.");
  expect(t.fake.mainRequests.at(-1)?.body.model).toBe("claude-opus-5-5");
  expect(t.fake.authHeaders.at(-1)).toBe(`Bearer ${REAL_TOKEN}`);

  // A turn on a chosen model doesn't count as Claude Code's default.
  const before = (await t.host.call("server.info", {})).model.engineDefault;
  expect(before).not.toBe("claude-opus-5-5");
  // Back to the default: Claude Code's own choice again.
  const back = await t.host.call("settings.setModel", { provider: "claude-subscription" });
  expect(back.info.model.model ?? "").toBe("");
}, 60_000);

test("another provider still needs its own key", async () => {
  await expect(t.host.call("settings.setModel", { provider: "anthropic", model: "claude-opus-5-5" })).rejects.toThrow(
    "Paste the token or key for Anthropic API",
  );
  const info = await t.host.call("server.info", {});
  expect(info.model.provider).toBe("claude-subscription");
});

test("a ChatGPT plan lists its models, and picking another keeps the sign-in: nothing to sign in to again", async () => {
  const { models } = await t.host.call("settings.listModels", { provider: "chatgpt-subscription" });
  expect(models.map((m) => [m.id, m.name])).toEqual([
    ["gpt-6.1-terra", "GPT-6.1 Terra"],
    ["gpt-6.1-sol", "GPT-6.1 Sol"],
  ]);
  // Signed in: the sign-in saved the plan with the model OpenCode offered (OpenCode keeps the sign-in itself).
  await t.host.call("settings.setModel", { provider: "chatgpt-subscription", model: "gpt-6.1-terra" });
  const { info } = await t.host.call("settings.setModel", {
    provider: "chatgpt-subscription",
    model: "gpt-6.1-sol",
    fastModel: "gpt-6.1-terra",
  });
  expect(info.model).toMatchObject({ provider: "chatgpt-subscription", model: "gpt-6.1-sol", fastModel: "gpt-6.1-terra" });
  // The plan has no model of its own to fall back on: one is always named.
  await expect(t.host.call("settings.setModel", { provider: "chatgpt-subscription" })).rejects.toThrow("Choose a model for ChatGPT plan");
  // Back to the subscription the other tests use.
  await t.host.call("settings.setModel", { provider: "claude-subscription", token: REAL_TOKEN });
});

test("voice calls (alpha) answer on their own model; typed messages stay on the chats' model", async () => {
  const { info } = await t.host.call("settings.setModel", {
    provider: "claude-subscription",
    model: "claude-opus-5-5",
    voiceModel: "claude-haiku-5-5",
  });
  // Saved in settings.json under model, as agents can set it too.
  expect(info.model).toMatchObject({ model: "claude-opus-5-5", voiceModel: "claude-haiku-5-5" });
  expect(JSON.parse(readFileSync(join(t.dirs.dataDir, "settings.json"), "utf8")).model.voiceModel).toBe("claude-haiku-5-5");

  // Off (the alpha): a call's message is a plain one, on the chats' model.
  t.fake.enqueue({ text: "Hi." });
  await t.ask(t.mainChatId, "hello", { via: "call" });
  expect(t.fake.mainRequests.at(-1)?.body.model).toBe("claude-opus-5-5");

  await t.host.call("settings.setAlpha", { id: "voiceCalls", enabled: true });
  t.fake.enqueue({ text: "Sure." });
  await t.ask(t.mainChatId, "what's on today", { via: "call" });
  expect(t.fake.mainRequests.at(-1)?.body.model).toBe("claude-haiku-5-5");
  t.fake.enqueue({ text: "Typed." });
  await t.ask(t.mainChatId, "and in writing");
  expect(t.fake.mainRequests.at(-1)?.body.model).toBe("claude-opus-5-5");

  // Same as chats: none chosen, a call answers on the chats' model.
  const back = await t.host.call("settings.setModel", { provider: "claude-subscription", model: "claude-opus-5-5" });
  expect(back.info.model.voiceModel).toBeUndefined();
  t.fake.enqueue({ text: "Still here." });
  await t.ask(t.mainChatId, "you there?", { via: "call" });
  expect(t.fake.mainRequests.at(-1)?.body.model).toBe("claude-opus-5-5");
  await t.host.call("settings.setAlpha", { id: "voiceCalls", enabled: false });
}, 90_000);
