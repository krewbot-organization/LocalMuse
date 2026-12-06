// Where models run (decision of 2026-11-13), as a device asks over RPC: OpenCode's free models carry their
// countries in the list, an OpenRouter model's are asked one model at a time, and a provider that can't say
// answers with no hosting. OpenRouter and models.dev are stood in for by a fake fetch.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { ModelCatalog } from "../../src/runtime/model-catalog.ts";
import { startTestServer, type TestServer } from "../support/harness.ts";

const answers: Record<string, unknown> = {
  "https://models.dev/api.json": {
    opencode: {
      models: {
        "deepseek-v4.1-flash-free": { name: "DeepSeek V4.1 Flash Free", cost: { input: 0, output: 0 }, tool_call: true },
        "longcat-2.5-free": { name: "LongCat 2.5 Free", cost: { input: 0, output: 0 }, tool_call: true },
      },
    },
  },
  "https://openrouter.ai/api/v1/providers": {
    data: [
      { name: "DeepInfra", headquarters: "US", datacenters: null },
      { name: "Moonshot AI", headquarters: "CN", datacenters: ["SG"] },
    ],
  },
  "https://openrouter.ai/api/v1/models/moonshotai/kimi-k3/endpoints": {
    data: { endpoints: [{ provider_name: "DeepInfra" }, { provider_name: "Moonshot AI" }, { provider_name: "Unlisted" }] },
  },
};
const fake = (async (url: string) =>
  url in answers ? new Response(JSON.stringify(answers[url])) : new Response("no", { status: 404 })) as unknown as typeof fetch;

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ modelCatalog: new ModelCatalog(fake) });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

test("OpenCode's free models say where they run in the list", async () => {
  const { models } = await t.host.call("settings.listModels", { provider: "opencode-free" });
  expect(Object.fromEntries(models.map((m) => [m.id, m.hostedIn]))).toEqual({
    "deepseek-v4.1-flash-free": ["US", "EU"],
    "longcat-2.5-free": ["CN"],
  });
});

test("an OpenRouter model runs wherever its hosts are; one OpenRouter doesn't place adds no country", async () => {
  expect(await t.host.call("settings.modelHosting", { provider: "openrouter", model: "moonshotai/kimi-k3" })).toEqual({
    hosting: {
      countries: ["SG", "US"],
      hosts: [
        { name: "DeepInfra", countries: ["US"] },
        { name: "Moonshot AI", countries: ["SG"] },
        { name: "Unlisted", countries: [] },
      ],
    },
  });
});

test("no hosting when it can't be told: another provider, or a model OpenRouter doesn't know", async () => {
  expect(await t.host.call("settings.modelHosting", { provider: "openai", model: "gpt-5" })).toEqual({});
  expect(await t.host.call("settings.modelHosting", { provider: "openrouter", model: "nobody/nothing" })).toEqual({});
});
