// The Mac app's server runs with library validation on (audit #28): its native addons are shipped next to it,
// signed by the app's team, and loaded from there, never from an embedded copy Bun writes to TMPDIR, where any
// program of the user's could swap it before it's loaded.
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { BESIDE, besideBinary } from "../../scripts/compile.ts";

const apps = join(import.meta.dir, "../../../apps");

describe("the Mac server's native addons", () => {
  test("library validation stays on", () => {
    expect(readFileSync(join(apps, "Mac/Server.entitlements"), "utf8")).not.toContain("disable-library-validation");
  });

  test("each addon loads from the folder of the running binary, not an embedded copy", () => {
    for (const file of Object.values(BESIDE))
      for (const esm of [true, false]) {
        const code = besideBinary(file, esm);
        expect(code).toContain(`process.dlopen(m, join(dirname(process.execPath), ${JSON.stringify(file)}))`);
        expect(code).not.toMatch(/(import \w+ from|require\()\s*"[^"]*\.node"/);
      }
  });

  test("the compiled server's entry loads nothing before it knows which process it is", () => {
    const entry = readFileSync(join(import.meta.dir, "../../src/compiled.ts"), "utf8");
    expect(entry).not.toMatch(/^import\s(?!\()/m);
  });

  test("the app bundles them next to the server and signs them", () => {
    const bundle = readFileSync(join(apps, "scripts/bundle-server.sh"), "utf8");
    for (const file of Object.values(BESIDE)) expect(bundle).toContain(`join ${file} `);
    expect(bundle).toMatch(/scripts\/compile\.ts "\$work\/krewbot-server-\$arch" "bun-darwin-\$arch" >/);
    expect(readFileSync(join(apps, "scripts/sign-server.sh"), "utf8")).toMatch(/\*\.node\) codesign/);
  });
});
