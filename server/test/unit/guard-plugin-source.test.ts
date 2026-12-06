// The guard plugin is written out from a template string: an escape that the template turns into a real
// character (a "\n" in a string) broke the file, OpenCode skipped it silently and no turn ran (2026-11-16).
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CONTEXT_CAP, GUARD_PLUGIN_SOURCE } from "../../src/runtime/opencode/guard-plugin.ts";

test("the guard plugin written for OpenCode parses, and exports the guard", async () => {
  const out = new Bun.Transpiler({ loader: "js" }).scan(GUARD_PLUGIN_SOURCE);
  expect(out.exports).toContain("default");
  // An OpenCode 2 plugin: a default export with an id and a setup.
  const file = join(mkdtempSync(join(tmpdir(), "lm-guard-")), "index.js");
  writeFileSync(file, GUARD_PLUGIN_SOURCE);
  const mod = await import(file);
  expect(mod.default.id).toBe("krewbot.guard");
  expect(typeof mod.default.setup).toBe("function");
});

test("the plugin caps the provider's models at 200k (decision of 2026-11-22), never raises a limit, leaves the rest", async () => {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-plugin-"));
  const file = join(dir, "index.js");
  writeFileSync(file, GUARD_PLUGIN_SOURCE);
  const saved = { fetch: globalThis.fetch, bridge: process.env.KREWBOT_BRIDGE, provider: process.env.KREWBOT_OPENCODE_PROVIDER };
  globalThis.fetch = (async () => new Response("{}")) as unknown as typeof fetch; // the check-in, accepted
  process.env.KREWBOT_BRIDGE = "http://bridge.invalid";
  process.env.KREWBOT_OPENCODE_PROVIDER = "anthropic";
  type Limit = { context: number; input?: number; output: number };
  const catalog = new Map<string, { id: string; limit: Limit }>([
    ["big", { id: "big", limit: { context: 1_048_576, output: 131_072 } }],
    ["bigInput", { id: "bigInput", limit: { context: 1_048_576, input: 983_040, output: 65_536 } }],
    ["lowInput", { id: "lowInput", limit: { context: 1_048_576, input: 150_000, output: 65_536 } }],
    ["small", { id: "small", limit: { context: 128_000, output: 32_000 } }],
    ["none", { id: "none", limit: { context: 0, output: 0 } }],
  ]);
  const draft = {
    list: (provider: string) => (provider === "anthropic" ? [...catalog.values()].map((m) => structuredClone(m)) : []),
    update: (_p: string, id: string, f: (d: { limit: Limit }) => void) => f(catalog.get(id)!),
  };
  const hook = async () => {};
  const ctx = { model: { transform: (f: (d: typeof draft) => void) => f(draft) }, tool: { hook }, shell: { hook }, session: { hook } };
  try {
    const { default: plugin } = await import(`${file}?${Date.now()}`);
    await plugin.setup(ctx);
    expect(catalog.get("big")!.limit).toEqual({ context: CONTEXT_CAP, output: 131_072 });
    expect(catalog.get("bigInput")!.limit).toEqual({ context: CONTEXT_CAP, input: CONTEXT_CAP, output: 65_536 });
    expect(catalog.get("lowInput")!.limit).toEqual({ context: CONTEXT_CAP, input: 150_000, output: 65_536 });
    expect(catalog.get("small")!.limit).toEqual({ context: 128_000, output: 32_000 });
    expect(catalog.get("none")!.limit).toEqual({ context: 0, output: 0 });
  } finally {
    globalThis.fetch = saved.fetch;
    for (const [k, v] of [
      ["KREWBOT_BRIDGE", saved.bridge],
      ["KREWBOT_OPENCODE_PROVIDER", saved.provider],
    ] as const)
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    rmSync(dir, { recursive: true, force: true });
  }
});
