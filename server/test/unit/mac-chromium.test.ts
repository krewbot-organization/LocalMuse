// The Mac app's server is compiled (bun build --compile): it has no Playwright on disk, and playwright-core's
// path in it is the build machine's (v1.2.2: "Cannot find module '/Users/runner/work/…/playwright-core/package.json'").
// So it can't download Chromium: it says so, pointing to Chrome, instead of a dead browser (2026-12-08).
import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { NO_CHROMIUM_MAC } from "../../src/browser/browsers.ts";

test("the compiled server refuses Chromium with a way to Chrome, never a missing module", async () => {
  const dir = mkdtempSync(join(tmpdir(), "krewbot-chromium-"));
  try {
    const entry = join(dir, "entry.ts");
    writeFileSync(
      entry,
      `import { downloadedChromium } from ${JSON.stringify(join(import.meta.dir, "../../src/browser/browsers.ts"))};
try { console.log("opened", await downloadedChromium()); } catch (e) { console.log((e as Error).message); }`,
    );
    const outfile = join(dir, "server");
    const r = await Bun.build({ entrypoints: [entry], compile: { outfile } });
    expect(r.success).toBe(true);
    const run = Bun.spawnSync([outfile], { cwd: dir, timeout: 30_000 });
    expect(run.stdout.toString().trim()).toBe(NO_CHROMIUM_MAC);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 120_000);
