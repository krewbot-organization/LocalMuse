// Run on this Mac's signed model manifest: what an app reads from it (known fields, its version's entries), the
// signature, the last good one kept on disk, models it drops kept for whoever has them, and a changed pick offered,
// never switched to.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { generateKeyPairSync, sign } from "node:crypto";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import builtIn from "../../src/runtime/local/local-models.json";
import { compareVersions, manifestUrl, parseManifest, verifyManifest } from "../../src/runtime/local/manifest.ts";
import { LocalModel } from "../../src/runtime/local/local-model.ts";
import { gpuLimit, type LocalModelSpec } from "../../src/runtime/local/models.ts";

const GB = 2 ** 30;
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const PUBLIC = Buffer.from(publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64");
const signed = (text: string) => sign(null, Buffer.from(text), privateKey).toString("base64");

const model = (id: string, more: Partial<LocalModelSpec> = {}) => ({
  id,
  name: id.toUpperCase(),
  file: `${id}.gguf`,
  sha256: "a".repeat(64),
  sizeBytes: 1000,
  minMemoryGB: 32,
  slots: 2,
  minApp: "1.0.0",
  ...more,
});

describe("reading a manifest", () => {
  test("the built-in list is a whole manifest: every entry read, every tier's model listed", () => {
    const { list, problems, skipped } = parseManifest(builtIn, "1.1.9");
    expect([problems, skipped]).toEqual([[], []]);
    expect(list!.models.map((m) => m.id)).toEqual(builtIn.models.map((m) => m.id));
    expect(list!.tiers.map((t) => t.minMemoryGB)).toEqual([16, 24, 32, 64]);
  });

  test("only known fields are read; a bad entry is left out and named; a newer app's entry is skipped", () => {
    const { list, problems, skipped } = parseManifest(
      {
        schema: 1,
        comment: "ignored",
        models: [
          { ...model("a"), flags: "--n-gpu-layers 0", engine: "other" },
          model("b", { minApp: "9.0.0" }),
          model("c", { file: "../evil.gguf" }),
          model("d", { reasoning: "on" as "off" }),
          model("a"),
        ],
        tiers: [
          { minMemoryGB: 64, model: "b" },
          { minMemoryGB: 32, model: "a" },
          { minMemoryGB: 48, model: "c" },
        ],
      },
      "1.2.0-dev.3",
    );
    expect(list!.models).toEqual([model("a")]);
    expect(skipped).toEqual(["b"]);
    expect(problems).toEqual([
      "models[2] (c): file: one plain .gguf file name",
      'models[3] (d): reasoning: "off" or left out',
      "models[4] (a): id listed twice",
      "tiers[2]: c isn't a listed model",
    ]);
    // b's tier stays: a Mac on it falls back to a smaller tier's pick (recommended() only uses listed models).
    expect(list!.tiers).toEqual([
      { minMemoryGB: 32, model: "a" },
      { minMemoryGB: 64, model: "b" },
    ]);
  });

  test("another schema isn't read", () => {
    expect(parseManifest({ ...builtIn, schema: 2 }, "1.0.0").list).toBeUndefined();
  });

  test("versions: a pre-release counts as its version; a build from source is newest", () => {
    expect(compareVersions("1.2.0", "1.2.0-dev.3")).toBe(0);
    expect(compareVersions("1.2.0", "1.10.0")).toBe(-1);
    expect(compareVersions("1.2.0", "dev")).toBe(-1);
  });

  test("the signature: over the exact bytes, by the key", () => {
    const text = JSON.stringify(builtIn);
    expect(verifyManifest(text, signed(text), PUBLIC)).toBe(true);
    expect(verifyManifest(`${text} `, signed(text), PUBLIC)).toBe(false);
    expect(verifyManifest(text, signed(text))).toBe(false); // not the key compiled in
    expect(verifyManifest(text, "nonsense", PUBLIC)).toBe(false);
  });

  test("the address: the Mac's channel's, or the testing override; none without a channel", () => {
    expect(manifestUrl("beta", {})).toBe("https://krewbot-updates.threenineosevenllc.workers.dev/models/llm/beta/manifest.json");
    expect(manifestUrl(undefined, {})).toBeUndefined();
    expect(manifestUrl("nightly", {})).toBeUndefined();
    expect(manifestUrl("dev", { KREWBOT_LOCAL_MODEL_MANIFEST_URL: "http://127.0.0.1:1/m.json" })).toBe("http://127.0.0.1:1/m.json");
  });
});

describe("the list on a Mac", () => {
  // What the update server serves, changed by each test.
  let served = { text: "", sig: "" };
  const files = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (!served.text) return new Response("no", { status: 404 });
      return new Response(path.endsWith(".sig") ? served.sig : served.text);
    },
  });
  const publish = (m: object, sig?: string) => {
    const text = JSON.stringify(m);
    served = { text, sig: sig ?? signed(text) };
  };
  process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL = `http://127.0.0.1:${files.port}/models/llm/dev/manifest.json`;
  afterAll(() => {
    files.stop(true);
    delete process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL;
  });
  beforeEach(() => {
    served = { text: "", sig: "" };
  });

  const v1 = { schema: 1, models: [model("old")], tiers: [{ minMemoryGB: 32, model: "old" }] };
  const v2 = {
    schema: 1,
    models: [model("new"), model("later", { minApp: "99.0.0" })],
    tiers: [
      { minMemoryGB: 32, model: "new" },
      { minMemoryGB: 48, model: "later" },
    ],
  };

  function mac(dataDir: string, settings: { model?: string }, version = "1.2.0") {
    return new LocalModel({
      dataDir,
      runsOn: () => "mac",
      active: () => true,
      modelId: () => settings.model,
      keepLoaded: () => true,
      context: () => 65_536,
      changed() {},
      binary: "/bin/true",
      hardware: { appleSilicon: true, memoryGB: 64, gpuLimitBytes: gpuLimit(64 * GB) },
      first: () => false,
      activity() {},
      manifestKey: PUBLIC,
      appVersion: version,
    });
  }
  const download = (dataDir: string, id: string) => {
    mkdirSync(join(dataDir, "models"), { recursive: true });
    writeFileSync(join(dataDir, "models", `${id}.gguf`), "w");
  };

  test("unread or unsigned: the built-in list; a signed one replaces it and is kept for the next launch offline", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-manifest-"));
    const lm = mac(dataDir, {});
    await lm.refreshList();
    expect(lm.info().models.map((m) => m.id)).toEqual(builtIn.models.map((m) => m.id));
    // Signed by another key: logged and ignored.
    publish(v1, sign(null, Buffer.from(JSON.stringify(v1)), generateKeyPairSync("ed25519").privateKey).toString("base64"));
    await lm.refreshList();
    expect(lm.info().recommended).toBe("muse-glimmer-30b");
    publish(v1);
    await lm.refreshList();
    expect([lm.info().models.map((m) => m.id), lm.info().recommended]).toEqual([["old"], "old"]);
    lm.stop();
    // Next launch, the server unreachable: the last good one.
    served = { text: "", sig: "" };
    const again = mac(dataDir, {});
    await again.refreshList();
    expect(again.info().models.map((m) => m.id)).toEqual(["old"]);
    again.stop();
  });

  test("a changed pick is offered to a Mac on the old pick, never switched to; dropped, the old model stays while it's here", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-manifest-"));
    const settings: { model?: string } = {};
    publish(v1);
    const lm = mac(dataDir, settings);
    await lm.refreshList();
    // First run: no model named, so KrewBot's pick.
    settings.model = lm.choose(undefined);
    lm.chosen(settings.model, false);
    download(dataDir, "old");
    expect(settings.model).toBe("old");

    publish(v2);
    await lm.refreshList();
    const info = lm.info();
    // An entry for a newer app isn't listed; the dropped model the Mac has is, and stays in use.
    expect(info.models.map((m) => [m.id, m.downloaded])).toEqual([
      ["new", false],
      ["old", true],
    ]);
    expect([info.recommended, info.newRecommended, lm.current()?.id]).toEqual(["new", "new", "old"]);

    // Switch: the new pick, no longer offered.
    settings.model = lm.choose(undefined);
    lm.chosen(settings.model, false);
    expect([lm.current()?.id, lm.info().newRecommended]).toEqual(["new", undefined]);
    // Deleted, the dropped model is gone from the list.
    await lm.delete("old");
    expect(lm.info().models.map((m) => m.id)).toEqual(["new"]);
    lm.stop();
  });

  test("a model picked by hand is never offered another", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-manifest-"));
    const settings: { model?: string } = {};
    publish(v1);
    const lm = mac(dataDir, settings);
    await lm.refreshList();
    settings.model = lm.choose("old");
    lm.chosen(settings.model, true);
    download(dataDir, "old");
    publish(v2);
    await lm.refreshList();
    expect([lm.info().recommended, lm.info().newRecommended, lm.current()?.id]).toEqual(["new", undefined, "old"]);
    lm.stop();
  });

  test("a Mac that took its pick before the manifest came counts as on the pick", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-manifest-"));
    const lm = mac(dataDir, { model: "muse-glimmer-30b" });
    publish(v2);
    await lm.refreshList();
    expect([lm.info().recommended, lm.info().newRecommended, lm.current()?.id]).toEqual(["new", "new", "muse-glimmer-30b"]);
    lm.stop();
  });
});
