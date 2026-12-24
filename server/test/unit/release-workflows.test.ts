// The jobs that sign or push what ships restore no cache another job of the run could have written, and the
// WebRTC library they link is built from pinned commits (security review 2026-12-03 #29).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const root = join(import.meta.dir, "../../..");
const read = (p: string) => readFileSync(join(root, p), "utf8");

test("the signed Mac build and the released image restore no cache", () => {
  const dmg = read(".github/workflows/mac-dmg.yml");
  expect(dmg).not.toContain("actions/cache");
  expect(dmg).toMatch(/^\s+cache: false$/m); // setup-go's module cache
  expect(read(".github/workflows/image.yml")).not.toMatch(/cache-(from|to):/);
});

test("libdatachannel and mbedTLS are checked against pinned commits", () => {
  const script = read("apps/scripts/build-libdatachannel.sh");
  expect(script).toMatch(/^LDC_COMMIT=[0-9a-f]{40}$/m);
  expect(script).toMatch(/^MBEDTLS_COMMIT=[0-9a-f]{40}$/m);
  expect(script).toContain('[ "$got" = "$2" ] ||');
});

// metadata-action tags a semver release :latest by itself: every dev release moved :latest. Only a prod promotion does.
test("a release's image is never :latest; promoting to prod points :latest at the release's own image", () => {
  const image = read(".github/workflows/image.yml");
  expect(image).toMatch(/flavor: \|\n\s+latest=false\n/);
  expect(image).not.toMatch(/type=raw,value=latest/);
  const publish = read(".github/workflows/publish-update.yml");
  const job = publish.slice(publish.indexOf("  latest-image:"));
  expect(job).toContain("if: inputs.channel == 'prod'");
  expect(job).toContain("needs: publish");
  expect(job).toContain('imagetools create --tag "$image:latest" "$image:${TAG#v}"');
  // A dev publish (release.yml) must grant what the job asks for, or the call fails before it starts.
  const release = read(".github/workflows/release.yml");
  const dev = release.slice(
    release.indexOf("  dev:"),
    release.indexOf("uses: ./.github/workflows/publish-update.yml", release.indexOf("  dev:")),
  );
  expect(dev).toContain("packages: write");
});
