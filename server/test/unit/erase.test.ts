// Erase (design §17) touches only KrewBot's own places: a folder of its that's a symlink loses the link, never what it
// points to; hosted, the user folder inside the data folder and the storage mount's cache are left to the per-folder
// erase, which leaves what it can't remove.
import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eraseData } from "../../src/core/erase.ts";
import { resolvePaths } from "../../src/core/paths.ts";
import { IDENTITY_SECRET } from "../../src/relay/identity.ts";
import type { SecretStore } from "../../src/secrets/secret-store.ts";

const secrets = { list: async () => [], delete: async () => {} } as unknown as SecretStore;
const made: string[] = [];
afterEach(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});
function tmp(): string {
  const d = mkdtempSync(join(tmpdir(), "erase-"));
  made.push(d);
  return d;
}
function folders(dataDir: string, userDir: string) {
  const paths = resolvePaths(dataDir, userDir);
  mkdirSync(dataDir, { recursive: true });
  writeFileSync(paths.db, "");
  for (const d of [paths.memory, paths.workspace, paths.skills, paths.spaces]) mkdirSync(d, { recursive: true });
  return paths;
}

test("a symlinked storage folder (pointed at a drive) loses the link, not the drive's files", async () => {
  const root = tmp();
  const drive = join(root, "Drive", "Movies");
  mkdirSync(drive, { recursive: true });
  writeFileSync(join(drive, "holiday.mov"), "precious");
  const paths = folders(join(root, "data"), join(root, "KrewBot"));
  symlinkSync(drive, paths.storage);
  // A symlinked workspace too: every user folder is treated the same.
  const elsewhere = join(root, "Elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "keep.md"), "keep");
  rmSync(paths.workspace, { recursive: true });
  symlinkSync(elsewhere, paths.workspace);

  await eraseData(paths, secrets, join(root, "home"));
  expect(readdirSync(drive)).toEqual(["holiday.mov"]);
  expect(readdirSync(elsewhere)).toEqual(["keep.md"]);
  expect(existsSync(paths.storage)).toBe(false);
  expect(existsSync(paths.userDir)).toBe(false);
});

test("hosted: the user folder inside the data folder and the storage cache are left to the per-folder erase", async () => {
  const root = tmp();
  const dataDir = join(root, "data");
  const paths = folders(dataDir, join(dataDir, "files"));
  mkdirSync(paths.storage);
  writeFileSync(join(paths.storage, "video.mp4"), "big");
  mkdirSync(join(dataDir, ".storage"));
  writeFileSync(join(dataDir, ".storage", "meta.db"), "juicefs");
  writeFileSync(join(paths.userDir, "mine.txt"), "the person's own file");
  mkdirSync(paths.attachments, { recursive: true });

  await eraseData(paths, secrets, join(root, "home"));
  expect(existsSync(join(dataDir, ".storage", "meta.db"))).toBe(true);
  expect(existsSync(paths.db)).toBe(false);
  expect(existsSync(paths.attachments)).toBe(false);
  // KrewBot's folders go (the storage folder's contents with it); a file of the person's in the user folder stays.
  expect(existsSync(paths.storage)).toBe(false);
  expect(existsSync(paths.memory)).toBe(false);
  expect(readdirSync(paths.userDir)).toEqual(["mine.txt"]);
});

test("the assistant's relay key survives an erase (a Mac's one new relay identity a month); after a move to the cloud it goes", async () => {
  const root = tmp();
  const paths = folders(join(root, "data"), join(root, "KrewBot"));
  // As the Keychain: kept outside the data folder.
  const kept = new Map([
    [IDENTITY_SECRET, "key"],
    ["model-api-key", "sk"],
    ["relay-attest", "jws"],
  ]);
  const keychain = { list: async () => [...kept.keys()], delete: async (n: string) => void kept.delete(n) } as unknown as SecretStore;
  await eraseData(paths, keychain, join(root, "home"));
  expect([...kept.keys()]).toEqual([IDENTITY_SECRET]);

  const moved = folders(join(root, "data"), join(root, "KrewBot"));
  await eraseData(moved, keychain, join(root, "home"), false);
  expect(kept.size).toBe(0);
});

test("the Mac app's own items in the same Keychain service (its other assistants' credentials) survive an erase", async () => {
  const root = tmp();
  const paths = folders(join(root, "data"), join(root, "KrewBot"));
  const kept = new Map([
    ["assistant:other", "creds"],
    ["server", "old creds"],
    ["model-api-key", "sk"],
  ]);
  const keychain = { list: async () => [...kept.keys()], delete: async (n: string) => void kept.delete(n) } as unknown as SecretStore;
  await eraseData(paths, keychain, join(root, "home"), false);
  expect([...kept.keys()]).toEqual(["assistant:other", "server"]);
});
