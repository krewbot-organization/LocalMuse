// The move's file listing (design §17) on a hosted target whose user folder holds the mounted storage folder (cloud
// D227, D232): JuiceFS's virtual entries at the mount's root (.accesslog can't even be opened) and anything unreadable
// are left out, never failing the move (staging, 2026-12-04: EACCES on /data/files/storage/.accesslog).
import { afterEach, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe as describeFiles, folderBytes, listFiles, mountVirtual } from "../../src/migration/manifest.ts";

const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) {
    chmodSync(d, 0o700);
    rmSync(d, { recursive: true, force: true });
  }
});

test("an unreadable file or folder is left out of the listing, the hashes and the size, not an error", async () => {
  const root = mkdtempSync(join(tmpdir(), "manifest-"));
  made.push(root);
  mkdirSync(join(root, "storage", "locked"), { recursive: true });
  writeFileSync(join(root, "storage", "trip.mov"), "MOVIE");
  writeFileSync(join(root, "storage", ".accesslog"), "");
  writeFileSync(join(root, "storage", "locked", "x"), "x");
  chmodSync(join(root, "storage", ".accesslog"), 0o000);
  chmodSync(join(root, "storage", "locked"), 0o000);
  try {
    if (process.getuid?.() === 0) return; // root reads everything: nothing to test
    expect(listFiles(root)).toEqual(["storage/trip.mov"]);
    expect((await describeFiles(root)).map((e) => e.path)).toEqual(["storage/trip.mov"]);
    expect(folderBytes(root)).toBe(5);
  } finally {
    chmodSync(join(root, "storage", "locked"), 0o700);
  }
});

test("JuiceFS's virtual entries count only at a mount's root", () => {
  // /dev is a file system of its own on macOS and Linux: a mount's root, as the storage folder is.
  for (const name of [".accesslog", ".stats", ".config", ".trash", ".control"]) expect(mountVirtual("/dev", name)).toBe(true);
  expect(mountVirtual("/dev", "trip.mov")).toBe(false);
  // In a plain folder (a Mac's storage folder) a file named so is the person's.
  expect(mountVirtual(tmpdir(), ".accesslog")).toBe(false);
});
