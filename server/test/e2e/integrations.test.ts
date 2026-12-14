// "More options" through a real server: OpenCode's providers listed by the bundled OpenCode itself (no network: models
// are never fetched, models.dev's docs come from a fake), a key checked and kept (a fake OpenCode side: no provider is
// called), another provider's sign-in through the same sign-in flow, model servers found, and the model set to one of
// them and back. Owner only.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { ModelCatalog } from "../../src/runtime/model-catalog.ts";
import { Integrations } from "../../src/runtime/integrations.ts";
import { SubscriptionSignIn } from "../../src/runtime/sign-in.ts";

let t: TestServer;
let guest: Awaited<ReturnType<TestServer["connect"]>>;
const modelsDev = { deepseek: { name: "DeepSeek", doc: "https://api-docs.deepseek.com/quick_start/pricing", models: {} } };
beforeAll(async () => {
  const fake = (async (url: string) =>
    url === "https://models.dev/api.json"
      ? new Response(JSON.stringify(modelsDev))
      : new Response("no", { status: 404 })) as unknown as typeof fetch;
  t = await startTestServer({ modelCatalog: new ModelCatalog(fake) });
  const devices = t.app.services.devices as unknown as {
    addDevice(name: string, platform: string, isHost: boolean): Promise<{ token: string }>;
  };
  guest = await t.connect(t.baseUrl, (await devices.addDevice("Guest's iPhone", "iphone", false)).token);
  const account = t.app.services.account as unknown as { roleOf: (d: { name?: string }) => string | undefined };
  account.roleOf = (d) => (d.name === "Guest's iPhone" ? "guest" : "owner");
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

test("the bundled OpenCode's providers: plans and keys, the best known first, with where to get a key", async () => {
  const { integrations } = await t.host.call("settings.integrations.list", {});
  expect(integrations.length).toBeGreaterThan(100);
  expect(integrations.slice(0, 4).map((i) => i.id)).toEqual(["anthropic", "openai", "google", "openrouter"]);
  expect(integrations.find((i) => i.id === "openai")).toMatchObject({ kind: "plan", builtIn: "openai" });
  expect(integrations.find((i) => i.id === "deepseek")).toMatchObject({
    kind: "key",
    subscription: false,
    keyUrl: "https://platform.deepseek.com/api_keys",
    docUrl: "https://api-docs.deepseek.com/quick_start/pricing",
    connected: false,
  });
  const xai = integrations.find((i) => i.id === "xai")!;
  expect(xai.kind).toBe("plan");
  expect(xai.methods.filter((m) => m.kind === "plan").map((m) => m.label)).toEqual(["SuperGrok Subscription"]);
  for (const id of ["github-copilot", "poe"]) expect(integrations.find((i) => i.id === id)?.kind).toBe("plan");
  for (const id of ["zai-coding-plan", "minimax-coding-plan", "kimi-code-plan-global", "alibaba-coding-plan"])
    expect(integrations.find((i) => i.id === id)).toMatchObject({ kind: "key", subscription: true });
  expect(integrations.some((i) => i.id === "opencode")).toBe(false);
}, 60_000);

test("a key checked and kept; the model set to that provider (and refused before it's connected), then back", async () => {
  const kept = new Set<string>();
  const real = t.app.services.integrations;
  t.app.services.integrations = new Integrations({
    integrations: async () => ({
      list: [{ id: "deepseek", name: "DeepSeek", methods: [{ type: "key" }], connections: [] }] as never,
      connected: [...kept],
    }),
    connectKey: async (id, key) => {
      if (key !== "sk-good-key-1") return { ok: false, error: "The provider refused the key: Authentication Fails" };
      kept.add(id);
      return {
        ok: true,
        models: [
          { id: "deepseek-flash", name: "DeepSeek V4.1 Flash", released: 2 },
          { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", released: 1 },
        ],
      };
    },
    signedInModels: async (id) => (kept.has(id) ? [{ id: "deepseek-v4-pro", name: "DeepSeek V4 Pro" }] : []),
  });
  try {
    await expect(
      t.host.call("settings.setModel", { provider: "opencode-integration", integration: "deepseek", model: "deepseek-v4-pro" }),
    ).rejects.toThrow("Connect deepseek first");
    expect(await t.host.call("settings.integrations.setKey", { integration: "deepseek", key: "sk-bad-key-1" })).toEqual({
      ok: false,
      error: "The provider refused the key: Authentication Fails",
      models: [],
    });
    const ok = await t.host.call("settings.integrations.setKey", { integration: "deepseek", key: "sk-good-key-1" });
    expect(ok).toMatchObject({ ok: true, model: "deepseek-v4-pro", fastModel: "deepseek-flash" });
    expect(ok.models.map((m) => m.id)).toEqual(["deepseek-flash", "deepseek-v4-pro"]);
    // A guest can neither add a key nor switch the provider.
    await expect(guest.call("settings.integrations.setKey", { integration: "deepseek", key: "sk-good-key-1" })).rejects.toThrow(
      "only its owner",
    );
    await expect(
      guest.call("settings.setModel", { provider: "opencode-integration", integration: "deepseek", model: "x" }),
    ).rejects.toThrow("only its owner");

    const { info } = await t.host.call("settings.setModel", {
      provider: "opencode-integration",
      integration: "deepseek",
      model: ok.model!,
      fastModel: ok.fastModel!,
    });
    expect(info.model).toMatchObject({
      provider: "opencode-integration",
      integration: "deepseek",
      model: "deepseek-v4-pro",
      fastModel: "deepseek-flash",
    });
    const file = t.app.services.settings.file.value.model!;
    expect(file).toMatchObject({ provider: "opencode-integration", integration: "deepseek" });
    expect(JSON.stringify(t.app.services.settings.file.value)).not.toContain("sk-good-key-1");
    // Another model of it: the provider in use, no integration named.
    await t.host.call("settings.setModel", { provider: "opencode-integration", model: "deepseek-flash" });
    expect((await t.host.call("server.info", {})).model).toMatchObject({ integration: "deepseek", model: "deepseek-flash" });
    expect((await t.host.call("settings.listModels", { provider: "opencode-integration" })).models).toEqual([
      { id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", free: false },
    ]);
    await expect(
      t.host.call("settings.setModel", { provider: "opencode-integration", integration: "openai", model: "gpt-x" }),
    ).rejects.toThrow("openai is built in");

    // Back to a built-in provider: no integration left in the settings.
    const back = await t.host.call("settings.setModel", { provider: "claude-subscription", token: "sk-ant-oat01-back-to-claude-token" });
    expect(back.info.model.provider).toBe("claude-subscription");
    expect(back.info.model.integration).toBeUndefined();
    expect(t.app.services.settings.file.value.model?.integration).toBeUndefined();
  } finally {
    t.app.services.integrations = real;
  }
});

test("another provider's sign-in runs through the same flow; when done, that provider and its model are in use", async () => {
  let finish!: (v: { models: Array<{ id: string; name: string; released: number }> }) => void;
  const asked: unknown[] = [];
  const real = t.app.services.signIn;
  t.app.services.signIn = new SubscriptionSignIn({
    claudeExecutable: "/usr/bin/false",
    opencode: {
      start: async (integration, methods) => {
        asked.push([integration, methods.map((re) => [re.test("device"), re.test("browser-device")])]);
        return {
          url: "https://github.com/login/device",
          instructions: "Enter code: ABCD-1234",
          finished: new Promise((r) => (finish = r)),
          stop() {},
        };
      },
      reload: async () => {},
    },
    save: (provider, token, model, integration) =>
      t.app.services.settings.setModel(provider, token, { ...(model ? { model } : {}), integration }),
    open: () => {},
  });
  try {
    await expect(
      guest.call("settings.signIn.start", { provider: "opencode-integration", integration: "github-copilot", here: false }),
    ).rejects.toThrow("only its owner");
    await expect(t.host.call("settings.signIn.start", { provider: "opencode-integration", here: false })).rejects.toThrow(
      "Name the provider",
    );
    const started = await t.host.call("settings.signIn.start", {
      provider: "opencode-integration",
      integration: "github-copilot",
      method: "device",
      here: false,
    });
    expect(asked).toEqual([["github-copilot", [[true, false]]]]);
    expect(started.state).toEqual({ phase: "waiting", url: "https://github.com/login/device", userCode: "ABCD-1234", canPasteCode: false });
    finish({
      models: [
        { id: "gpt-6.1", name: "GPT-6.1", released: 2 },
        { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", released: 1 },
      ],
    });
    let state = started.state;
    for (let i = 0; i < 100 && state.phase === "waiting"; i++) {
      await Bun.sleep(20);
      state = (await t.host.call("settings.signIn.status", { id: started.id })).state;
    }
    expect(state).toEqual({ phase: "done", provider: "opencode-integration", model: "gpt-6.1" });
    expect((await t.host.call("server.info", {})).model).toMatchObject({
      provider: "opencode-integration",
      integration: "github-copilot",
      model: "gpt-6.1",
    });
  } finally {
    t.app.services.signIn = real;
  }
});

test("model servers on this machine: found with their models, owner only; none on a hosted assistant", async () => {
  const real = t.app.services.detectLocalServers;
  t.app.services.detectLocalServers = async () => [
    { kind: "ollama", name: "Ollama", url: "http://127.0.0.1:11434", models: ["qwen3.5:9b"] },
  ];
  try {
    expect(await t.host.call("settings.localServers.detect", {})).toEqual({
      servers: [{ kind: "ollama", name: "Ollama", url: "http://127.0.0.1:11434", models: ["qwen3.5:9b"] }],
    });
    await expect(guest.call("settings.localServers.detect", {})).rejects.toThrow("only its owner");
    t.app.services.settings.file.update((d) => void (d.gateway = { url: "https://gateway.example" } as never));
    expect(await t.host.call("settings.localServers.detect", {})).toEqual({ servers: [] });
  } finally {
    t.app.services.settings.file.update((d) => void delete d.gateway);
    t.app.services.detectLocalServers = real;
  }
});
