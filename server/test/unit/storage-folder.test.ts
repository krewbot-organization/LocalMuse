// The storage folder (cloud D227, D232) on a Mac or a person's own server: made when missing; a dangling link or a file
// in its place is left out (said in the log), and the server still starts. Hosted: only a mounted one.
import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolvePaths, storageFolders } from "../../src/core/paths.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
function paths() {
  const root = mkdtempSync(join(tmpdir(), "storage-"));
  made.push(root);
  const p = resolvePaths(join(root, "data"), join(root, "KrewBot"));
  mkdirSync(p.userDir, { recursive: true });
  return p;
}

test("made when missing; a dangling link or a file in its place is left out, not a crash", () => {
  const warned: string[] = [];
  const warn = (msg: string) => void warned.push(msg);
  const fresh = paths();
  expect(storageFolders(fresh, false, warn)).toEqual([fresh.storage]);

  const dangling = paths();
  symlinkSync(join(dangling.userDir, "..", "Volumes-gone"), dangling.storage);
  expect(storageFolders(dangling, false, warn)).toEqual([]);

  const file = paths();
  writeFileSync(file.storage, "not a folder");
  expect(storageFolders(file, false, warn)).toEqual([]);
  expect(warned).toHaveLength(2);

  // Hosted: never made; a plain folder on the volume isn't the mount.
  const hosted = paths();
  expect(storageFolders(hosted, true, warn)).toEqual([]);
  mkdirSync(hosted.storage);
  expect(storageFolders(hosted, true, warn)).toEqual([]);
});
