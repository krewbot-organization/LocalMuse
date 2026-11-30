import { describe, expect, test } from "bun:test";
import {
  ModelCatalog,
  parseOpenCodeFree,
  parseOpenRouter,
  parseOpenRouterHosting,
  parseOpenRouterProviders,
} from "../../src/runtime/model-catalog.ts";

const body = {
  data: [
    {
      id: "z-ai/glm-5:free",
      name: "Z.AI: GLM 5 (free)",
      pricing: { prompt: "0", completion: "0" },
      supported_parameters: ["tools", "max_tokens"],
    },
    {
      id: "anthropic/claude-opus-5.5",
      name: "Anthropic: Claude Opus 5.5",
      pricing: { prompt: "0.000015", completion: "0.000075" },
      supported_parameters: ["tools"],
    },
    { id: "some/no-tools", name: "No tools", pricing: { prompt: "0", completion: "0" }, supported_parameters: ["max_tokens"] },
    { name: "no id" },
  ],
};

describe("model catalog", () => {
  test("lists OpenRouter's models that take tools, by name, saying which are free", () => {
    expect(parseOpenRouter(body)).toEqual([
      { id: "anthropic/claude-opus-5.5", name: "Anthropic: Claude Opus 5.5", free: false },
      { id: "z-ai/glm-5:free", name: "Z.AI: GLM 5 (free)", free: true },
    ]);
    expect(parseOpenRouter({ nope: 1 })).toEqual([]);
  });

  test("fetches once per 6 hours, keeps the last list when the fetch fails, and lists nothing for other providers", async () => {
    let calls = 0;
    let fail = false;
    let now = 0;
    const fake = (async () => {
      calls++;
      if (fail) throw new Error("offline");
      return new Response(JSON.stringify(body));
    }) as unknown as typeof fetch;
    const c = new ModelCatalog(fake, () => now);
    expect((await c.list("openrouter")).length).toBe(2);
    expect((await c.list("openrouter")).length).toBe(2);
    expect(calls).toBe(1);
    now += 7 * 60 * 60_000;
    fail = true;
    expect((await c.list("openrouter")).length).toBe(2);
    expect(calls).toBe(2);
    expect(await c.list("openai")).toEqual([]);
    expect(calls).toBe(2);
  });

  test("nothing at all when the first fetch fails", async () => {
    const c = new ModelCatalog((async () => new Response("down", { status: 503 })) as unknown as typeof fetch);
    expect(await c.list("openrouter")).toEqual([]);
  });

  test("OpenCode's free models: free, not deprecated, taking tools (what OpenCode offers without a key)", () => {
    const md: { opencode: { models: Record<string, Record<string, unknown>> } } = {
      opencode: {
        models: {
          "deepseek-v4.1-flash-free": { name: "DeepSeek V4.1 Flash Free", cost: { input: 0, output: 0 }, tool_call: true },
          "old-free": { name: "Old", cost: { input: 0, output: 0 }, tool_call: true, status: "deprecated" },
          paid: { name: "Paid", cost: { input: 1, output: 2 }, tool_call: true },
          "no-tools-free": { name: "No tools", cost: { input: 0, output: 0 }, tool_call: false },
        },
      },
    };
    expect(parseOpenCodeFree(md)).toEqual([
      {
        id: "deepseek-v4.1-flash-free",
        name: "DeepSeek V4.1 Flash Free",
        free: true,
        privacy: { keepsData: false },
        hostedIn: ["US", "EU"],
      },
    ]);
    // Labelled from OpenCode's docs: the ones that keep nothing first; one the table doesn't know counts as keeping data.
    md.opencode.models["inkling-2-small-free"] = { name: "Inkling", cost: { input: 0, output: 0 }, tool_call: true };
    md.opencode.models["new-free"] = { name: "A New One", cost: { input: 0, output: 0 }, tool_call: true };
    expect(parseOpenCodeFree(md).map((m) => [m.id, m.privacy])).toEqual([
      ["deepseek-v4.1-flash-free", { keepsData: false }],
      ["new-free", { keepsData: true, note: "OpenCode hasn't said what it keeps" }],
      ["inkling-2-small-free", { keepsData: true, note: "Kept and may be used for training" }],
    ]);
    expect(parseOpenCodeFree({})).toEqual([]);
  });

  test("OpenCode's free models run in the US and EU, LongCat in China (OpenCode's docs)", () => {
    const md = {
      opencode: {
        models: {
          "deepseek-v4.1-flash-free": { name: "DeepSeek", cost: { input: 0, output: 0 }, tool_call: true },
          "longcat-2.5-free": { name: "LongCat", cost: { input: 0, output: 0 }, tool_call: true },
        },
      },
    };
    expect(Object.fromEntries(parseOpenCodeFree(md).map((m) => [m.id, m.hostedIn]))).toEqual({
      "deepseek-v4.1-flash-free": ["US", "EU"],
      "longcat-2.5-free": ["CN"],
    });
  });

  const providers = {
    data: [
      { name: "DeepInfra", headquarters: "US", datacenters: null },
      { name: "Alibaba", headquarters: "CN", datacenters: ["SG", "CN", "SG"] },
      { name: "Mystery", headquarters: null, datacenters: null },
      { name: "Odd", headquarters: "usa", datacenters: ["??"] },
    ],
  };
  const endpoints = {
    data: {
      endpoints: [
        { provider_name: "DeepInfra" },
        { provider_name: "Alibaba" },
        { provider_name: "DeepInfra" },
        { provider_name: "Mystery" },
      ],
    },
  };

  test("OpenRouter hosts: their datacenters' countries, else their home country, else nothing", () => {
    expect([...parseOpenRouterProviders(providers)]).toEqual([
      ["DeepInfra", ["US"]],
      ["Alibaba", ["SG", "CN"]],
    ]);
    expect(parseOpenRouterProviders({})).toEqual(new Map());
  });

  test("an OpenRouter model runs in every country of its hosts; a host with none known adds none", () => {
    expect(parseOpenRouterHosting(endpoints, parseOpenRouterProviders(providers))).toEqual({
      countries: ["CN", "SG", "US"],
      hosts: [
        { name: "DeepInfra", countries: ["US"] },
        { name: "Alibaba", countries: ["SG", "CN"] },
        { name: "Mystery", countries: [] },
      ],
    });
    expect(parseOpenRouterHosting({}, new Map())).toEqual({ countries: [], hosts: [] });
  });

  test("hosting: fetched per model and kept 6 hours, the hosts' list shared; none for other providers or odd IDs", async () => {
    const urls: string[] = [];
    let fail = false;
    let now = 0;
    const fake = (async (url: string) => {
      urls.push(url);
      if (fail) throw new Error("offline");
      return new Response(JSON.stringify(url.endsWith("/providers") ? providers : endpoints));
    }) as unknown as typeof fetch;
    const c = new ModelCatalog(fake, () => now);
    const want = { countries: ["CN", "SG", "US"], hosts: expect.any(Array) };
    expect(await c.hosting("openrouter", "deepseek/deepseek-chat-v3.1")).toEqual(want);
    expect(await c.hosting("openrouter", "deepseek/deepseek-chat-v3.1")).toEqual(want);
    expect(await c.hosting("openrouter", "qwen/qwen3:free")).toEqual(want);
    expect(urls).toEqual([
      "https://openrouter.ai/api/v1/providers",
      "https://openrouter.ai/api/v1/models/deepseek/deepseek-chat-v3.1/endpoints",
      "https://openrouter.ai/api/v1/models/qwen/qwen3%3Afree/endpoints",
    ]);
    now += 7 * 60 * 60_000;
    fail = true;
    expect(await c.hosting("openrouter", "deepseek/deepseek-chat-v3.1")).toEqual(want); // the last answer
    expect(await c.hosting("openrouter", "never/seen")).toBeUndefined();
    expect(await c.hosting("openai", "gpt-5")).toBeUndefined();
    expect(await c.hosting("openrouter", "../../etc")).toBeUndefined();
  });
});
