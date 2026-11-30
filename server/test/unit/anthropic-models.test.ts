// F1: Anthropic's model list keeps itself current. With an Anthropic API key, Anthropic's own list; otherwise
// models.dev's; the newest model of each family that takes tools; the built-in list when neither answers.
import { expect, test } from "bun:test";
import { ANTHROPIC_MODELS, ModelCatalog, parseAnthropicModels, parseModelsDevAnthropic } from "../../src/runtime/model-catalog.ts";

// models.dev's shape, as on 2026-11-26, plus a model that came out "later" (Opus 6) to show it appears by itself.
const modelsDev = (extra: Record<string, unknown> = {}) => ({
  anthropic: {
    models: {
      "claude-opus-4-5": { name: "Claude Opus 4.5 (latest)", tool_call: true, status: "deprecated", release_date: "2025-11-24" },
      "claude-opus-4-8": { name: "Claude Opus 4.8", tool_call: true, release_date: "2026-05-28" },
      "claude-opus-5-5": { name: "Claude Opus 5.5", tool_call: true, release_date: "2026-09-22" },
      "claude-sonnet-5-5": { name: "Claude Sonnet 5.5", tool_call: true, release_date: "2026-09-28" },
      "claude-sonnet-5-5-20260928": { name: "Claude Sonnet 5.5", tool_call: true, release_date: "2026-09-28" },
      "claude-haiku-5-5": { name: "Claude Haiku 5.5", tool_call: true, release_date: "2026-10-07" },
      "claude-fable-5-1": { name: "Claude Fable 5.1", tool_call: true, release_date: "2026-09-01" },
      "claude-fable-5-2": { name: "Claude Fable 5.2", tool_call: true, release_date: "2026-11-09" },
      "claude-embed-1": { name: "No tools", tool_call: false, release_date: "2026-11-20" },
      ...extra,
    },
  },
});

test("models.dev: the newest of each family that takes tools, in menu order", () => {
  expect(parseModelsDevAnthropic(modelsDev()).map((m) => [m.id, m.name])).toEqual([
    ["claude-opus-5-5", "Claude Opus 5.5"],
    ["claude-sonnet-5-5", "Claude Sonnet 5.5"],
    ["claude-haiku-5-5", "Claude Haiku 5.5"],
    ["claude-fable-5-2", "Claude Fable 5.2"],
  ]);
  // A new model shows by itself, no release needed.
  const later = parseModelsDevAnthropic(
    modelsDev({ "claude-opus-6": { name: "Claude Opus 6 (latest)", tool_call: true, release_date: "2027-01-10" } }),
  );
  expect(later[0]).toEqual({ id: "claude-opus-6", name: "Claude Opus 6", free: false });
  expect(parseModelsDevAnthropic({})).toEqual([]);
});

test("Anthropic's own list (with a key): newest of each family", () => {
  const body = {
    data: [
      { id: "claude-opus-5-5", display_name: "Claude Opus 5.5", created_at: "2026-09-22T00:00:00Z", type: "model" },
      { id: "claude-opus-4-8", display_name: "Claude Opus 4.8", created_at: "2026-05-28T00:00:00Z", type: "model" },
      { id: "claude-haiku-5-5", display_name: "Claude Haiku 5.5", created_at: "2026-10-07T00:00:00Z", type: "model" },
    ],
  };
  expect(parseAnthropicModels(body).map((m) => m.id)).toEqual(["claude-opus-5-5", "claude-haiku-5-5"]);
});

test("where the list comes from: Anthropic with the key, models.dev without, built in when neither answers", async () => {
  const asked: string[] = [];
  let modelsDevUp = true;
  const fetchFn = (async (url: string, init?: RequestInit) => {
    asked.push(url);
    if (url === "https://models.dev/api.json")
      return modelsDevUp ? new Response(JSON.stringify(modelsDev())) : new Response("down", { status: 503 });
    if (url === "http://proxy.test/v1/models?limit=1000") {
      expect((init?.headers as Record<string, string>)["x-api-key"]).toBe("proxy-token");
      return new Response(JSON.stringify({ data: [{ id: "claude-opus-5-5", display_name: "Claude Opus 5.5", created_at: "2026-09-22" }] }));
    }
    return new Response("no", { status: 404 });
  }) as unknown as typeof fetch;
  let keyed = true;
  const access = { keyed: () => keyed, endpoint: () => ({ baseUrl: "http://proxy.test", token: "proxy-token" }) };

  // The Anthropic API with its key: Anthropic's list. The subscription: models.dev's.
  expect((await new ModelCatalog(fetchFn, Date.now, access).list("anthropic")).map((m) => m.id)).toEqual(["claude-opus-5-5"]);
  expect((await new ModelCatalog(fetchFn, Date.now, access).list("claude-subscription")).length).toBe(4);
  // The Anthropic API tile before its key is saved: models.dev's.
  keyed = false;
  expect((await new ModelCatalog(fetchFn, Date.now, access).list("anthropic")).length).toBe(4);
  // Nothing answers: the built-in list, never an empty menu.
  modelsDevUp = false;
  expect(await new ModelCatalog(fetchFn, Date.now, access).list("claude-subscription")).toEqual(ANTHROPIC_MODELS);
  // Kept for hours: a second ask doesn't fetch again.
  modelsDevUp = true;
  const catalog = new ModelCatalog(fetchFn, Date.now, access);
  await catalog.list("claude-subscription");
  const before = asked.length;
  await catalog.list("claude-subscription");
  expect(asked.length).toBe(before);
});
