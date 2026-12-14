// The `krewbot` CLI as a person or an agent meets it (decisions of 2026-11-12, UX 16): help, a plain line
// when the server isn't running, the model's token without editing settings.json first, and expiry times
// with their zone.
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { cli, spawnCli } from "../support/cli.ts";
import { SubscriptionSignIn } from "../../src/runtime/sign-in.ts";
import { Integrations } from "../../src/runtime/integrations.ts";
import { REAL_TOKEN, readSecrets, startTestServer, type TestServer } from "../support/harness.ts";

let t: TestServer;
beforeAll(async () => {
  t = await startTestServer({ configureModel: false });
}, 30_000);
afterAll(async () => {
  await t?.stop();
}, 30_000);

describe("help", () => {
  test("help, --help and -h list the commands; a command's --help says how to use it", async () => {
    for (const flag of ["help", "--help", "-h"]) {
      const r = await cli(t, [flag]);
      expect(r.code).toBe(0);
      expect(r.out).toContain("Usage: krewbot <command>");
      expect(r.out).toMatch(/relay\s+whether this assistant is on the KrewBot relay/);
    }
    const secret = await cli(t, ["secret", "--help"]);
    expect(secret.code).toBe(0);
    expect(secret.out).toContain("krewbot secret set model-token [--provider <provider>]");
    expect((await cli(t, ["help", "relay"])).out).toContain("krewbot relay status");
  });

  test("an unknown command says so and lists the real ones", async () => {
    for (const args of [["frobnicate"], ["help", "frobnicate"]]) {
      const r = await cli(t, args);
      expect(r.code).toBe(2);
      expect(r.err).toContain("Unknown command: frobnicate");
      expect(r.err).toContain("Usage: krewbot <command>");
    }
  });

  test("a bare krewbot prints the help (the server is krewbot serve)", async () => {
    const r = await cli(t, []);
    expect(r.code).toBe(0);
    expect(r.out).toContain("Usage: krewbot <command>");
    expect((await cli(t, ["push", "--help"])).out).toContain("The published KrewBot iPhone app needs none of this");
  });
});

