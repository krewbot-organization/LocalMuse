// "More options" (runtime/integrations.ts): OpenCode's integrations as the picker lists them, a key checked before
// OpenCode keeps it, the model to start with, and model servers found on this machine (fake HTTP servers).
import { afterAll, expect, test } from "bun:test";
import { catalog, detectLocalServers, Integrations, pickModels } from "../../src/runtime/integrations.ts";
import { keyError, type OpenCodeIntegration } from "../../src/runtime/opencode/opencode-engine.ts";

// As OpenCode 2.3.2's integration.list says them.
const LIST = [
  { id: "zeta", name: "Zeta AI", methods: [{ type: "key" }, { type: "env", names: ["ZETA_API_KEY"] }], connections: [] },
  { id: "deepseek", name: "DeepSeek", methods: [{ type: "key" }, { type: "env", names: ["DEEPSEEK_API_KEY"] }], connections: [] },
  {
    id: "xai",
    name: "xAI",
    methods: [
      { type: "key", label: "Manually enter API Key" },
      { id: "device", type: "oauth", label: "SuperGrok Subscription" },
    ],
    connections: [],
  },
  {
    id: "github-copilot",
    name: "GitHub Copilot",
    methods: [{ id: "device", type: "oauth", label: "Login with GitHub Copilot" }],
    connections: [],
  },
  { id: "zai-coding-plan", name: "Z.AI Coding Plan", methods: [{ type: "key" }], connections: [] },
  {
    id: "openai",
    name: "OpenAI",
    methods: [{ type: "key" }, { id: "chatgpt-token-sharing", type: "oauth", label: "Sign in with ChatGPT" }],
    connections: [],
  },
  { id: "opencode", name: "OpenCode Console", methods: [{ type: "key" }], connections: [] },
  {
    id: "claude-agent",
    name: "Claude Agent",
    methods: [{ id: "claude-login", type: "external", label: "Claude Code login" }],
    connections: [],
  },
  {
    id: "cloudflare-workers-ai",
    name: "Cloudflare Workers AI",
    methods: [{ type: "key", label: "API key", form: [{ key: "accountId", title: "Account ID", required: true, type: "string" }] }],
    connections: [],
  },
] as unknown as OpenCodeIntegration[];

test("the catalog: best known first, plans and keys told apart, built-ins named, what can't be connected here left out", () => {
  const c = catalog(LIST, ["deepseek"]);
  expect(c.map((i) => i.id)).toEqual(["openai", "deepseek", "xai", "zai-coding-plan", "github-copilot", "zeta"]);
  expect(c.find((i) => i.id === "deepseek")).toEqual({
    id: "deepseek",
    name: "DeepSeek",
    kind: "key",
    subscription: false,
    methods: [{ kind: "key", label: "API key" }],
    keyUrl: "https://platform.deepseek.com/api_keys",
    connected: true,
  });
  expect(c.find((i) => i.id === "xai")).toMatchObject({
    kind: "plan",
    subscription: true,
    methods: [
      { kind: "key", label: "Manually enter API Key" },
      { kind: "plan", id: "device", label: "SuperGrok Subscription" },
    ],
  });
  expect(c.find((i) => i.id === "zai-coding-plan")).toMatchObject({ kind: "key", subscription: true });
  expect(c.find((i) => i.id === "openai")?.builtIn).toBe("openai");
  expect(c.find((i) => i.id === "zeta")?.keyUrl).toBeUndefined();
});

const m = (id: string, released: number, name = id) => ({ id, name, released });

test("the model to start with is the newest that isn't a small one; the fast model the newest small one", () => {
  expect(pickModels([m("deepseek-flash", 3, "DeepSeek V4.1 Flash"), m("deepseek-v4-pro", 2, "DeepSeek V4 Pro")])).toEqual({
    model: "deepseek-v4-pro",
    fastModel: "deepseek-flash",
  });
  expect(pickModels([m("MiniMax-M3", 1), m("MiniMax-M3.1-Flash", 2)])).toEqual({ model: "MiniMax-M3", fastModel: "MiniMax-M3.1-Flash" });
  expect(pickModels([m("glm-5.3", 1)])).toEqual({ model: "glm-5.3", fastModel: "glm-5.3" });
  expect(pickModels([])).toEqual({});
});

