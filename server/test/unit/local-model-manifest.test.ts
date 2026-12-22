// Run on this Mac's signed model manifest: what an app reads from it (known fields, its version's entries), the
// signature (two trusted keys), its channel and serial (no rollback, no other channel's list), the last good one kept
// on disk, models it drops or changes kept for whoever has them (also across a channel move), revoked files, the
// `recommended` section, and nothing downloaded or loaded that wasn't chosen (or Recommended's) or doesn't fit.
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LIST as BUILT_IN, LIST_JSON as builtIn } from "../support/local-models.ts";
import {
  compareVersions,
  LocalModelCatalog,
  manifestUrl,
  parseManifest,
  REFRESH_MS,
  RETRY_MAX_MS,
  RETRY_MS,
  verifyManifest,
} from "../../src/runtime/local/manifest.ts";
import { LocalModel, needsNewerApp, tooBig, withdrawn } from "../../src/runtime/local/local-model.ts";
import { BYTES_PER_TOKEN, fits, slotsFor, gpuLimit, totalBytes, type LocalModelSpec } from "../../src/runtime/local/models.ts";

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
  test("the tests' list is a whole manifest: every entry read, every tier's model listed", () => {
    const { list, problems, skipped } = parseManifest(builtIn, "1.2.7");
    expect([problems, skipped]).toEqual([[], []]);
    expect(list!.models.map((m) => m.id)).toEqual(builtIn.models.map((m) => m.id));
    expect(list!.tiers.map((t) => t.minMemoryGB)).toEqual([18, 32, 48]);
    // The new models need the release that reads settings and parts: an older app skips them (its picks fall back to the tiers).
    expect(parseManifest(builtIn, "1.2.6").skipped).toEqual(["inkling-2-mini-q3", "inkling-2-mini", "qwen4-35b-a3b"]);
    expect(parseManifest(builtIn, "1.2.7").skipped).toEqual([]);
  });

  test("only known fields are read; a bad entry is left out and named; a newer app's entry is skipped", () => {
    const { list, problems, skipped } = parseManifest(
      {
        schema: 1,
        comment: "ignored",
        models: [
          { ...model("a"), flags: "--n-gpu-layers 0", backend: "other" },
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

  test("macOS recommendations distinguish versions and reject malformed or duplicate minimums", () => {
    const base = { minMemoryGB: 32, model: "a", context: 65536 };
    const { list, problems } = parseManifest(
      {
        schema: 1,
        models: [model("a")],
        tiers: [base],
        recommended: [base, ...["15.0", "15.0.0", "26.2", "unknown", 15].map((minMacOS) => ({ ...base, minMacOS }))],
      },
      "1.2.0",
    );
    expect(list?.recommended?.map((e) => e.minMacOS)).toEqual([undefined, "15.0", "26.2"]);
    expect(problems).toHaveLength(3);
    expect(problems[0]).toContain("listed twice");
  });

  test("the recommended section: memory tier, optional chip class, a listed model and a context; older apps ignore it", () => {
    const { list, problems } = parseManifest(
      {
        schema: 1,
        models: [model("a"), model("b", { minApp: "9.0.0" })],
        tiers: [{ minMemoryGB: 32, model: "a" }],
        recommended: [
          { minMemoryGB: 32, model: "a", context: 65_536 },
          { minMemoryGB: 64, chip: "max", model: "b", context: 131_072 },
          { minMemoryGB: 64, chip: "turbo", model: "a", context: 65_536 },
          { minMemoryGB: 64, model: "a", context: 16_384 },
          { minMemoryGB: 32, model: "a", context: 131_072 },
          { minMemoryGB: 96, model: "z", context: 65_536 },
        ],
      },
      "1.2.0",
    );
    expect(list!.recommended).toEqual([
      { minMemoryGB: 32, model: "a", context: 65_536 },
      // Its model skipped for this app: kept, so a Mac on it falls back to the tiers.
      { minMemoryGB: 64, chip: "max", model: "b", context: 131_072 },
    ]);
    expect(problems).toEqual([
      "recommended[2]: chip is base, pro, max or ultra",
      "recommended[3]: context is 32768, 49152, 65536 or 131072",
      "recommended[4]: 32 GB listed twice",
      "recommended[5]: z isn't a listed model",
    ]);
    // The tests' list's picks without a chip are the tiers' models, so older apps (which read tiers) and a Mac whose
    // chip isn't known get the same model; Gemma 4 26B and Muse Glimmer 30B are listed but never picked.
    expect(BUILT_IN.recommended!.filter((r) => !r.chip).map((r) => [r.minMemoryGB, r.model])).toEqual(
      BUILT_IN.tiers.map((t) => [t.minMemoryGB, t.model]),
    );
    const picked = [...BUILT_IN.tiers, ...BUILT_IN.recommended!].map((p) => p.model);
    expect(["gemma-4-26b-a4b", "muse-glimmer-30b"].filter((id) => picked.includes(id))).toEqual([]);
  });

  test("a model's settings: known keys only, each in range; a bad one leaves the model out", () => {
    const settings = {
      temperature: 0.7,
      topP: 0.8,
      topK: 20,
      minP: 0,
      presencePenalty: 1.5,
      reasoning: "off",
      reasoningEffort: "high",
    } as const;
    const { list, problems } = parseManifest(
      {
        schema: 1,
        models: [
          model("a", { settings: { ...settings, flags: "--n-gpu-layers 0" } as never }),
          model("b", { settings: { temperature: 3 } }),
          model("c", { settings: { topK: 1.5 } }),
          model("d", { settings: { reasoning: "maybe" } as never }),
          model("e", { settings: { reasoningEffort: "xhigh" } as never }),
          model("f", { settings: "--temp 2" as never }),
          model("g", { settings: { presencePenalty: -3 } }),
          model("h", { settings: {} }),
        ],
        tiers: [],
      },
      "1.2.0",
    );
    expect(list!.models.map((m) => [m.id, m.settings])).toEqual([
      ["a", settings],
      ["h", undefined],
    ]);
    expect(problems).toEqual([
      "models[1] (b): settings.temperature: a number from 0 to 2",
      "models[2] (c): settings.topK: a whole number from 0 to 1000",
      'models[3] (d): settings.reasoning: "on" or "off"',
      'models[4] (e): settings.reasoningEffort: "low", "medium" or "high"',
      "models[5] (f): settings: an object",
      "models[6] (g): settings.presencePenalty: a number from -2 to 2",
    ]);
  });

  test("a model's engine: llama (the default), ds4, lamq or oMLX, with ds4's MTP setting; another engine leaves the model out", () => {
    const { list, problems } = parseManifest(
      {
        schema: 1,
        models: [
          model("a", { engine: "ds4", settings: { mtp: true, temperature: 1 } }),
          model("b", { engine: "llama" as never }),
          model("c", { engine: "vllm" as never }),
          model("d", { engine: "ds4", settings: { mtp: "yes" as never } }),
        ],
        tiers: [],
      },
      "1.2.0",
    );
    expect(list!.models.map((m) => [m.id, m.engine, m.settings])).toEqual([
      ["a", "ds4", { mtp: true, temperature: 1 }],
      ["b", undefined, undefined],
    ]);
    expect(problems).toEqual(['models[2] (c): engine: "llama", "ds4", "lamq" or "omlx"', "models[3] (d): settings.mtp: true or false"]);
  });

  test("a lamq model: tar files named freely, unpacked into one folder; its table can stay off the GPU; one slot; no draft or placements", () => {
    const part = (file: string, more = {}) => ({ file, sha256: "b".repeat(64), sizeBytes: 500, ...more });
    const draft = { file: "d.gguf", sha256: "c".repeat(64), sizeBytes: 5, bytesPerToken: 5 };
    const { list, problems } = parseManifest(
      {
        schema: 1,
        models: [
          model("q", { engine: "lamq", file: "q.tar", slots: 1, parts: [part("q-table.tar", { gpu: false })] }),
          model("r", { engine: "lamq", file: "r.tar", slots: 1 }),
          model("s", { engine: "lamq", file: "s.gguf" }),
          model("t", { file: "t.tar" }),
          model("u", { engine: "mlx" as never, file: "u.tar" }),
          model("v", { engine: "lamq", file: "v.tar", slots: 1, parts: [part("v.tar")] }),
          model("w", { engine: "lamq", file: "w.tar", slots: 1, parts: [part("../w.tar")] }),
          model("x", { engine: "lamq", file: "x.tar", slots: 1, parts: [part("x1.tar"), part("x1.tar")] }),
          model("y", { engine: "lamq", file: "y.tar", slots: 1, draft }),
          model("z", { engine: "lamq", file: "z.tar", slots: 1, byMemory: [{ minMemoryGB: 48, cpuMoeLayers: 0 }] }),
          model("zz", { engine: "lamq", file: "zz.tar", slots: 2 }),
        ],
        tiers: [],
      },
      "1.3.0",
    );
    expect(list!.models.map((m) => [m.id, m.engine, m.parts?.map((p) => p.file)])).toEqual([
      ["q", "lamq", ["q-table.tar"]],
      ["r", "lamq", undefined],
    ]);
    const [q] = list!.models;
    const hw = { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 1000 + 2 * (q!.bytesPerToken ?? BYTES_PER_TOKEN) };
    expect([totalBytes(q!), fits(q!, hw, 1)]).toEqual([1500, true]);
    expect(problems).toEqual([
      "models[2] (s): file: one plain .tar file name",
      "models[3] (t): file: one plain .gguf file name",
      'models[4] (u): engine: "llama", "ds4", "lamq" or "omlx"',
      "models[5] (v): parts[0].file: another plain .tar file name",
      "models[6] (w): parts[0].file: another plain .tar file name",
      "models[7] (x): parts[1].file: another plain .tar file name",
      "models[8] (y): draft: llama-server models only",
      "models[9] (z): byMemory: llama-server models only",
      "models[10] (zz): slots: 1 for a lamq model (it serves one request at a time)",
    ]);
  });

  test("gpuBytes: the weights in GPU memory when less than the file (ds4's on-disk tables), in the fit check", () => {
    const { list, problems } = parseManifest(
      { schema: 1, models: [model("a", { engine: "ds4", gpuBytes: 400 }), model("b", { gpuBytes: -1 })], tiers: [] },
      "1.2.0",
    );
    const a = list!.models[0]!;
    const hw = { appleSilicon: true, memoryGB: 96, gpuLimitBytes: 400 + 2 * (a.bytesPerToken ?? BYTES_PER_TOKEN) };
    expect([a.gpuBytes, a.sizeBytes > 400, fits(a, hw, 1), fits({ ...a, gpuBytes: undefined }, hw, 1)]).toEqual([400, true, true, false]);
    expect(problems).toEqual(["models[1] (b): gpuBytes: a whole number of bytes"]);
  });

  test("a split model: its parts in order, named as llama-server finds them, each file once across the list", () => {
    const part = (file: string, more = {}) => ({ file, sha256: "b".repeat(64), sizeBytes: 500, ...more });
    const { list, problems } = parseManifest(
      {
        schema: 1,
        models: [
          model("a", { file: "a-00001-of-00002.gguf", parts: [part("a-00002-of-00002.gguf")] }),
          model("b", { file: "b.gguf", parts: [part("b-00002-of-00002.gguf")] }),
          model("c", { file: "c-00001-of-00003.gguf", parts: [part("c-00003-of-00003.gguf"), part("c-00002-of-00003.gguf")] }),
          model("d", { file: "d-00001-of-00002.gguf", parts: [part("d-00002-of-00002.gguf", { sha256: "nope" })] }),
          model("e", { file: "e-00001-of-00002.gguf", parts: [] }),
          model("f", { file: "a-00002-of-00002.gguf" }),
          model("g", { file: "g-00001-of-00002.gguf", parts: [part("g-00002-of-00002.gguf", { gpu: false })] }),
          model("h", { file: "h-00001-of-00002.gguf", parts: [part("h-00002-of-00002.gguf", { gpu: "no" })] }),
        ],
        tiers: [],
      },
      "1.2.0",
    );
    expect(list!.models.map((m) => [m.id, m.parts?.map((p) => p.file)])).toEqual([
      ["a", ["a-00002-of-00002.gguf"]],
      ["g", ["g-00002-of-00002.gguf"]],
    ]);
    expect(totalBytes(list!.models[0]!)).toBe(1500);
    // A part kept off the GPU still downloads (disk) but isn't in the fit: 1000 bytes of weights and 2 x 1 token.
    const [a, g] = list!.models;
    const hw = { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 1000 + 2 * (a!.bytesPerToken ?? BYTES_PER_TOKEN) };
    expect([g!.parts![0]!.gpu, totalBytes(g!), fits(a!, hw, 1), fits(g!, hw, 1)]).toEqual([false, 1500, false, true]);
    expect(problems).toEqual([
      "models[1] (b): file: a split model's first file, ...-00001-of-00002.gguf",
      "models[2] (c): parts[0].file: c-00002-of-00003.gguf",
      "models[3] (d): parts[0].sha256: 64 lowercase hex digits",
      "models[4] (e): parts: a list of 1 to 63 files",
      "models[5] (f): file: another entry has it",
      "models[7] (h): parts[0].gpu: true or false",
    ]);
    // An app from before parts reads only the first file: the split models in the tests' list are for newer apps.
    for (const m of BUILT_IN.models.filter((x) => x.parts)) expect(compareVersions(m.minApp!, "1.2.6")).toBe(1);
  });

  test("an MTP draft model and llama-server's tuning: known keys only, each in range; a draft counts on disk and in the fit", () => {
    const draft = (more = {}) => ({ file: "mtp-a.gguf", sha256: "c".repeat(64), sizeBytes: 200, bytesPerToken: 64, ...more });
    const tuning = { draftMax: 6, draftPMin: 0.7, draftCacheType: "q4_0", ubatch: 64 } as const;
    const { list, problems } = parseManifest(
      {
        schema: 1,
        models: [
          model("a", { draft: { ...draft(), source: "ignored" } as never, settings: tuning }),
          model("b", { draft: draft({ file: "../x.gguf" }) }),
          model("c", { draft: draft({ bytesPerToken: 0 }) }),
          model("d", { draft: draft() }),
          model("e", { engine: "ds4", draft: draft({ file: "mtp-e.gguf" }) }),
          model("f", { settings: { draftMax: 17 } }),
          model("g", { settings: { draftPMin: 1.5 } }),
          model("h", { settings: { draftCacheType: "q5_1" as never } }),
          model("i", { settings: { ubatch: 96 } }),
          model("j", { settings: { ubatch: 8192 } }),
          model("k", { draft: draft({ file: "k.gguf" }) }),
        ],
        tiers: [],
      },
      "1.2.0",
    );
    expect(list!.models.map((m) => [m.id, m.draft, m.settings])).toEqual([["a", draft(), tuning]]);
    expect(problems).toEqual([
      "models[1] (b): draft.file: one plain .gguf file name",
      "models[2] (c): draft.bytesPerToken: a whole number from 1 to 10000000",
      "models[3] (d): file: another entry has it",
      "models[4] (e): draft: llama-server models only (ds4 has settings.mtp)",
      "models[5] (f): settings.draftMax: a whole number from 1 to 16",
      "models[6] (g): settings.draftPMin: a number from 0 to 1",
      'models[7] (h): settings.draftCacheType: "f16", "q8_0" or "q4_0"',
      "models[8] (i): settings.ubatch: a power of two from 32 to 4096",
      "models[9] (j): settings.ubatch: a power of two from 32 to 4096",
      "models[10] (k): draft.file: the model's own file",
    ]);
    // The draft's weights, and its KV for each slot's tokens at q4_0 (18 bytes per 32 values, f16's 64): 64 x 18/64 = 18.
    const a = list!.models[0]!;
    const room = 1000 + 200 + 2 * (BYTES_PER_TOKEN + 18);
    expect([totalBytes(a), fits(a, { appleSilicon: true, memoryGB: 32, gpuLimitBytes: room }, 1)]).toEqual([1200, true]);
    expect(fits(a, { appleSilicon: true, memoryGB: 32, gpuLimitBytes: room - 1 }, 1)).toBe(false);
    // At f16 its KV is whole: the same room no longer fits.
    expect(fits({ ...a, settings: {} }, { appleSilicon: true, memoryGB: 32, gpuLimitBytes: room }, 1)).toBe(false);
  });

  test("the model's own KV cache type (settings.cacheType): f16, q8_0 or q4_0, llama-server models only", () => {
    const { list, problems } = parseManifest(
      {
        schema: 1,
        models: [
          model("a", { settings: { cacheType: "q4_0" } }),
          model("b", { settings: { cacheType: "q5_1" as never } }),
          model("c", { engine: "ds4", settings: { cacheType: "q8_0" } }),
        ],
        tiers: [],
      },
      "1.2.0",
    );
    expect(list!.models.map((m) => [m.id, m.settings])).toEqual([["a", { cacheType: "q4_0" }]]);
    expect(problems).toEqual([
      'models[1] (b): settings.cacheType: "f16", "q8_0" or "q4_0"',
      "models[2] (c): settings.cacheType: llama-server models only",
    ]);
  });

  test("a ds4 model's vision encoder: one plain file, ds4 models only, not its own file; it counts on disk", () => {
    const vision = (more = {}) => ({ file: "mmproj-a.gguf", sha256: "d".repeat(64), sizeBytes: 300, ...more });
    const { list, problems } = parseManifest(
      {
        schema: 1,
        models: [
          model("a", { engine: "ds4", vision: { ...vision(), source: "ignored" } as never }),
          model("b", { engine: "ds4", vision: vision({ file: "../x.gguf" }) }),
          model("c", { engine: "ds4", vision: vision({ file: "mmproj-c.gguf", sha256: "D".repeat(64) }) }),
          model("d", { vision: vision({ file: "mmproj-d.gguf" }) }),
          model("e", { engine: "ds4", vision: vision({ file: "e.gguf" }) }),
        ],
        tiers: [],
      },
      "1.2.0",
    );
    expect(list!.models.map((m) => [m.id, m.vision])).toEqual([["a", vision()]]);
    expect(problems).toEqual([
      "models[1] (b): vision.file: one plain .gguf file name",
      "models[2] (c): vision.sha256: 64 lowercase hex digits",
      "models[3] (d): vision: ds4-server models only",
      "models[4] (e): vision.file: the model's own file",
    ]);
    expect(totalBytes(list!.models[0]!)).toBe(1300);
  });

  test("an entry with a draft and tuning, shaped for older apps: its minApp skips it there, cleanly; its tier falls back", () => {
    // Apps up to 1.2.12 read only the fields they know: without minApp they'd run it with no draft and their own ubatch.
    const qwen = model("qwen4-mtp", {
      file: "q-00001-of-00002.gguf",
      parts: [{ file: "q-00002-of-00002.gguf", sha256: "b".repeat(64), sizeBytes: 500, gpu: false }],
      draft: { file: "mtp-q.gguf", sha256: "c".repeat(64), sizeBytes: 200, bytesPerToken: 64 },
      settings: { reasoning: "on", draftMax: 6, draftPMin: 0.7, draftCacheType: "q4_0", ubatch: 64 },
      minApp: "1.2.13",
    });
    const raw = {
      schema: 1,
      models: [model("old"), qwen],
      tiers: [
        { minMemoryGB: 32, model: "old" },
        { minMemoryGB: 48, model: "qwen4-mtp" },
      ],
      recommended: [{ minMemoryGB: 48, model: "qwen4-mtp", context: 131_072 }],
    };
    const older = parseManifest(raw, "1.2.12");
    expect([older.problems, older.skipped, older.list!.models.map((m) => m.id)]).toEqual([[], ["qwen4-mtp"], ["old"]]);
    expect(parseManifest(raw, "1.2.13-dev.1").skipped).toEqual(["qwen4-mtp"]);
    const now = parseManifest(raw, "1.2.13");
    expect([now.problems, now.skipped, now.list!.models[1]!.draft?.file]).toEqual([[], [], "mtp-q.gguf"]);
  });

  test("cpuMoeLayers: a whole number from 1 to 128; an entry with it needs a minApp of 1.2.16, which older apps skip", () => {
    const { list, problems } = parseManifest(
      {
        schema: 1,
        models: [
          model("a", { settings: { cpuMoeLayers: 12 } }),
          model("b", { settings: { cpuMoeLayers: 0 } }),
          model("c", { settings: { cpuMoeLayers: 129 } }),
          model("d", { settings: { cpuMoeLayers: 2.5 } }),
          model("e", { settings: { cpuMoeLayers: "4" as never } }),
          model("f", { settings: { cpuMoeLayers: 1 } }),
          model("g", { settings: { cpuMoeLayers: 128 } }),
        ],
        tiers: [],
      },
      "1.2.16",
    );
    expect(list!.models.map((m) => [m.id, m.settings])).toEqual([
      ["a", { cpuMoeLayers: 12 }],
      ["f", { cpuMoeLayers: 1 }],
      ["g", { cpuMoeLayers: 128 }],
    ]);
    const why = "settings.cpuMoeLayers: a whole number from 1 to 128";
    expect(problems).toEqual([`models[1] (b): ${why}`, `models[2] (c): ${why}`, `models[3] (d): ${why}`, `models[4] (e): ${why}`]);
    // Apps up to 1.2.15 ignore it and would put every layer on the GPU: its minApp leaves it out there.
    const raw = { schema: 1, models: [model("old"), model("moe", { settings: { cpuMoeLayers: 12 }, minApp: "1.2.16" })], tiers: [] };
    expect(parseManifest(raw, "1.2.15").skipped).toEqual(["moe"]);
    expect(parseManifest(raw, "1.2.16").skipped).toEqual([]);
  });

  test("byMemory: placements above the model's own minimum, llama-server only; older apps ignore it", () => {
    const placements = [
      { minMemoryGB: 18, cpuMoeLayers: 14, gpuBytes: 9_600_000_000 },
      { minMemoryGB: 24, cpuMoeLayers: 0 },
    ];
    const { list, problems } = parseManifest(
      {
        schema: 1,
        models: [
          model("a", { minMemoryGB: 16, settings: { cpuMoeLayers: 20 }, byMemory: placements }),
          model("b", { minMemoryGB: 16, byMemory: [{ minMemoryGB: 16, cpuMoeLayers: 0 }] }),
          model("c", { minMemoryGB: 16, byMemory: [{ minMemoryGB: 24, cpuMoeLayers: 129 }] }),
          model("d", { minMemoryGB: 16, byMemory: [placements[1]!, placements[1]!] }),
          model("e", { minMemoryGB: 16, byMemory: [] }),
          model("f", { minMemoryGB: 16, engine: "ds4", byMemory: [placements[1]!] }),
        ],
        tiers: [],
      },
      "1.2.17",
    );
    expect(list!.models.map((m) => [m.id, m.byMemory])).toEqual([["a", placements]]);
    expect(problems).toEqual([
      "models[1] (b): byMemory: each minMemoryGB a whole number of GB above the model's",
      "models[2] (c): byMemory: each cpuMoeLayers a whole number from 0 to 128",
      "models[3] (d): byMemory: 24 GB listed twice",
      "models[4] (e): byMemory: a list of 1 to 8 placements",
      "models[5] (f): byMemory: llama-server models only",
    ]);
  });

  test("another schema isn't read", () => {
    expect(parseManifest({ ...builtIn, schema: 2 }, "1.0.0").list).toBeUndefined();
  });

  test("versions: a pre-release comes before its release; a build from source is newest", () => {
    expect(compareVersions("1.2.0", "1.2.0-dev.3")).toBe(1);
    expect(compareVersions("1.2.0-dev.3", "1.2.0")).toBe(-1);
    expect(compareVersions("1.2.0-dev.10", "1.2.0-dev.9")).toBe(1);
    expect(compareVersions("1.2.0-dev.3", "1.2.0-dev.3")).toBe(0);
    expect(compareVersions("1.2.0", "1.10.0")).toBe(-1);
    expect(compareVersions("1.2.0", "dev")).toBe(-1);
    // An entry for 1.2.0 isn't for its pre-releases; one for a pre-release is.
    const m = { schema: 1, models: [model("a", { minApp: "1.2.0" }), model("b", { minApp: "1.2.0-dev.2" })], tiers: [] };
    expect(parseManifest(m, "1.2.0-dev.3").skipped).toEqual(["a"]);
    expect(parseManifest(m, "1.2.0").skipped).toEqual([]);
  });

  test("two entries with one file: the second is left out", () => {
    const { list, problems } = parseManifest({ schema: 1, models: [model("a"), model("b", { file: "a.gguf" })], tiers: [] }, "1.2.0");
    expect([list!.models.map((m) => m.id), problems]).toEqual([["a"], ["models[1] (b): file: another entry has it"]]);
  });

  test("revoked files: listed SHA-256s, an entry with one left out", () => {
    const bad = "b".repeat(64);
    const { list, problems } = parseManifest(
      { schema: 1, revoked: [bad, "nope"], models: [model("a"), model("b", { sha256: bad })], tiers: [] },
      "1.2.0",
    );
    expect([list!.models.map((m) => m.id), list!.revoked, problems]).toEqual([
      ["a"],
      [bad],
      ["revoked[1]: 64 lowercase hex digits", "models[1] (b): sha256: revoked"],
    ]);
  });

  test("a model's memory per token of context: its own when given, else the default", () => {
    const { list, problems } = parseManifest(
      { schema: 1, models: [model("a", { bytesPerToken: 40_000 }), model("b"), model("c", { bytesPerToken: 5 })], tiers: [] },
      "1.2.0",
    );
    expect(problems).toEqual(["models[2] (c): bytesPerToken: a whole number from 1000 to 10000000"]);
    const [a, b] = list!.models;
    expect([a!.bytesPerToken, b!.bytesPerToken]).toEqual([40_000, undefined]);
    // 1000 bytes of weights, 2 slots of 1000 tokens: only the per-token figure differs.
    const hw = { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 1000 + 2000 * BYTES_PER_TOKEN };
    expect([fits(a!, hw, 1000), fits(b!, hw, 1000)]).toEqual([false, true]);
    // The tests' list's figures come from each GGUF's attention layers.
    expect(BUILT_IN.models.map((m) => [m.id, m.bytesPerToken])).toEqual([
      ["qwen3.5-9b", 40_288],
      ["gpt-oss-20b", 32_096],
      ["gemma-4-26b-a4b", 28_000],
      ["muse-glimmer-30b", 20_832],
      // Measured: peak GPU memory with both 64K slots filled, less the file, over 2 x 64K tokens.
      ["inkling-2-mini-q3", 62_430],
      ["inkling-2-mini", 61_088],
      ["qwen4-35b-a3b", 30_954],
    ]);
  });

  test("channel and serial: read when there", () => {
    expect(parseManifest({ ...builtIn, channel: "beta", serial: 7 }, "1.2.0").list).toMatchObject({ channel: "beta", serial: 7 });
    const { list, problems } = parseManifest({ ...builtIn, channel: "nightly", serial: -1 }, "1.2.0");
    expect([list!.channel, list!.serial, problems]).toEqual([
      undefined,
      undefined,
      ["channel: dev, beta or prod, not nightly", "serial: a whole number above 0"],
    ]);
  });

  test("the signature: over the exact bytes, by the key", () => {
    const text = JSON.stringify(builtIn);
    expect(verifyManifest(text, signed(text), PUBLIC)).toBe(true);
    expect(verifyManifest(`${text} `, signed(text), PUBLIC)).toBe(false);
    expect(verifyManifest(text, signed(text))).toBe(false); // not the key compiled in
    expect(verifyManifest(text, "nonsense", PUBLIC)).toBe(false);
    // The current key or the next one (a rotation); an empty slot is skipped.
    const other = Buffer.from(generateKeyPairSync("ed25519").publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64");
    expect(verifyManifest(text, signed(text), [other, PUBLIC])).toBe(true);
    expect(verifyManifest(text, signed(text), [other, ""])).toBe(false);
  });

  test("the address: the Mac's channel's, or the testing override; none without a channel", () => {
    expect(manifestUrl("beta", {})).toBe("https://krewbot-updates.threenineosevenllc.workers.dev/models/llm/beta/manifest.json");
    expect(manifestUrl(undefined, {})).toBeUndefined();
    expect(manifestUrl("nightly", {})).toBeUndefined();
    expect(manifestUrl("dev", { KREWBOT_LOCAL_MODEL_MANIFEST_URL: "http://127.0.0.1:1/m.json" })).toBe("http://127.0.0.1:1/m.json");
  });
});

test("a model's chat template: text up to 64 KiB, for llama-server models only", () => {
  const read = (more: Record<string, unknown>) =>
    parseManifest({ schema: 1, models: [model("a", more)], tiers: [{ minMemoryGB: 32, model: "a" }] }, "1.2.0");
  expect(read({ chatTemplate: "{{ messages }}" }).list!.models[0]!.chatTemplate).toBe("{{ messages }}");
  for (const bad of [{ chatTemplate: "" }, { chatTemplate: 1 }, { chatTemplate: "x".repeat(65_537) }, { chatTemplate: "x", engine: "ds4" }])
    expect(read(bad).problems).toContain("models[0] (a): chatTemplate: a llama-server model's template, up to 64 KiB of text");
});

test("a model's maxContext: one of the context choices, on every engine; a longer context doesn't fit", () => {
  const read = (more: Record<string, unknown>) =>
    parseManifest({ schema: 1, models: [model("a", { bytesPerToken: 1000, ...more })], tiers: [{ minMemoryGB: 32, model: "a" }] }, "1.2.0");
  const hw = { appleSilicon: true, macOS: "26.2", memoryGB: 96, gpuLimitBytes: 64 * GB };
  for (const engine of [{}, { engine: "ds4" }, { engine: "lamq", file: "a.tar", slots: 1 }]) {
    const m = read({ maxContext: 65536, ...engine }).list!.models[0]!;
    expect(m.maxContext).toBe(65536);
    expect(fits(m, hw, 65536)).toBe(true);
    expect(fits(m, hw, 131072)).toBe(false);
  }
  // Without one, a llama-server model's context is bounded by memory alone.
  expect(fits(read({}).list!.models[0]!, hw, 131072)).toBe(true);
  for (const bad of [{ maxContext: 70000 }, { maxContext: "65536" }])
    expect(read(bad).problems).toContain("models[0] (a): maxContext: one of the context choices");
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
  // Signed for dev, each publish with a higher serial (as CI stamps them).
  let serial = 1000;
  const publish = (m: object, sig?: string, stamp: { channel?: string; serial?: number } = {}) => {
    const text = JSON.stringify({ ...m, channel: "dev", serial: ++serial, ...stamp });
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

  // prepare() can verify the installed file before the next manifest arrives.
  const weights = Buffer.alloc(1000, "w");
  const old = model("old", { sizeBytes: weights.length, sha256: createHash("sha256").update(weights).digest("hex") });
  const v1 = { schema: 1, models: [old], tiers: [{ minMemoryGB: 32, model: "old" }] };
  const v2 = {
    schema: 1,
    models: [model("new"), model("later", { minApp: "99.0.0" })],
    tiers: [
      { minMemoryGB: 32, model: "new" },
      { minMemoryGB: 48, model: "later" },
    ],
  };

  function mac(
    dataDir: string,
    settings: { model?: string; active?: boolean; context?: number },
    o: { version?: string; channel?: string; memoryGB?: number; appleSilicon?: boolean; lamq?: boolean } = {},
  ) {
    const memoryGB = o.memoryGB ?? 64;
    return new LocalModel({
      builtIn: BUILT_IN,
      dataDir,
      runsOn: () => "mac",
      active: () => settings.active ?? true,
      modelId: () => settings.model,
      setModelId: (id) => void (settings.model = id),
      keepLoaded: () => true,
      context: () => settings.context ?? 65_536,
      changed() {},
      binary: "/bin/true",
      ...(o.lamq ? { lamqRuntime: { build: "test", sha256: "c".repeat(64), sizeBytes: 10 } } : {}),
      hardware: { appleSilicon: o.appleSilicon ?? true, memoryGB, gpuLimitBytes: gpuLimit(memoryGB * GB) },
      first: () => false,
      activity() {},
      manifestKey: PUBLIC,
      appVersion: o.version ?? "1.2.0",
      channel: o.channel ?? "dev",
    });
  }
  const download = (dataDir: string, id: string) => {
    mkdirSync(join(dataDir, "models"), { recursive: true });
    writeFileSync(join(dataDir, "models", `${id}.gguf`), weights);
  };

  test("a lamq model is offered and picked only by a build that has lamq; one without falls back to the next pick", async () => {
    const list = {
      schema: 1,
      models: [model("small"), model("big", { engine: "lamq", file: "big.tar", slots: 1 })],
      tiers: [
        { minMemoryGB: 32, model: "small" },
        { minMemoryGB: 48, model: "big" },
      ],
    };
    const ids = async (lamq: boolean) => {
      publish(list);
      const lm = mac(mkdtempSync(join(tmpdir(), "lm-lamq-")), { active: false }, { lamq });
      await lm.refreshList();
      const r = [lm.info().models.map((m) => m.id), lm.info().recommended];
      lm.stop();
      return r;
    };
    expect(await ids(true)).toEqual([["small", "big"], "big"]);
    expect(await ids(false)).toEqual([["small"], "small"]);
  });

  test("unread or unsigned: the list it started with; a signed one replaces it and is kept for the next launch offline", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-manifest-"));
    const lm = mac(dataDir, { active: false });
    await lm.refreshList();
    expect(lm.info().models.map((m) => m.id)).toEqual(builtIn.models.map((m) => m.id));
    // Signed by another key: logged and ignored.
    publish(v1, sign(null, Buffer.from(JSON.stringify(v1)), generateKeyPairSync("ed25519").privateKey).toString("base64"));
    await lm.refreshList();
    expect(lm.info().recommended).toBe("qwen4-35b-a3b");
    publish(v1);
    await lm.refreshList();
    expect([lm.info().models.map((m) => m.id), lm.info().recommended]).toEqual([["old"], "old"]);
    lm.stop();
    // Next launch, the server unreachable: the last good one.
    served = { text: "", sig: "" };
    const again = mac(dataDir, { active: false });
    await again.refreshList();
    expect(again.info().models.map((m) => m.id)).toEqual(["old"]);
    again.stop();
  });

  test("Recommended: a changed pick becomes the next one, never offered; dropped, the model in use stays while it's here", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-manifest-"));
    const settings: { model?: string } = {};
    publish(v1);
    const lm = mac(dataDir, settings);
    await lm.refreshList();
    // First run: no model named, so Recommended, KrewBot's pick.
    settings.model = lm.choose(undefined);
    lm.choosing();
    download(dataDir, "old");
    lm.prepare();
    expect([settings.model, lm.current()?.id]).toEqual(["", "old"]);

    publish(v2);
    await lm.refreshList();
    const info = lm.info();
    // An entry for a newer app isn't listed; the dropped model the Mac has is, and stays in use.
    expect(info.models.map((m) => [m.id, m.downloaded])).toEqual([
      ["new", false],
      ["old", true],
    ]);
    expect([info.recommended, info.newRecommended, info.upgrade?.modelId, lm.current()?.id]).toEqual(["old", undefined, "new", "old"]);
    lm.stop();
  });

  test("Advanced (a model picked by hand) is never offered another, nor given one", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-manifest-"));
    const settings: { model?: string } = {};
    publish(v1);
    const lm = mac(dataDir, settings);
    await lm.refreshList();
    settings.model = lm.choose("old");
    lm.choosing();
    download(dataDir, "old");
    lm.prepare();
    publish(v2);
    await lm.refreshList();
    expect([lm.info().mode, lm.info().recommended, lm.info().newRecommended, lm.info().upgrade, lm.current()?.id]).toEqual([
      "advanced",
      "new",
      undefined,
      undefined,
      "old",
    ]);
    lm.stop();
  });

  test("a Mac that took its pick before the manifest came counts as on the pick: Recommended", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-manifest-"));
    const settings = { model: "qwen4-35b-a3b" };
    mkdirSync(join(dataDir, "models"), { recursive: true });
    writeFileSync(join(dataDir, "models", "Qwen4-35B-A3B-UD-Q4_K_XL-00001-of-00002.gguf"), "w");
    const lm = mac(dataDir, settings);
    publish(v2);
    await lm.refreshList();
    expect([settings.model, lm.info().mode, lm.info().upgrade?.modelId, lm.current()?.id]).toEqual([
      "",
      "recommended",
      "new",
      "qwen4-35b-a3b",
    ]);
    lm.stop();
  });
});

describe("a published list can't be replayed, swapped or used to download unasked", () => {
  let served = { text: "", sig: "" };
  let reads = 0;
  let weights = 0;
  const files = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      if (path.endsWith(".gguf")) {
        weights++;
        return new Response(path.split("/").pop());
      }
      if (!path.endsWith(".sig")) reads++;
      if (!served.text) return new Response("no", { status: 404 });
      return new Response(path.endsWith(".sig") ? served.sig : served.text);
    },
  });
  const sign1 = (text: string) => sign(null, Buffer.from(text), privateKey).toString("base64");
  const publish = (m: object, stamp: { channel: string; serial: number }) => {
    const text = JSON.stringify({ ...m, ...stamp });
    served = { text, sig: sign1(text) };
  };
  beforeEach(() => {
    served = { text: "", sig: "" };
    reads = 0;
    weights = 0;
    process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL = `http://127.0.0.1:${files.port}/models/llm/dev/manifest.json`;
    process.env.KREWBOT_LOCAL_MODEL_BASE_URL = `http://127.0.0.1:${files.port}/models/llm/`;
  });
  afterAll(() => {
    files.stop(true);
    delete process.env.KREWBOT_LOCAL_MODEL_MANIFEST_URL;
    delete process.env.KREWBOT_LOCAL_MODEL_BASE_URL;
  });
  const list = (pick: string, ...models: ReturnType<typeof model>[]) => ({ schema: 1, models, tiers: [{ minMemoryGB: 32, model: pick }] });
  function mac(
    dataDir: string,
    settings: { model?: string; active?: boolean; context?: number },
    o: { channel?: string; memoryGB?: number; appleSilicon?: boolean } = {},
  ) {
    const memoryGB = o.memoryGB ?? 64;
    return new LocalModel({
      builtIn: BUILT_IN,
      dataDir,
      runsOn: () => "mac",
      active: () => settings.active ?? true,
      modelId: () => settings.model,
      keepLoaded: () => true,
      context: () => settings.context ?? 65_536,
      changed() {},
      binary: "/bin/true",
      hardware: { appleSilicon: o.appleSilicon ?? true, memoryGB, gpuLimitBytes: gpuLimit(memoryGB * GB) },
      first: () => false,
      activity() {},
      manifestKey: PUBLIC,
      appVersion: "1.2.0",
      channel: o.channel ?? "dev",
    });
  }
  const error = (p: Promise<unknown>) =>
    p.then(
      () => "ready",
      (e: Error) => e.message,
    );
  const ids = (lm: LocalModel) => lm.info().models.map((m) => m.id);

  test("another channel's list, an older one, or the same serial again is refused, also after a restart", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-replay-"));
    const lm = mac(dataDir, { active: false });
    publish(list("b", model("b")), { channel: "dev", serial: 20 });
    expect(await lm.refreshList()).toBe(true);
    expect(ids(lm)).toEqual(["b"]);
    // Signed by the key, but for prod: a Mac on dev never takes it.
    publish(list("c", model("c")), { channel: "prod", serial: 30 });
    expect(await lm.refreshList()).toBe(false);
    // An older dev list (a replayed one): refused; so is another list with the same serial.
    publish(list("a", model("a")), { channel: "dev", serial: 10 });
    expect(await lm.refreshList()).toBe(false);
    publish(list("a", model("a")), { channel: "dev", serial: 20 });
    expect(await lm.refreshList()).toBe(false);
    // No channel or serial (the repo's file signed as it is): refused.
    const bare = JSON.stringify(list("a", model("a")));
    served = { text: bare, sig: sign1(bare) };
    expect(await lm.refreshList()).toBe(false);
    expect(ids(lm)).toEqual(["b"]);
    lm.stop();
    // After a restart the serial it took is remembered.
    publish(list("a", model("a")), { channel: "dev", serial: 15 });
    const again = mac(dataDir, { active: false });
    expect([await again.refreshList(), ids(again)]).toEqual([false, ["b"]]);
    publish(list("d", model("d")), { channel: "dev", serial: 21 });
    expect([await again.refreshList(), ids(again)]).toEqual([true, ["d"]]);
    again.stop();
    // The Mac moved to beta: dev's list isn't beta's; the one it started with until beta's comes.
    const beta = mac(dataDir, { active: false }, { channel: "beta" });
    expect(ids(beta)).toEqual(builtIn.models.map((m) => m.id));
    publish(list("e", model("e")), { channel: "beta", serial: 5 });
    expect([await beta.refreshList(), ids(beta)]).toEqual([true, ["e"]]);
    beta.stop();
  });

  test("a changed file or SHA-256 under the same id: the one on this Mac stays and is used; the new one isn't downloaded", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-swap-"));
    const settings: { model?: string; active?: boolean } = { active: false };
    publish(list("a", model("a")), { channel: "dev", serial: 1 });
    const lm = mac(dataDir, settings);
    await lm.refreshList();
    mkdirSync(join(dataDir, "models"), { recursive: true });
    writeFileSync(join(dataDir, "models", "a.gguf"), "w");
    settings.active = true;
    settings.model = lm.choose(undefined);
    lm.choosing();
    lm.prepare();
    publish(list("a", model("a", { sha256: "c".repeat(64) })), { channel: "dev", serial: 2 });
    await lm.refreshList();
    expect([lm.current()?.sha256, lm.info().upgrade]).toEqual(["a".repeat(64), undefined]);
    publish(list("a", model("a", { file: "a2.gguf" })), { channel: "dev", serial: 3 });
    await lm.refreshList();
    expect([lm.current()?.file, lm.current()?.sha256]).toEqual(["a.gguf", "a".repeat(64)]);
    // Loading checks the file against the SHA-256 it was chosen with: no download.
    await error(lm.ready());
    expect(weights).toBe(0);
    lm.stop();
  });

  test("a model chosen that the list now offers only to a newer KrewBot: said plainly, not as a memory problem", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-newer-"));
    publish(list("a", model("a"), model("b")), { channel: "dev", serial: 1 });
    const settings: { model?: string; active?: boolean } = { active: true, model: "b" };
    const lm = mac(dataDir, settings);
    await lm.refreshList();
    // Its minApp raised past this app: the chosen model is left out of the list here.
    publish(list("a", model("a"), model("b", { minApp: "99.0.0" })), { channel: "dev", serial: 2 });
    await lm.refreshList();
    expect(await error(lm.ready())).toBe(needsNewerApp("B"));
    lm.stop();
  });

  test("set up by settings.json alone (Recommended): the pick downloads; a changed file never does; a hand-named model is Advanced", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-unnamed-"));
    // Each file's content is its name: an entry's SHA-256 is the hash of its name.
    const real = (id: string, more: Partial<LocalModelSpec> = {}) =>
      model(id, { sha256: createHash("sha256").update(`${id}.gguf`).digest("hex"), sizeBytes: `${id}.gguf`.length, ...more });
    publish(list("a", real("a")), { channel: "dev", serial: 1 });
    const settings: { model?: string; active?: boolean } = { active: false };
    const before = mac(dataDir, settings);
    await before.refreshList();
    before.stop();
    // An agent writes provider mac-local with no model into settings.json: KrewBot's pick, chosen.
    settings.active = true;
    const lm = mac(dataDir, settings);
    await error(lm.ready());
    expect([weights, existsSync(join(dataDir, "models", "a.gguf"))]).toEqual([1, true]);

    // A later list changes a's file: the one here stays in use, nothing downloads.
    publish(list("a", real("a", { sha256: "c".repeat(64) })), { channel: "dev", serial: 2 });
    await lm.refreshList();
    await error(lm.ready());
    expect([weights, lm.current()?.sha256]).toEqual([1, real("a").sha256]);
    // model.model edited by hand to b: the person's choice (Advanced), as in Settings → Model; it downloads.
    publish(list("a", real("a", { sha256: "c".repeat(64) }), real("b")), { channel: "dev", serial: 3 });
    await lm.refreshList();
    settings.model = "b";
    await error(lm.ready());
    expect([weights, existsSync(join(dataDir, "models", "b.gguf")), lm.info().mode]).toEqual([2, true, "advanced"]);
    lm.stop();
  });

  test("a model named in settings.json downloads; a later change of its file under the same id doesn't", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-named-"));
    const sha = createHash("sha256").update("a.gguf").digest("hex");
    publish(list("a", model("a", { sha256: sha })), { channel: "dev", serial: 1 });
    const settings = { model: "a", active: false };
    const before = mac(dataDir, settings);
    await before.refreshList();
    before.stop();
    settings.active = true;
    const lm = mac(dataDir, settings);
    // The list changes a's file before it was ever downloaded: what was chosen (the old file) is what downloads.
    publish(list("a", model("a", { file: "a2.gguf", sha256: "d".repeat(64) })), { channel: "dev", serial: 2 });
    await lm.refreshList();
    await error(lm.ready());
    expect([weights, existsSync(join(dataDir, "models", "a.gguf")), existsSync(join(dataDir, "models", "a2.gguf"))]).toEqual([
      1,
      true,
      false,
    ]);
    lm.stop();
  });

  test("a split model: every part and its draft download (the first last), each is checked before a load, Delete removes them all", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-split-"));
    const dir = join(dataDir, "models");
    const hash = (name: string) => createHash("sha256").update(name).digest("hex");
    const [one, two, three] = [1, 2, 3].map((i) => `s-0000${i}-of-00003.gguf`) as [string, string, string];
    const split = model("s", {
      file: one,
      sha256: hash(one),
      sizeBytes: one.length,
      parts: [two, three].map((file) => ({ file, sha256: hash(file), sizeBytes: file.length })),
      draft: { file: "mtp-s.gguf", sha256: hash("mtp-s.gguf"), sizeBytes: "mtp-s.gguf".length, bytesPerToken: 64 },
    });
    publish(list("s", split), { channel: "dev", serial: 1 });
    const settings = { model: "s", active: false };
    const before = mac(dataDir, settings);
    await before.refreshList();
    before.stop();
    settings.active = true;
    const lm = mac(dataDir, settings);
    const draft = "mtp-s.gguf";
    // Sizes and the fit check count every part and the draft.
    expect(lm.info().models.find((m) => m.id === "s")?.sizeBytes).toBe(one.length + two.length + three.length + draft.length);
    await error(lm.ready());
    expect([weights, [one, two, three, draft].map((f) => existsSync(join(dir, f)))]).toEqual([4, [true, true, true, true]]);
    // A damaged part: it and the first file go (so the model counts as not downloaded); it never loads.
    writeFileSync(join(dir, three), "changed");
    expect(await error(lm.ready())).toContain("damaged");
    expect([one, two, three, draft].map((f) => existsSync(join(dir, f)))).toEqual([false, true, false, true]);
    // Delete removes every part and part file.
    writeFileSync(join(dir, `${three}.part`), "x");
    settings.active = false;
    await lm.delete("s");
    expect(readdirSync(dir).filter((f) => f.startsWith("s-") || f === draft)).toEqual([]);
    lm.stop();
  });

  test("a model that doesn't fit this Mac's memory isn't downloaded or loaded", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-fits-"));
    const settings = { model: "a", context: 65_536 };
    publish(list("a", model("a", { sizeBytes: 15 * GB })), { channel: "dev", serial: 1 });
    const lm = mac(dataDir, settings, { memoryGB: 32 });
    await lm.refreshList();
    lm.choose("a");
    // settings.json's context changed by hand to more than fits beside it.
    settings.context = 131_072 * 4;
    expect(await error(lm.ready())).toBe(tooBig("A"));
    expect([weights, lm.info().state]).toEqual([0, "error"]);
    lm.stop();
  });

  test("a revoked file never loads, even kept; it can be deleted once another is chosen", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-revoked-"));
    const settings: { model?: string } = { model: "a" };
    publish(list("a", model("a"), model("b", { sha256: "b".repeat(64) })), { channel: "dev", serial: 1 });
    const lm = mac(dataDir, settings);
    await lm.refreshList();
    lm.choose("a");
    mkdirSync(join(dataDir, "models"), { recursive: true });
    writeFileSync(join(dataDir, "models", "a.gguf"), "w");
    // The next list drops a and revokes its file.
    publish({ ...list("b", model("b", { sha256: "b".repeat(64) })), revoked: ["a".repeat(64)] }, { channel: "dev", serial: 2 });
    await lm.refreshList();
    expect(ids(lm)).toEqual(["b", "a"]);
    expect(await error(lm.ready())).toBe(withdrawn("A"));
    expect(() => lm.choose("a")).toThrow(withdrawn("A"));
    settings.model = lm.choose("b");
    lm.choosing();
    lm.prepare();
    await lm.delete("a");
    expect([ids(lm), existsSync(join(dataDir, "models", "a.gguf"))]).toEqual([["b"], false]);
    lm.stop();
  });

  test("only a Mac that could run a model (Apple silicon, 8 GB), or has it chosen, reads the list", async () => {
    const dataDir = mkdtempSync(join(tmpdir(), "lm-who-"));
    publish(list("a", model("a")), { channel: "dev", serial: 1 });
    for (const o of [{ appleSilicon: false }, { memoryGB: 4 }]) {
      const lm = mac(dataDir, { active: false }, o);
      await lm.refreshList();
      lm.stop();
    }
    expect(reads).toBe(0);
    const chosen = mac(dataDir, { active: true }, { memoryGB: 4 });
    await chosen.refreshList();
    chosen.stop();
    const can = mac(mkdtempSync(join(tmpdir(), "lm-who-")), { active: false });
    await can.refreshList();
    can.stop();
    // Under the list's smallest tier (32 GB here) but at the hardware floor: it reads, as a newer list may fit it.
    const small = mac(mkdtempSync(join(tmpdir(), "lm-who-")), { active: false }, { memoryGB: 16 });
    await small.refreshList();
    small.stop();
    expect(reads).toBe(3);
  });

  test("catalog.json is read with the manifest's rules: null or a bad kept entry is dropped", () => {
    const dir = mkdtempSync(join(tmpdir(), "lm-catalog-"));
    const catalog = (fetchFn?: typeof fetch) =>
      new LocalModelCatalog({
        dir,
        builtIn: { models: [], tiers: [] },
        appVersion: "1.2.0",
        channel: "dev",
        url: () => undefined,
        downloaded: () => true,
        inUse: () => undefined,
        changed() {},
        ...(fetchFn ? { fetch: fetchFn } : {}),
      });
    writeFileSync(join(dir, "catalog.json"), "null");
    expect(catalog().list().models).toEqual([]);
    writeFileSync(
      join(dir, "catalog.json"),
      JSON.stringify({ kept: [model("a", { file: "../../evil.gguf" }), model("b"), null], approved: ["x", "b".repeat(64)] }),
    );
    const c = catalog();
    expect([c.list().models.map((m) => m.id), c.approved("b".repeat(64))]).toEqual([["b"], true]);
    c.approve("d".repeat(64));
    expect(JSON.parse(readFileSync(join(dir, "catalog.json"), "utf8")).approved).toEqual(["b".repeat(64), "d".repeat(64)]);
  });

  test("a read that failed is tried again in a few minutes, backing off to an hour; a good one waits a day", async () => {
    const dir = mkdtempSync(join(tmpdir(), "lm-retry-"));
    const waits: number[] = [];
    const realSetTimeout = globalThis.setTimeout;
    let ok = false;
    globalThis.setTimeout = ((_fn: () => void, ms: number) => {
      waits.push(ms);
      return realSetTimeout(() => {}, 0);
    }) as unknown as typeof setTimeout;
    const c = new LocalModelCatalog({
      dir,
      builtIn: { models: [], tiers: [] },
      appVersion: "1.2.0",
      channel: "dev",
      // Read: nothing more to do once it's fine.
      url: () => (ok ? undefined : "http://127.0.0.1:1/m.json"),
      downloaded: () => false,
      inUse: () => undefined,
      changed() {},
      fetch: (async () => new Response("no", { status: 503 })) as unknown as typeof fetch,
    });
    try {
      // Each start() reads once, as the timer would.
      for (let i = 0; i < 6; i++) {
        c.start();
        await Bun.sleep(5);
      }
      ok = true;
      c.start();
      await Bun.sleep(5);
    } finally {
      globalThis.setTimeout = realSetTimeout;
      c.stop();
    }
    expect(waits).toEqual([RETRY_MS, 2 * RETRY_MS, 4 * RETRY_MS, 8 * RETRY_MS, RETRY_MAX_MS, RETRY_MAX_MS, REFRESH_MS]);
  });
});

