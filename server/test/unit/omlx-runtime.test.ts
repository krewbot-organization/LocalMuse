import { expect, test } from "bun:test";
import { runtimeFile } from "../../src/runtime/local/lamq.ts";
import { mkdtempSync, readFileSync, rmSync, existsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pinnedOmlx, loadOmlx, omlxLaunch } from "../../src/runtime/local/omlx.ts";
import { WordsError } from "../../src/runtime/local/download.ts";

test("the inference Mac selects the signed oMLX build for its OS", () => {
  const hardware = { appleSilicon: true, memoryGB: 32, gpuLimitBytes: 22 * 2 ** 30 };
  for (const macOS of [undefined, "", "14.7.8", "15.invalid", "26.0", "26.1.9"]) {
    expect(pinnedOmlx({ ...hardware, macOS })).toBeUndefined();
  }
  for (const [macOS, target] of [
    ["15.0", 15],
    ["15.10", 15],
    ["26.2", 26],
    ["26.10", 26],
    ["27.2", 26],
  ] as const) {
    expect(pinnedOmlx({ ...hardware, macOS, appleSilicon: false })).toBeUndefined();
    const pin = pinnedOmlx({ ...hardware, macOS })!;
    expect(pin.engine).toBe("omlx");
    expect(pin.build).toContain(`-macos${target}-`);
    expect(pin.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(pin.treeSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(pin.sizeBytes).toBeGreaterThan(0);
    expect(runtimeFile(pin).url).toEndWith(`/omlx/${pin.build}/omlx-runtime-macos-arm64.tar.gz`);
  }
});

test("only 24 GB Macs use SSD experts instead of MTP for the signed Inkling tree", () => {
  const slotsDir = mkdtempSync(join(tmpdir(), "inkling-"));
  const tree = "83d356268788348945b2e9d9b4956394f5874573e747cc7a3492695440509d2d";
  const marker = join(slotsDir, "omlx", "marker");
  try {
    for (const [memoryGB, treeSha256] of [
      [32, tree],
      [24, tree],
      [24, "a".repeat(64)],
      [undefined, tree],
    ] as const) {
      const model = {
        id: "inkling-2-mini-oq2-5e-mtp",
        name: "Inkling",
        engine: "omlx" as const,
        treeSha256,
        file: "config.tar",
        sizeBytes: 123,
        sha256: "a".repeat(64),
        minMemoryGB: 24,
        slots: 1,
        settings: { mtp: true },
      };
      const { args } = omlxLaunch({ slotsDir, memoryGB, model, context: 65536, file: join(slotsDir, "weights") }, 8000, "test", 10 ** 12);
      const settings = JSON.parse(readFileSync(join(slotsDir, "omlx/home/.omlx/model_settings.json"), "utf8")).models.weights;
      const ssd = memoryGB === 24 && treeSha256 === tree;
      expect(settings.mtp_enabled).toBe(!ssd);
      expect(settings.moe_expert_offload_enabled).toBe(ssd ? true : undefined);
      expect(settings.moe_expert_offload_resident_fraction).toBe(ssd ? 48 / 128 : undefined);
      expect(args).not.toContain("--memory-guard-gb");
      expect(args).toContain("--paged-ssd-cache-dir");
      expect(existsSync(marker)).toBe(false);
      writeFileSync(marker, "");
    }
  } finally {
    rmSync(slotsDir, { recursive: true, force: true });
  }
});

test("oMLX admission failure provides safe guidance", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(req) {
      if (req.headers.get("authorization") !== "Bearer key") return new Response(null, { status: 401 });
      return req.method === "POST" ? new Response("private diagnostic", { status: 507 }) : Response.json({ data: [{ id: "weights" }] });
    },
  });
  try {
    const err = await loadOmlx(server.url.origin, "key", "weights", new AbortController().signal).catch((e) => e);
    expect(err).toBeInstanceOf(WordsError);
    expect(err.message).toContain("choose a smaller model");
    expect(err.message).not.toContain("private");
  } finally {
    server.stop(true);
  }
});
