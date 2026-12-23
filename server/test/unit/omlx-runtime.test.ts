import { expect, test } from "bun:test";
import { runtimeFile } from "../../src/runtime/local/lamq.ts";
import { loadOmlx, pinnedOmlx } from "../../src/runtime/local/omlx.ts";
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

test("a model that doesn't fit in free memory says so in words, without the engine's own text", async () => {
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
