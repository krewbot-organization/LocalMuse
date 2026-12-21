// Run on this Mac's list from the channel's signed manifest, end to end through the RPCs the apps use. Recommended
// (no model named) takes a fresher list's new pick itself: downloaded in the background (server.info's `upgrade`, never
// the chat's card), never offered with Switch (no newRecommended, which older iPhones would show); choosing Recommended
// again applies it at once; picking a model, or a context length from an older app, is Advanced, which is never given
// another. A list for another channel, or an older one, is refused, and a changed file under the same id is never
// downloaded. The weights come from a local file server.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { startTestServer, type TestServer } from "../support/harness.ts";
import { configureTools } from "../../src/mcp/tools/configure.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const weights = (id: string) => Buffer.from(`weights of ${id}`);
const entry = (id: string) => ({
  id,
  name: id,
  file: `${id}.gguf`,
  sha256: createHash("sha256").update(weights(id)).digest("hex"),
  sizeBytes: weights(id).length,
  minMemoryGB: 32,
  slots: 1,
  minApp: "1.0.0",
});
let manifest = "";
const downloads: string[] = [];
const files = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/manifest.json")) return new Response(manifest);
    if (path.endsWith("/manifest.json.sig")) return new Response(sign(null, Buffer.from(manifest), privateKey).toString("base64"));
    const id = path
      .split("/")
      .pop()!
      .replace(/\.gguf$/, "");
    downloads.push(id);
    return new Response(weights(id));
  },
});
// Stamped as CI does: for dev, each with a higher serial.
let serial = 0;
const publish = (pick: string, ...ids: string[]) =>
  publishList({
    models: ids.map(entry),
    tiers: [{ minMemoryGB: 32, model: pick }],
    recommended: [{ minMemoryGB: 32, model: pick, context: 65_536 }],
  });
const publishList = (list: object, stamp: { channel?: string; serial?: number } = {}) => {
  manifest = JSON.stringify({ schema: 1, ...list, channel: "dev", serial: ++serial, ...stamp });
};

let t: TestServer;
const info = async () => (await t.host.call("server.info", {})).localModel!;
const settingsModel = () => JSON.parse(readFileSync(join(t.dirs.dataDir, "settings.json"), "utf8")).model;
async function until(what: () => Promise<boolean>, ms = 20_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (await what()) return;
  throw new Error("timed out");
}

beforeAll(async () => {
  publish("old", "old");
  process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL = `http://127.0.0.1:${files.port}/models/llm/dev/manifest.json`;
  process.env.KREWBOT_LOCAL_MODEL_BASE_URL = `http://127.0.0.1:${files.port}/models/llm/`;
  process.env.KREWBOT_UPDATE_CHANNEL = "dev";
  t = await startTestServer({
    // The fake is a Bun script. It cannot run as the packaged native model executable on a Mac.
    sandbox: false,
    configureModel: false,
    localModel: {
      hardware: { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 16 * 2 ** 30 },
      binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
      manifestKey: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64"),
    },
  });
  await t.app.services.localModel.refreshList();
}, 30_000);
afterAll(async () => {
  await t?.stop();
  files.stop(true);
  delete process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL;
  delete process.env.KREWBOT_LOCAL_MODEL_BASE_URL;
  delete process.env.KREWBOT_UPDATE_CHANNEL;
}, 30_000);

test("Recommended takes a newer pick in the background, never offered; choosing a model or a context is Advanced", async () => {
  expect(await info()).toMatchObject({ recommended: "old", models: [expect.objectContaining({ id: "old" })] });
  // First run: "Run on this Mac" with no model named is Recommended; settings.json's model stays empty.
  const { info: first } = await t.host.call("settings.setModel", { provider: "mac-local" });
  expect([first.model.model, first.localModel?.mode, settingsModel().model]).toEqual([undefined, "recommended", ""]);
  await until(async () => (await info()).state === "ready");

  publish("new", "old", "new");
  await t.app.services.localModel.refreshList();
  await until(async () => (await info()).upgrade?.received === entry("new").sizeBytes);
  const quiet = await info();
  // Downloaded quietly: no newRecommended (an older iPhone's Switch), nor the chat's card; still on old.
  expect([quiet.newRecommended, quiet.download, quiet.state, quiet.recommended, quiet.upgrade?.modelId]).toEqual([
    undefined,
    undefined,
    "ready",
    "old",
    "new",
  ]);
  expect(settingsModel().model).toBe("");

  // Choosing Recommended again (an older iPhone's Switch sends the same) applies it at once.
  const { info: again } = await t.host.call("settings.setModel", { provider: "mac-local" });
  expect([again.localModel?.recommended, again.localModel?.upgrade, settingsModel().model]).toEqual(["new", undefined, ""]);
  await until(async () => (await info()).state === "ready");
  expect(downloads).toEqual(["old", "new"]);

  // Picked from the list: Advanced; a later pick is neither offered nor taken.
  await t.host.call("settings.setModel", { provider: "mac-local", model: "old" });
  publish("third", "old", "new", "third");
  await t.app.services.localModel.refreshList();
  expect(await info()).toMatchObject({ mode: "advanced", recommended: "third" });
  expect([(await info()).newRecommended, (await info()).upgrade, settingsModel().model]).toEqual([undefined, undefined, "old"]);

  // Back to Recommended, then a context length set by an app from before the modes: Advanced, on the model in use.
  await t.host.call("settings.setModel", { provider: "mac-local" });
  await until(async () => (await info()).state === "ready");
  await t.host.call("localModel.setContext", { tokens: 131_072 });
  expect([(await info()).mode, settingsModel().model, (await info()).context]).toEqual(["advanced", "third", 131_072]);

  // krewbot_status names the model this Mac runs, not just "recommended", so the assistant can say which it is.
  await t.host.call("settings.setModel", { provider: "mac-local" });
  const status = configureTools(t.app.services, {}).find((x) => x.name === "krewbot_status")!;
  const text = (await status.handler({} as never, {} as never)).text;
  expect(text).toContain(`Model on this Mac: ${entry("third").name} (third), 65536 tokens per chat`);
}, 60_000);

