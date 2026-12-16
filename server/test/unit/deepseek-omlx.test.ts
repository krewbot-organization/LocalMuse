import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fits, gpuLimit, type LocalModelSpec } from "../../src/runtime/local/models.ts";
import { omlxLaunch } from "../../src/runtime/local/omlx.ts";

const profile: LocalModelSpec = {
  id: "deepseek-v4.1-flash-1214-oq2e-mtp",
  name: "DeepSeek V4.1 Flash",
  engine: "omlx",
  treeSha256: "02f19650b9f29cb629699c0fe828cdabe2fb41eef925933a7fe5fd7c1f5afbb3",
  file: "config.tar",
  sizeBytes: 313275576320,
  sha256: "a".repeat(64),
  minMemoryGB: 96,
  minApp: "1.7.3",
  maxContext: 65536,
  slots: 1,
  gpuBytes: 60129542144,
  bytesPerToken: 131072,
  settings: { mtp: true, reasoning: "off" },
};

test("the DeepSeek oQ2e profile fits one slot only on the two selected Mac tiers", () => {
  for (const memoryGB of [64, 80, 96, 128, 192]) {
    const hw = { memoryGB, appleSilicon: true, macOS: "26.2", gpuLimitBytes: gpuLimit(memoryGB * 2 ** 30) };
    const eligible = memoryGB === 96 || memoryGB === 128;
    expect(fits(profile, hw, 32768)).toBe(eligible);
    expect(fits(profile, hw, 65536)).toBe(eligible);
    expect(fits(profile, hw, 131072)).toBe(false);
    expect(fits({ ...profile, slots: 2 }, hw, 32768)).toBe(false);
    expect(fits(profile, { ...hw, macOS: "26.1" }, 32768)).toBe(false);
  }
});

test("only the qualified signed tree uses the DeepSeek memory guard and SSD offload", () => {
  const slotsDir = mkdtempSync(join(tmpdir(), "deepseek-launch-"));
  try {
    for (const treeSha256 of [profile.treeSha256, "b".repeat(64)]) {
      const model = { ...profile, treeSha256 };
      const qualified = treeSha256 === profile.treeSha256;
      const { args } = omlxLaunch({ slotsDir, model, context: 32768, file: join(slotsDir, "weights") }, 8000, "test", 10 ** 12);
      const settings = JSON.parse(readFileSync(join(slotsDir, "omlx/home/.omlx/model_settings.json"), "utf8")).models.weights;
      expect(settings.enable_thinking).toBe(false);
      expect(settings.mtp_enabled).toBe(true);
      expect(!!settings.deepseek_v41_engram_ssd_offload).toBe(qualified);
      expect(!!settings.moe_expert_offload_enabled).toBe(qualified);
      expect(args.includes("--no-cache")).toBe(qualified);
      expect(args.includes("--paged-ssd-cache-dir")).toBe(!qualified);
      if (qualified) {
        expect(settings.moe_expert_offload_resident_fraction).toBe(80 / 384);
        expect(args[args.indexOf("--memory-guard-gb") + 1]).toBe("76");
      }
    }
  } finally {
    rmSync(slotsDir, { recursive: true, force: true });
  }
});
