// Switching to Run on this Mac on an 8 GB Mac (review of #179): its pick runs at 32K, shorter than the 64K the
// person's model server ran at. A long OpenCode chat is summarized first, on the model server still in use (this
// Mac's model wouldn't fit at 64K), then the provider and its context change together. A failed summary changes nothing.
import { afterAll, beforeAll, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { join } from "node:path";
import { startTestServer, textOf, type TestServer } from "../support/harness.ts";

const enc = new TextEncoder();
const chunk = (o: unknown) => enc.encode(`data: ${JSON.stringify(o)}\n\n`);
const base = { id: "chatcmpl-fake", object: "chat.completion.chunk", created: 1, model: "small" };
/** The model server's requests while the provider was still it (summaries included); failing: every request refused. */
let calls = 0;
let failing = false;
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/v1/models") return Response.json({ data: [{ id: "small" }] });
    if (url.pathname !== "/v1/chat/completions") return new Response("not found", { status: 404 });
    const body = (await req.json()) as { stream?: boolean; messages: Array<{ content: unknown }> };
    calls++;
    if (failing) return Response.json({ error: { message: "bad request" } }, { status: 400 });
    // OpenCode's compaction asks for its summary template and checks the headings (as fake-llama-server answers it).
    const last = JSON.stringify(body.messages.at(-1)?.content ?? "");
    const text =
      last.includes("structured summary") || last.includes("summary template")
        ? [
            "## Objective",
            "## Requirements",
            "## Decisions",
            "## Work State",
            "### Completed",
            "### Active",
            "### Blocked",
            "## Next Move",
            "## Relevant Files",
            "## Important Context",
          ]
            .map((h) => `${h}\n- (none)`)
            .join("\n\n")
        : "Done.";
    if (!body.stream)
      return Response.json({
        ...base,
        object: "chat.completion",
        choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: text } }],
      });
    return new Response(
      new ReadableStream({
        start(c) {
          c.enqueue(chunk({ ...base, choices: [{ index: 0, finish_reason: null, delta: { role: "assistant", content: text } }] }));
          c.enqueue(chunk({ ...base, choices: [{ index: 0, finish_reason: "stop", delta: {} }] }));
          c.enqueue(enc.encode("data: [DONE]\n\n"));
          c.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  },
});

// The channel's list: one small model, recommended on 8 GB at 32K.
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const weights = Buffer.from("weights of small");
const manifest = JSON.stringify({
  schema: 1,
  channel: "dev",
  serial: 1,
  models: [
    {
      id: "small",
      name: "Small",
      file: "small.gguf",
      sha256: createHash("sha256").update(weights).digest("hex"),
      sizeBytes: weights.length,
      minMemoryGB: 8,
      slots: 1,
      minApp: "1.0.0",
    },
  ],
  tiers: [{ minMemoryGB: 8, model: "small" }],
  recommended: [{ minMemoryGB: 8, model: "small", context: 32_768 }],
});
const files = Bun.serve({
  port: 0,
  fetch(req) {
    const path = new URL(req.url).pathname;
    if (path.endsWith("/manifest.json")) return new Response(manifest);
    if (path.endsWith("/manifest.json.sig")) return new Response(sign(null, Buffer.from(manifest), privateKey).toString("base64"));
    return new Response(weights);
  },
});

let t: TestServer;
const settings = () => t.app.services.settings.file.value;
async function until(what: () => boolean, ms = 60_000) {
  for (const end = Date.now() + ms; Date.now() < end; await Bun.sleep(100)) if (what()) return;
  throw new Error("timed out");
}
/** The chat, made long: past 32K's summary point (~23.8k), under 64K's. */
const makeLong = () =>
  t.app.services.usage.generation(
    "opencode",
    { model: "small", startedAt: new Date(), endedAt: new Date(), usage: { input: 26_000, output: 100 }, text: "", toolCalls: [] },
    t.mainChatId,
  );

beforeAll(async () => {
  process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL = `http://127.0.0.1:${files.port}/models/llm/dev/manifest.json`;
  process.env.KREWBOT_LOCAL_MODEL_BASE_URL = `http://127.0.0.1:${files.port}/models/llm/`;
  process.env.KREWBOT_UPDATE_CHANNEL = "dev";
  t = await startTestServer({
    configureModel: false,
    localModel: {
      hardware: { appleSilicon: true, memoryGB: 8, gpuLimitBytes: 5461 * 2 ** 20 },
      binary: join(import.meta.dir, "../support/fake-llama-server.ts"),
      manifestKey: Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64"),
    },
  });
  await t.app.services.localModel.refreshList();
  await t.host.call("localModel.setServer", { url: `http://127.0.0.1:${server.port}` });
  await t.host.call("settings.setModel", { provider: "model-server", model: "small" });
  expect(textOf(await t.ask(t.mainChatId, "hello"))).toContain("Done.");
}, 60_000);
afterAll(async () => {
  await t?.stop();
  server.stop(true);
  files.stop(true);
  delete process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL;
  delete process.env.KREWBOT_LOCAL_MODEL_BASE_URL;
  delete process.env.KREWBOT_UPDATE_CHANNEL;
}, 30_000);

test("a summary that fails: the model server and its 64K stay, and it still answers", async () => {
  expect(settings().localModel?.context ?? 65_536).toBe(65_536);
  makeLong();
  failing = true;
  await t.host.call("settings.setModel", { provider: "mac-local" });
  await until(() => !!t.app.services.localModel.info().contextError);
  expect(t.app.services.localModel.info().contextError).toBe("Couldn't summarize a long chat, so the model stays as it was.");
  expect([settings().model?.provider, settings().localModel?.context ?? 65_536]).toEqual(["model-server", 65_536]);
  failing = false;
  expect(textOf(await t.ask(t.mainChatId, "still there?"))).toContain("Done.");
}, 120_000);

test("a summary that works: it runs on the model server, then Run on this Mac and 32K come together", async () => {
  makeLong();
  const before = calls;
  await t.host.call("settings.setModel", { provider: "mac-local" });
  // Meanwhile nothing has changed: the summary runs on the model in use.
  expect(settings().model?.provider).toBe("model-server");
  await until(() => settings().model?.provider === "mac-local");
  expect(calls).toBeGreaterThan(before);
  expect(settings().localModel?.context).toBe(32_768);
  expect(t.app.services.localModel.info().contextError).toBeUndefined();
}, 120_000);