test("with no server running, it says how to start one instead of a connection error", async () => {
  const empty = mkdtempSync(join(tmpdir(), "lm-cli-"));
  const p = Bun.spawn(["bun", "src/main.ts", "status"], {
    env: { ...process.env, KREWBOT_DATA_DIR: empty, KREWBOT_USER_DIR: empty, KREWBOT_PORT: "1" },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited]);
  expect(code).toBe(1);
  expect(err.trim()).toMatch(/^KrewBot server isn't running\. Start it /);
  expect(err).not.toContain("ECONNREFUSED");
});

describe("secret set model-token", () => {
  test("without a provider in settings.json, the token's form says which; it never lands in the file", async () => {
    expect((await t.host.call("server.info", {})).model.provider).toBeUndefined();
    const r = await cli(t, ["secret", "set", "model-token"], `${REAL_TOKEN}\n`);
    expect(r.err).toBe("");
    expect(r.out).toContain("Model provider: claude-subscription.");
    expect((await t.host.call("server.info", {})).model.provider).toBe("claude-subscription");
    expect(readFileSync(join(t.dirs.dataDir, "settings.json"), "utf8")).not.toContain(REAL_TOKEN);
    expect(readSecrets(t.dirs.dataDir)).toContain(REAL_TOKEN);
  });

  test("--provider picks one; a provider without a default model asks for --model", async () => {
    const noModel = await cli(t, ["secret", "set", "model-token", "--provider", "openai"], "sk-whatever-0123456789");
    expect(noModel.code).toBe(2);
    expect(noModel.err).toContain("OpenAI needs a model too: add --model <model>");
    const ok = await cli(t, ["secret", "set", "model-token", "--provider", "openai", "--model", "gpt-5"], "sk-whatever-0123456789");
    expect(ok.code).toBe(0);
    expect((await t.host.call("server.info", {})).model).toMatchObject({ provider: "openai", model: "gpt-5" });
    const bad = await cli(t, ["secret", "set", "model-token", "--provider", "nope"], "x");
    expect(bad.code).toBe(2);
    expect(bad.err).toContain("--provider is one of: claude-subscription, anthropic");
  });

  test("nothing piped in saves nothing", async () => {
    const r = await cli(t, ["secret", "set", "tavily-key"], "");
    expect(r.code).toBe(2);
    expect(r.err).toContain("Nothing on stdin");
  });
});

test("the server's refusals come out as one line, not a stack", async () => {
  const r = await cli(t, ["passcode", "set"], "12");
  expect(r.code).toBe(2);
  expect(r.err.trim()).toBe("The passcode is 4 digits.");
  const ok = await cli(t, ["passcode", "set"], "1234\n");
  expect(ok.out).toContain("Passcode set.");
  const again = await cli(t, ["passcode", "set"], "5678\n");
  expect(again.code).toBe(1);
  expect(again.err).toContain("A passcode is set already.");
  expect(again.err).not.toContain("    at ");
});

test("push set-key checks its flags before reading stdin", async () => {
  const r = await cli(t, ["push", "set-key"]);
  expect(r.code).toBe(2);
  expect(r.err.trim()).toBe("Usage: krewbot push set-key --key-id <Key ID> --team-id <Team ID> < AuthKey_XXXXXXXXXX.p8");
  const empty = await cli(t, ["push", "set-key", "--key-id", "K", "--team-id", "T"], "");
  expect(empty.code).toBe(2);
  expect(empty.err).toContain("Nothing on stdin.");
});

test("sign-in chatgpt prints the page and the code, waits, and says when the plan is the model", async () => {
  let finish!: (v: { models: Array<{ id: string; name: string; released: number }> }) => void;
  const saved: unknown[] = [];
  const real = t.app.services.signIn;
  t.app.services.signIn = new SubscriptionSignIn({
    claudeExecutable: "/usr/bin/false",
    opencode: {
      start: async () => ({
        url: "https://auth.openai.com/codex/device",
        instructions: "Enter code: ABCD-1234",
        finished: new Promise((r) => (finish = r)),
        stop() {},
      }),
      reload: async () => {},
    },
    save: async (p, tok, model, integration) => void saved.push([p, tok, model, integration]),
    open: () => {},
  });
  try {
    const p = spawnCli(t, ["sign-in", "chatgpt"]);
    const reader = p.stdout.getReader();
    let out = "";
    while (!out.includes("Waiting")) {
      const r = await reader.read();
      if (r.done) break;
      out += new TextDecoder().decode(r.value);
    }
    expect(out).toContain("https://auth.openai.com/codex/device");
    expect(out).toContain("ABCD-1234");
    finish({ models: [{ id: "gpt-5.5", name: "GPT-5.5", released: 0 }] });
    for (let r = await reader.read(); !r.done; r = await reader.read()) out += new TextDecoder().decode(r.value);
    expect(await p.exited).toBe(0);
    expect(out).toContain("Signed in: the model is your ChatGPT plan (gpt-5.5).");
    expect(saved).toEqual([["chatgpt-subscription", undefined, "gpt-5.5", undefined]]);
    expect((await cli(t, ["sign-in", "claude"])).code).toBe(2);
  } finally {
    t.app.services.signIn = real;
  }
});

test("providers lists OpenCode's others; secret set provider-key checks the key, and that provider is the model", async () => {
  const kept = new Set<string>();
  const real = t.app.services.integrations;
  t.app.services.integrations = new Integrations({
    integrations: async () => ({
      list: [
        { id: "deepseek", name: "DeepSeek", methods: [{ type: "key" }], connections: [] },
        { id: "xai", name: "xAI", methods: [{ id: "device", type: "oauth", label: "SuperGrok Subscription" }], connections: [] },
      ] as never,
      connected: [...kept],
    }),
    connectKey: async (id, key) => {
      if (key !== "sk-good-cli-key") return { ok: false, error: "The provider refused the key." };
      kept.add(id);
      return { ok: true, models: [{ id: "deepseek-v4-pro", name: "DeepSeek V4 Pro", released: 1 }] };
    },
    signedInModels: async () => [],
  });
  try {
    const list = await cli(t, ["providers"]);
    expect(list.out).toMatch(/^deepseek\s+DeepSeek\s+key {2}https:\/\/platform\.deepseek\.com\/api_keys$/m);
    expect(list.out).toMatch(/^xai\s+xAI\s+plan: krewbot sign-in xai/m);
    expect((await cli(t, ["providers", "grok"])).out.trim()).toBe("None.");
    expect((await cli(t, ["secret", "set", "provider-key"], "sk-good-cli-key\n")).code).toBe(2);
    const bad = await cli(t, ["secret", "set", "provider-key", "--provider", "deepseek"], "sk-bad-cli-key\n");
    expect(bad.code).toBe(1);
    expect(bad.err).toContain("The provider refused the key.");
    const good = await cli(t, ["secret", "set", "provider-key", "--provider", "deepseek"], "sk-good-cli-key\n");
    expect(good.code).toBe(0);
    expect(good.out).toContain("The key works. Model: deepseek deepseek-v4-pro");
    expect(t.app.services.settings.file.value.model).toMatchObject({
      provider: "opencode-integration",
      integration: "deepseek",
      model: "deepseek-v4-pro",
    });
  } finally {
    t.app.services.integrations = real;
  }
});

test("status and relay status in plain words; the optional passcode is never a todo", async () => {
  t.app.services.passcode.reset();
  const r = await cli(t, ["status"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("      passcode: none (optional: krewbot passcode set)");
  expect(r.out).not.toMatch(/^todo\s+.*passcode/m);
  const relay = await cli(t, ["relay", "status"]);
  expect(relay.out).toContain("This assistant's ID: ");
  expect(relay.out).not.toMatch(/: (ready|error|off)\b/);
});

test("`krewbot pair` piped prints one code, its expiry with the time zone, and returns", async () => {
  const r = await cli(t, ["pair"]);
  expect(r.code).toBe(0);
  expect(r.out).toContain("krewbot://pair?");
  expect(r.out).toMatch(/It works once, until (?:[A-Z][a-z]{2} \d{1,2} at )?\d{1,2}:\d{2} [AP]M [A-Z][A-Za-z0-9+:-]+\./);
});