test("signed oMLX tiers select exact slot counts and reject a context that doesn't fit", () => {
  const q = model("q", { engine: "omlx", file: "q.tar", slots: 1, bytesPerToken: 1000 });
  const tiers = [
    { minMemoryGB: 96, slots: 3 },
    { minMemoryGB: 64, slots: 2 },
  ];
  const parse = (slotsByMemory: unknown) => parseManifest({ schema: 1, models: [{ ...q, slotsByMemory }], tiers: [] }, "1.2.30");
  const m = parse(tiers).list!.models[0]!;
  const hw = { appleSilicon: true, macOS: "15.4", memoryGB: 64, gpuLimitBytes: 1000 + 65536 * 1000 };
  expect(slotsFor(m, { memoryGB: 48 })).toBe(1);
  expect(slotsFor(m, hw)).toBe(2);
  expect(slotsFor(m, { memoryGB: 128 })).toBe(3);
  expect(slotsFor(q, hw)).toBe(1);
  expect(fits(m, hw, 32768)).toBe(true);
  expect(fits(m, hw, 65536)).toBe(false);
  expect(fits(m, { ...hw, memoryGB: 48 }, 65536)).toBe(true);
  expect(fits(m, { ...hw, macOS: "14.7" }, 32768)).toBe(false);
  for (const bad of [
    [],
    [tiers[0], tiers[0]],
    [{ minMemoryGB: 32, slots: 2 }],
    [{ minMemoryGB: 64, slots: 0 }],
    [{ minMemoryGB: 64, slots: 9 }],
  ])
    expect(parse(bad).problems).toHaveLength(1);
});