function service(connect: Parameters<typeof fakeDeps>[0]) {
  return new Integrations(fakeDeps(connect));
}
function fakeDeps(connect: (id: string, key: string, probe: string) => { ok: true } | { ok: false; error: string }) {
  const kept: string[] = [];
  return {
    kept,
    integrations: async () => ({ list: LIST, connected: kept }),
    connectKey: async (id: string, key: string, probe: (models: ReturnType<typeof m>[]) => string) => {
      const models = [m("deepseek-flash", 3, "DeepSeek V4.1 Flash"), m("deepseek-v4-pro", 2, "DeepSeek V4 Pro")];
      const r = connect(id, key, probe(models));
      if (!r.ok) return r;
      kept.push(id);
      return { ok: true as const, models };
    },
    signedInModels: async () => [],
  };
}

test("a key that works: checked on the fast model, kept, with the models and the suggested ones", async () => {
  const tried: unknown[] = [];
  const s = service((id, key, probe) => (tried.push([id, key, probe]), { ok: true }));
  expect(await s.setKey("deepseek", "  sk-good-123  ")).toEqual({
    ok: true,
    models: [
      { id: "deepseek-flash", name: "DeepSeek V4.1 Flash" },
      { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" },
    ],
    model: "deepseek-v4-pro",
    fastModel: "deepseek-flash",
  });
  expect(tried).toEqual([["deepseek", "sk-good-123", "deepseek-flash"]]);
  expect(await s.connected("deepseek")).toBe(true);
});

test("a refused key, an unknown provider, a sign-in-only one and a built-in one: a plain error, nothing kept", async () => {
  const s = service(() => ({ ok: false, error: "The provider refused the key: Authentication Fails" }));
  expect(await s.setKey("deepseek", "sk-bad-1234")).toEqual({
    ok: false,
    error: "The provider refused the key: Authentication Fails",
    models: [],
  });
  expect((await s.setKey("nope", "sk-bad-1234")).error).toBe('OpenCode has no provider "nope".');
  expect((await s.setKey("github-copilot", "sk-bad-1234")).error).toBe("GitHub Copilot connects by signing in, not with a key.");
  expect((await s.setKey("openai", "sk-bad-1234")).error).toBe("OpenAI is built in: choose OpenAI instead.");
  expect(await s.connected("deepseek")).toBe(false);
});

test("OpenCode's provider errors read plainly", () => {
  expect(keyError({ _tag: "ProviderRequestError", reason: "authentication", status: 401, message: "Authentication Fails" })).toBe(
    "The provider refused the key: Authentication Fails",
  );
  expect(keyError(new Error("fetch failed"))).toBe("The provider didn't answer: fetch failed");
});

// Model servers: one answering as Ollama does (its OpenAI-compatible list), one refusing, one not there.
const ollama = Bun.serve({
  port: 0,
  fetch: (req) =>
    new URL(req.url).pathname === "/v1/models"
      ? Response.json({ object: "list", data: [{ id: "qwen3.5:9b" }, { id: "gemma4:12b" }] })
      : new Response("not found", { status: 404 }),
});
const refusing = Bun.serve({ port: 0, fetch: () => new Response("no", { status: 500 }) });
const gone = Bun.serve({ port: 0, fetch: () => new Response("") });
const gonePort = gone.port;
gone.stop(true);
afterAll(() => {
  ollama.stop(true);
  refusing.stop(true);
});

test("model servers found: the ones that answer, with their models", async () => {
  const found = await detectLocalServers([
    { kind: "ollama", name: "Ollama", url: `http://127.0.0.1:${ollama.port}` },
    { kind: "lmstudio", name: "LM Studio", url: `http://127.0.0.1:${refusing.port}` },
    { kind: "lmstudio", name: "LM Studio", url: `http://127.0.0.1:${gonePort}` },
  ]);
  expect(found).toEqual([{ kind: "ollama", name: "Ollama", url: `http://127.0.0.1:${ollama.port}`, models: ["qwen3.5:9b", "gemma4:12b"] }]);
});

test("a model server that never answers is given up on after 1.5 s", async () => {
  const silent = Bun.serve({ port: 0, fetch: () => new Promise<Response>(() => {}) });
  const started = Date.now();
  expect(await detectLocalServers([{ kind: "ollama", name: "Ollama", url: `http://127.0.0.1:${silent.port}` }])).toEqual([]);
  expect(Date.now() - started).toBeLessThan(3000);
  silent.stop(true);
});
