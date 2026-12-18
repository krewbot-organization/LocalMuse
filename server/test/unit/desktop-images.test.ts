import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DesktopImages } from "../../src/runtime/claude/desktop-images.ts";

test("discard only the current turn's verified Cua images, never a path named by a tool", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "desktop-image-test-")));
  try {
    const results = join(root, "projects", "test", "session", "tool-results");
    mkdirSync(results, { recursive: true });
    const images = new DesktopImages(root);
    const signal = new AbortController().signal;
    const image = { data: Buffer.from("fixture").toString("base64"), mimeType: "image/png" };
    images.record("chat", signal, { text: "", images: [image] });
    const paths = ["one", "two", "other", "link"].map((n) => join(results, "mcp-krewbot-blob-" + n + ".png"));
    const outside = join(root, "tool-results", "mcp-krewbot-blob-outside.png");
    mkdirSync(join(root, "tool-results"));
    writeFileSync(outside, "fixture");
    for (const path of paths.slice(0, 2)) writeFileSync(path, "fixture");
    writeFileSync(paths[2]!, "unrelated");
    symlinkSync(outside, paths[3]!);
    for (const path of [...paths, outside]) {
      expect(images.output("chat", "text [Image: source: " + path + "]")).toBe("text [image]");
      expect(existsSync(path)).toBe(true);
    }
    images.end("chat", new AbortController().signal);
    expect(existsSync(paths[0]!)).toBe(true);
    images.end("chat", signal);
    expect(paths.map((p) => existsSync(p))).toEqual([false, false, true, true]);
    expect(existsSync(outside)).toBe(true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