test("signed oMLX context slots override memory tiers for both launch and fit", () => {
  const q = model("q", { engine: "omlx", file: "q.tar", slots: 1, bytesPerToken: 1000, slotsByMemory: [{ minMemoryGB: 33, slots: 2 }] });
  const parse = (slotsByContext: unknown, base = q) =>
    parseManifest({ schema: 1, models: [{ ...base, slotsByContext }], tiers: [] }, "1.7.3");
  const short = { context: 49152, slots: 2 };
  const m = parse([short, { context: 65536, slots: 1 }]).list!.models[0]!;
  for (const memoryGB of [32, 33, 36, 47]) {
    const hw = { appleSilicon: true, macOS: "15.0", memoryGB, gpuLimitBytes: 1000 + 49152 * 2000 };
    expect(slotsFor(m, hw, 32768)).toBe(memoryGB === 32 ? 1 : 2);
    expect(slotsFor(m, hw, 49152)).toBe(2);
    expect(slotsFor(m, hw, 65536)).toBe(1);
    expect(fits(m, hw, 49152)).toBe(true);
    hw.gpuLimitBytes--;
    expect(fits(m, hw, 49152)).toBe(false);
    expect(fits(m, hw, 65536)).toBe(true);
  }
  for (const bad of [
    false,
    [],
    [null],
    [short, short],
    [{ context: 32769, slots: 1 }],
    [{ context: 131072, slots: 1 }],
    [{ ...short, slots: 0 }],
    [{ ...short, slots: 9 }],
  ])
    expect(parse(bad).problems.join()).toContain("slotsByContext");
  expect(parse([short], model("other")).problems.join()).toContain("slotsByContext");
});