test("another channel's list or an older one is refused; a changed file under the same id isn't downloaded; a revoked one stops", async () => {
  await t.host.call("settings.setModel", { provider: "mac-local", model: "old" });
  await t.host.call("localModel.setContext", { tokens: 65_536 });
  await until(async () => (await info()).state === "ready");
  const ids = async () => (await info()).models.map((m) => m.id);
  const before = await ids();
  publishList({ models: [entry("prod-only")], tiers: [{ minMemoryGB: 32, model: "prod-only" }] }, { channel: "prod" });
  expect(await t.app.services.localModel.refreshList()).toBe(false);
  publishList({ models: [entry("replayed")], tiers: [{ minMemoryGB: 32, model: "replayed" }] }, { serial: 1 });
  expect(await t.app.services.localModel.refreshList()).toBe(false);
  expect(await ids()).toEqual(before);

  // The model in use's file changed in a newer list: the one here stays in use, nothing is downloaded.
  const got = downloads.length;
  publishList({ models: [{ ...entry("old"), file: "old-v2.gguf", sha256: "f".repeat(64) }], tiers: [{ minMemoryGB: 32, model: "old" }] });
  expect(await t.app.services.localModel.refreshList()).toBe(true);
  // Loading it again (as a new context or a restart would) uses the file here.
  // A load still under way (the shared start being read ahead) ends first: nothing unloads one midway.
  await t.app.services.localModel.ready();
  t.app.services.localModel.unload();
  await t.app.services.localModel.ready();
  expect(downloads.length).toBe(got);
  expect((await info()).models.find((m) => m.id === "old")?.downloaded).toBe(true);

  // Its file revoked: it stops at once and doesn't load again; the person is told what to do.
  publishList({
    models: [{ ...entry("other"), file: "other.gguf", sha256: "e".repeat(64) }],
    tiers: [{ minMemoryGB: 32, model: "other" }],
    revoked: [entry("old").sha256],
  });
  expect(await t.app.services.localModel.refreshList()).toBe(true);
  expect((await info()).state).toBe("idle");
  expect(await t.app.services.localModel.ready().catch((e: Error) => e.message)).toContain("was withdrawn");
  expect((await info()).error).toContain("was withdrawn");
}, 60_000);

test("Advanced and Recommended use the inference Mac's OS even with an oMLX binary present", async () => {
  const mlx = { ...entry("mlx"), engine: "omlx", file: "mlx.tar" };
  publishList({
    models: [entry("legacy"), entry("fallback"), entry("sequoia"), mlx],
    tiers: [
      { minMemoryGB: 32, model: "legacy" },
      { minMemoryGB: 64, model: mlx.id },
    ],
    recommended: [
      { minMemoryGB: 64, model: "fallback", context: 65536 },
      { minMemoryGB: 64, minMacOS: "26.2", model: mlx.id, context: 65536 },
      { minMemoryGB: 64, minMacOS: "15.0", model: "sequoia", context: 65536 },
    ],
  });
  const start = downloads.length;
  for (const [macOS, supported, pick] of [
    ["14.7.8", false, "fallback"],
    ["15.0", true, "sequoia"],
    ["26.1", false, "sequoia"],
    ["26.2", true, mlx.id],
    ["27.2", true, mlx.id],
    [undefined, false, "fallback"],
  ] as const) {
    const server = await startTestServer({
      configureModel: false,
      localModel: {
        hardware: { appleSilicon: true, macOS, memoryGB: 64, gpuLimitBytes: 48 * 2 ** 30 },
        binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
        omlxBinary: join(import.meta.dir, "../support/fake-omlx.py"),
        manifestKey: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64"),
      },
    });
    try {
      await server.app.services.localModel.refreshList();
      const local = (await server.host.call("server.info", {})).localModel!;
      expect(local.models.some((m) => m.id === mlx.id)).toBe(supported);
      expect(local.recommended).toBe(pick);
      if (macOS === "14.7.8") {
        await expect(server.host.call("settings.setModel", { provider: "mac-local", model: mlx.id })).rejects.toThrow("no model named");
        await server.host.call("settings.setModel", { provider: "mac-local" });
        await server.app.services.localModel.ready();
        expect(server.app.services.localModel.current()?.id).toBe("fallback");
      }
    } finally {
      await server.stop();
    }
  }
  expect(downloads.slice(start)).toEqual(["fallback"]);
}, 60000);
