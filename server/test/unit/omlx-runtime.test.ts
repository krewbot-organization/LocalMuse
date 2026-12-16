import { expect, test } from "bun:test";
import { runtimeFile } from "../../src/runtime/local/lamq.ts";
import { pinnedOmlx } from "../../src/runtime/local/omlx.ts";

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
