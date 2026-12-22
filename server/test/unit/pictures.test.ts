// Pictures and a model that can't see them (owner, 2026-12-22): known from the model's list entry, or learned from a
// refusal by the service, per service and model, across restarts, until the model's list entry changes. The upload
// and the chat's notice end to end: test/e2e/model-server-images.test.ts.
import { expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "../../src/db/database.ts";
import { reachesModelAsPicture } from "../../src/attachments/attachment-store.ts";
import { cantSeePictures, Pictures, type PictureModel, UNLISTED_FOR_MS } from "../../src/runtime/pictures.ts";
import { ModelCatalog, parseModelsDevProvider, parseOpenCodeFree, parseOpenRouter } from "../../src/runtime/model-catalog.ts";

const path = join(mkdtempSync(join(tmpdir(), "lm-pictures-")), "db.sqlite");

test("a model whose list says it can't see pictures: refused with its name; one that can, or doesn't say: taken", () => {
  let now: PictureModel = { provider: "mac-local", model: "ora", name: "Ora 35B", reads: false };
  const p = new Pictures({ db: openDatabase(path), current: () => now });
  expect(p.refusal()).toBe("Ora 35B can't see pictures. Choose another model in Settings → Model to send one.");
  now = { ...now, reads: true };
  expect(p.refusal()).toBeUndefined();
  now = { provider: "model-server", model: "x", name: "x" };
  expect(p.refusal()).toBeUndefined();
  // Only what reaches the model as a picture is refused: an SVG, a HEIC or a PNG over 5 MB is a file for its tools.
  const MB = 1024 * 1024;
  expect([
    reachesModelAsPicture("image/png", MB),
    reachesModelAsPicture("IMAGE/JPEG", MB),
    reachesModelAsPicture("image/svg+xml", 1),
    reachesModelAsPicture("image/heic", 1),
    reachesModelAsPicture("image/png", 8 * MB),
  ]).toEqual([true, true, false, false, false]);
  // Always a sentence (the apps show an upload's words only then).
  expect(cantSeePictures("deepseek")).toStartWith("Deepseek can't see pictures.");
  expect(cantSeePictures("4o-mini")).toStartWith("The model 4o-mini can't see pictures.");
});

test("a refusal is learned once (said once), kept across restarts, per service and model, and forgotten when the entry changes", () => {
  let now: PictureModel = { provider: "openrouter", model: "a/b", name: "A B", entry: "v1" };
  const p = new Pictures({ db: openDatabase(path), current: () => now });
  expect(p.refusal()).toBeUndefined();
  expect(p.refused()).toBe(cantSeePictures("A B"));
  // Said once: a later refusal (a picture already in the chat) says nothing more.
  expect(p.refused()).toBeUndefined();
  expect(p.refusal()).toBe(cantSeePictures("A B"));
  // After a restart (a new instance on the same database).
  const again = new Pictures({ db: openDatabase(path), current: () => now });
  expect(again.refusal()).toBe(cantSeePictures("A B"));
  // Another model of the service, or the same model of another service: not known.
  now = { provider: "openrouter", model: "a/c", name: "A C", entry: "v1" };
  expect(again.refusal()).toBeUndefined();
  now = { provider: "model-server", model: "a/b", name: "a/b" };
  expect(again.refusal()).toBeUndefined();
  // Its list entry changed: forgotten, and its pictures are taken again.
  now = { provider: "openrouter", model: "a/b", name: "A B", entry: "v2" };
  expect(again.refusal()).toBeUndefined();
  now = { ...now, entry: "v1" };
  expect(again.refusal()).toBeUndefined();
  // A call of another model (the fast model's): not the one pictures are added for; nothing learned or said.
  now = { provider: "opencode-free", model: "m1", name: "M1" };
  expect(again.refused("m2")).toBeUndefined();
  expect(again.refusal()).toBeUndefined();
  expect(again.refused("m1")).toBe(cantSeePictures("M1"));
});

test("a model with no list entry (your model server): its learned refusal is forgotten after a week", () => {
  let at = 1_000;
  const now: PictureModel = { provider: "model-server", model: "local-gguf", name: "local-gguf" };
  const p = new Pictures({ db: openDatabase(path), current: () => now, now: () => at });
  expect(p.refused()).toBe(cantSeePictures("local-gguf"));
  at += UNLISTED_FOR_MS - 1;
  expect(p.refusal()).toBe(cantSeePictures("local-gguf"));
  at += 2;
  expect(p.refusal()).toBeUndefined();
});

test("the lists say which models read pictures; the default free model is corrected on our side, fetched or not", () => {
  const dev = {
    opencode: {
      models: {
        "deepseek-v4.1-flash-free": {
          name: "DeepSeek V4.1 Flash Free",
          cost: { input: 0, output: 0 },
          tool_call: true,
          modalities: { input: ["text", "image"] },
        },
        "seeing-free": { name: "Seeing", cost: { input: 0, output: 0 }, tool_call: true, modalities: { input: ["text", "image"] } },
        "text-free": { name: "Text", cost: { input: 0, output: 0 }, tool_call: true, modalities: { input: ["text"] } },
        "quiet-free": { name: "Quiet", cost: { input: 0, output: 0 }, tool_call: true },
      },
    },
    openai: { models: { g: { name: "G", tool_call: true, modalities: { input: ["text", "image"] } } } },
  };
  const images = Object.fromEntries(parseOpenCodeFree(dev).map((m) => [m.id, m.images]));
  expect(images).toEqual({ "deepseek-v4.1-flash-free": false, "seeing-free": true, "text-free": false, "quiet-free": undefined });
  expect(parseModelsDevProvider(dev, "openai")[0]!.images).toBe(true);
  const or = parseOpenRouter({
    data: [
      { id: "x/v", name: "V", supported_parameters: ["tools"], pricing: {}, architecture: { input_modalities: ["text", "image"] } },
      { id: "x/t", name: "T", supported_parameters: ["tools"], pricing: {}, architecture: { input_modalities: ["text"] } },
    ],
  });
  expect(or.map((m) => [m.id, m.images])).toEqual([
    ["x/t", false],
    ["x/v", true],
  ]);
  // Before any list is fetched: the correction still says so (the default free model's first picture is refused).
  const catalog = new ModelCatalog((async () => new Response("down", { status: 503 })) as unknown as typeof fetch);
  expect(catalog.cachedEntry("opencode-free", "deepseek-v4.1-flash-free")).toMatchObject({
    images: false,
    name: "DeepSeek V4.1 Flash Free",
  });
  expect(catalog.fetchedEntry("opencode-free", "deepseek-v4.1-flash-free")).toBeUndefined();
  expect(catalog.cachedEntry("opencode-free", "seeing-free")).toBeUndefined();
});
