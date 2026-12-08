// Run on this Mac's list from the channel's signed manifest, end to end through the RPCs the apps use: first run takes
// the Mac's pick, a later manifest's new pick is offered in Settings → Model (server.info's newRecommended) and taken
// only by Switch, and a model picked by hand is never offered another; a list for another channel, or an older one, is
// refused, and a changed file under the same id is never downloaded. The weights come from a local file server.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { join } from "node:path";
import { startTestServer, type TestServer } from "../support/harness.ts";

const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const weights = randomBytes(64 * 1024);
const entry = (id: string) => ({
  id,
  name: id,
  file: `${id}.gguf`,
  sha256: createHash("sha256").update(weights).digest("hex"),
  sizeBytes: weights.length,
  minMemoryGB: 32,
  slots: 1,
  minApp: "1.0.0",
});
let manifest = "";
let downloads = 0;
const files = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/manifest.json")) return new Response(manifest);
    if (path.endsWith("/manifest.json.sig")) return new Response(sign(null, Buffer.from(manifest), privateKey).toString("base64"));
    downloads++;
    return new Response(weights);
  },
});
// Stamped as CI does: for dev, each with a higher serial.
let serial = 0;
const publish = (pick: string, ...ids: string[]) => publishList({ models: ids.map(entry), tiers: [{ minMemoryGB: 32, model: pick }] });
const publishList = (list: object, stamp: { channel?: string; serial?: number } = {}) => {
  manifest = JSON.stringify({ schema: 1, ...list, channel: "dev", serial: ++serial, ...stamp });
};

let t: TestServer;
const info = async () => (await t.host.call("server.info", {})).localModel!;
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

test("a changed pick is offered with Switch, never switched to; a model picked by hand isn't offered another", async () => {
  expect(await info()).toMatchObject({ recommended: "old", models: [expect.objectContaining({ id: "old" })] });
  expect((await info()).newRecommended).toBeUndefined();
  // First run: "Run on this Mac" with no model named.
  const { info: first } = await t.host.call("settings.setModel", { provider: "mac-local" });
  expect(first.model.model).toBe("old");
  await until(async () => (await info()).state === "ready");

  publish("new", "new");
  await t.app.services.localModel.refreshList();
  const offered = await info();
  expect([offered.recommended, offered.newRecommended]).toEqual(["new", "new"]);
  // The model in use stays, and stays listed (it's downloaded) though the manifest dropped it.
  expect(offered.models.map((m) => [m.id, m.downloaded, m.sizeBytes])).toEqual([
    ["new", false, weights.length],
    ["old", true, weights.length],
  ]);
  expect((await t.host.call("server.info", {})).model.model).toBe("old");

  // Switch: the apps choose Run on this Mac again with no model named.
  const { info: switched } = await t.host.call("settings.setModel", { provider: "mac-local" });
  expect([switched.model.model, switched.localModel?.newRecommended]).toEqual(["new", undefined]);
  await until(async () => (await info()).state === "ready");

  // Picked by hand: a later pick isn't offered.
  await t.host.call("settings.setModel", { provider: "mac-local", model: "old" });
  publish("third", "new", "third");
  await t.app.services.localModel.refreshList();
  expect([(await info()).recommended, (await info()).newRecommended]).toEqual(["third", undefined]);
}, 60_000);

test("another channel's list or an older one is refused; a changed file under the same id isn't downloaded; a revoked one stops", async () => {
  await t.host.call("settings.setModel", { provider: "mac-local", model: "old" });
  await until(async () => (await info()).state === "ready");
  const ids = async () => (await info()).models.map((m) => m.id);
  const before = await ids();
  publishList({ models: [entry("prod-only")], tiers: [{ minMemoryGB: 32, model: "prod-only" }] }, { channel: "prod" });
  expect(await t.app.services.localModel.refreshList()).toBe(false);
  publishList({ models: [entry("replayed")], tiers: [{ minMemoryGB: 32, model: "replayed" }] }, { serial: 1 });
  expect(await t.app.services.localModel.refreshList()).toBe(false);
  expect(await ids()).toEqual(before);

  // The model in use's file changed in a newer list: the one here stays in use, nothing is downloaded.
  const got = downloads;
  publishList({ models: [{ ...entry("old"), file: "old-v2.gguf", sha256: "f".repeat(64) }], tiers: [{ minMemoryGB: 32, model: "old" }] });
  expect(await t.app.services.localModel.refreshList()).toBe(true);
  // Loading it again (as a new context or a restart would) uses the file here.
  t.app.services.localModel.unload();
  await t.app.services.localModel.ready();
  expect(downloads).toBe(got);
  expect((await info()).models.find((m) => m.id === "old")?.downloaded).toBe(true);

  // Its file revoked: it stops at once and doesn't load again; the person is told what to do.
  const sha = createHash("sha256").update(weights).digest("hex");
  publishList({
    models: [{ ...entry("other"), file: "other.gguf", sha256: "e".repeat(64) }],
    tiers: [{ minMemoryGB: 32, model: "other" }],
    revoked: [sha],
  });
  expect(await t.app.services.localModel.refreshList()).toBe(true);
  expect((await info()).state).toBe("idle");
  expect(await t.app.services.localModel.ready().catch((e: Error) => e.message)).toContain("was withdrawn");
  expect((await info()).error).toContain("was withdrawn");
}, 60_000);
